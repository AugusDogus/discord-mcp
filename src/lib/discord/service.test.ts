import { expect, test } from "bun:test";
import { message, serviceHarness } from "./testing/fake-service";

test("reads come from the client's memory, and message history uses the client's page size and lookups", async () => {
  const h = serviceHarness(
    [[message], [message]],
    true,
    {
      listGuilds: [{ id: "123", name: "Test" }],
      guildChannels: [{ id: "789", type: 0 }],
      privateChannels: [{ id: "790", type: 1 }],
      user: { id: "123", username: "test" },
    },
  );
  for (const result of [
    await h.service.getAccount(),
    await h.service.listGuilds(),
    await h.service.listGuildChannels("123"),
    await h.service.listPrivateChannels(),
    await h.service.fetchMessages("789", 25, "456"),
    await h.service.fetchMessage("789", "456"),
    await h.service.getUser("123"),
  ])
    expect(result.isOk()).toBe(true);
  expect(h.statuses).toEqual([]);
  expect(h.calls.map((call) => call.path)).toEqual([
    "/channels/789/messages?before=456&limit=50",
    "/channels/789/messages?limit=1&around=456",
  ]);
  expect(h.clientCalls.map((call) => call.tool)).toEqual(["listGuilds", "guildChannels", "privateChannels", "user"]);
});

test("fetching more than a page follows the cursor and keeps the messages nearest it", async () => {
  const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({ ...message, id: String(from - index) }));
  const h = serviceHarness([page(1000), page(950)]);
  const result = (await h.service.fetchMessages("789", 60)).unwrap();
  expect(result).toHaveLength(60);
  expect(result[0]?.id).toBe("1000");
  expect(result.at(-1)?.id).toBe("941");
  expect(h.calls.map((call) => call.path)).toEqual(["/channels/789/messages?limit=50", "/channels/789/messages?before=951&limit=50"]);
  const missing = serviceHarness([[]]);
  const notFound = await missing.service.fetchMessage("789", "456");
  expect(notFound.isErr() && notFound.error.status).toBe(404);
});

test("sending uses the client's own send: replies don't ping, silent sets the flag, and plain text sends as the client would", async () => {
  const h = serviceHarness([message, message, message]);
  expect((await h.service.sendMessage("789", { content: "test", replyToMessageId: "456", silent: true })).isOk()).toBe(true);
  await h.service.sendMessage("789", { content: "plain text" });
  await h.service.sendMessage("789", { content: "hey @everyone" });
  expect(h.clientCalls.map((call) => call.args)).toEqual([
    { channelId: "789", content: "test", replyToMessageId: "456", allowedMentions: { parse: ["users", "roles", "everyone"], replied_user: false }, flags: 4096, poll: null, files: [] },
    { channelId: "789", content: "plain text", replyToMessageId: null, allowedMentions: null, flags: 0, poll: null, files: [] },
    { channelId: "789", content: "hey @everyone", replyToMessageId: null, allowedMentions: { parse: [], replied_user: false }, flags: 0, poll: null, files: [] },
  ]);
  expect(h.statuses).toEqual([]);
  expect((await h.service.sendMessage("789", {})).isErr()).toBe(true);
  expect(h.clientCalls).toHaveLength(3);
});

test("attachments go to the client's send as files, with or without text", async () => {
  const sent = { ...message, content: "", attachments: [{ id: "1", filename: "clip.mp4", size: 5, url: "https://cdn.discordapp.com/x/clip.mp4" }] };
  const h = serviceHarness([sent]);
  const clip = { filename: "clip.mp4", bytes: new Uint8Array([1, 2, 3, 4, 5]) };
  const result = await h.service.sendMessage("789", { attachments: [clip] });
  expect(result.unwrap().attachments).toEqual([
    { id: "1", name: "clip.mp4", contentType: null, size: 5, url: "https://cdn.discordapp.com/x/clip.mp4" },
  ]);
  expect(h.clientCalls[0]?.args).toMatchObject({ content: "", files: [{ filename: "clip.mp4", base64: "AQIDBAU=" }] });
  const blank = await h.service.sendMessage("789", { content: "   ", attachments: [] });
  expect(blank.isErr() && blank.error.message).toContain("text content or at least one attachment");
  expect(h.clientCalls).toHaveLength(1);
});

test("only opted-in writes show the account online; reactions use the client's paths and query", async () => {
  const h = serviceHarness([null, null], true);
  expect((await h.service.addReaction("789", "456", "hello:123")).isOk()).toBe(true);
  expect(h.statuses).toEqual(["online"]);
  await h.service.removeOwnReaction("789", "456", "👍");
  expect(h.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "PUT /channels/789/messages/456/reactions/hello:123/@me?location=Message&type=0",
    "DELETE /channels/789/messages/456/reactions/👍/0/@me?location=Message&burst=false",
  ]);
});

test("destructive tools require confirmation before even reading a target", async () => {
  const h = serviceHarness();
  for (const result of [
    await h.service.deleteOwnMessage("789", "456", false),
    await h.service.leaveGuild("123", false),
    await h.service.joinGuild("test", false),
    await h.service.replaceGuildLayout([{ guildIds: ["123"] }], false),
  ])
    expect(result.isErr()).toBe(true);
  expect(h.calls).toEqual([]);
  expect(h.clientCalls).toEqual([]);
  expect(h.statuses).toEqual([]);
});

test("edit and delete refuse another author's message; an edit sends only the content, like the client", async () => {
  const other = { ...message, author: { id: "999", username: "other" } };
  const h = serviceHarness([[other], [other], [message], null, [message], message]);
  expect((await h.service.editOwnMessage("789", "456", "test")).isErr()).toBe(true);
  expect((await h.service.deleteOwnMessage("789", "456", true)).isErr()).toBe(true);
  expect((await h.service.deleteOwnMessage("789", "456", true)).unwrap()).toEqual({ deleted: true, channelId: "789", messageId: "456" });
  expect((await h.service.editOwnMessage("789", "456", "edited")).isOk()).toBe(true);
  expect(h.calls.map((call) => call.method)).toEqual(["GET", "GET", "GET", "DELETE", "GET", "PATCH"]);
  expect(h.calls.at(-1)?.body).toEqual({ content: "edited" });
});

test("owners cannot leave; leaving sends the client's body; invalid invites never reach Discord", async () => {
  const owned = serviceHarness([], false, { guild: { id: "456", name: "Test", owner_id: "123" } });
  expect((await owned.service.leaveGuild("456", true)).isErr()).toBe(true);
  expect((await owned.service.joinGuild("https://other.test/test", true)).isErr()).toBe(true);
  expect(owned.calls).toEqual([]);
  const member = serviceHarness([null], false, { guild: { id: "456", name: "Test", owner_id: "999" } });
  expect((await member.service.leaveGuild("456", true)).unwrap()).toEqual({ left: true, guildId: "456", name: "Test" });
  expect(member.calls).toEqual([{ path: "/users/@me/guilds/456", method: "DELETE", body: { lurking: false } }]);
});

test("joining resolves the invite first, then accepts it with the client's session and context", async () => {
  const invite = { guild: { id: "456", name: "Test" }, channel: { id: "789", type: 0 } };
  const h = serviceHarness([invite, invite]);
  expect((await h.service.joinGuild("https://discord.gg/abc", true)).isOk()).toBe(true);
  expect(h.calls).toEqual([
    { path: "/invites/abc?inputValue=abc&with_counts=true&with_expiration=true&with_permissions=true", method: "GET", body: null },
    { path: "/invites/abc", method: "POST", body: { session_id: "test-session" } },
  ]);
});

test("a DM the client already has is reused; otherwise it is opened with the client's body", async () => {
  const known = serviceHarness([], false, { dmWith: { id: "790", type: 1 } });
  expect((await known.service.openDm("555")).unwrap()).toMatchObject({ id: "790" });
  expect(known.calls).toEqual([]);
  const fresh = serviceHarness([{ id: "791", type: 1 }]);
  expect((await fresh.service.openDm("555")).unwrap()).toMatchObject({ id: "791" });
  expect(fresh.calls).toEqual([{ path: "/users/@me/channels", method: "POST", body: { recipients: ["555"] } }]);
});

test("a thread is created with the client's type, archive time and location", async () => {
  const h = serviceHarness([{ id: "900", type: 11 }], false, { channel: { id: "789", type: 0, guild_id: "123", default_auto_archive_duration: 1440 } });
  expect((await h.service.createThread("789", "456", "Plans")).isOk()).toBe(true);
  expect(h.calls).toEqual([
    { path: "/channels/789/messages/456/threads", method: "POST", body: { name: "Plans", type: 11, auto_archive_duration: 1440, location: "Message" } },
  ]);
});

test("search finds a channel's guild in the client's memory and repeats filter keys", async () => {
  const h = serviceHarness([{ total_results: 1, messages: [[message]] }], false, { channel: { id: "789", guild_id: "123", type: 0 } });
  const result = await h.service.searchMessages({ kind: "channel", channelId: "789" }, { authorIds: ["123", "456"], content: "test", pinned: true });
  expect(result.unwrap()).toMatchObject({ total: 1, messages: [{ id: "456", channelId: "789" }] });
  const url = new URL(`https://test.invalid${h.calls[0]?.path}`);
  expect(url.pathname).toBe("/guilds/123/messages/search");
  expect(url.searchParams.getAll("author_id")).toEqual(["123", "456"]);
  expect(url.searchParams.get("channel_id")).toBe("789");
});

test("guild-wide search covers every channel in one request", async () => {
  const h = serviceHarness([{ total_results: 1, messages: [[message]] }]);
  const result = await h.service.searchMessages({ kind: "guild", guildId: "123" }, { content: "secret santa" });
  expect(result.unwrap()).toMatchObject({ total: 1, messages: [{ id: "456" }] });
  expect(h.calls).toHaveLength(1);
  const url = new URL(`https://test.invalid${h.calls[0]?.path}`);
  expect(url.pathname).toBe("/guilds/123/messages/search");
  expect(url.searchParams.has("channel_id")).toBe(false);
  expect(url.searchParams.get("content")).toBe("secret santa");
});

test("a button click reads the message like the client and posts the interaction with the client's session ID, staying invisible", async () => {
  const h = serviceHarness([[{ ...message, components: [{ type: 1, components: [{ type: 2, custom_id: "test-button" }] }] }], null]);
  expect((await h.service.clickButton("789", "456", "test-button")).isOk()).toBe(true);
  expect(h.statuses).toEqual([]);
  expect(h.calls[0]?.path).toBe("/channels/789/messages?limit=1&around=456");
  expect(h.calls[1]).toMatchObject({
    path: "/interactions",
    method: "POST",
    body: { type: 3, session_id: "test-session", data: { component_type: 2, custom_id: "test-button" } },
  });
  h.sessions.stop("123");
});

test("disabled or invalid menu components never open a gateway", async () => {
  const h = serviceHarness([[{ ...message, components: [{ type: 3, custom_id: "test-menu", options: [{ value: "one" }], max_values: 1 }] }]]);
  expect((await h.service.selectMenu("789", "456", "test-menu", ["two"])).isErr()).toBe(true);
  expect(h.statuses).toEqual([]);
  expect(h.calls).toHaveLength(1);
});

test("guild components use the channel's guild ID from the client when the message omits it", async () => {
  const h = serviceHarness(
    [[{ ...message, components: [{ type: 1, components: [{ type: 2, custom_id: "test-button" }] }] }], null],
    false,
    { channel: { id: "789", type: 0, guild_id: "999" } },
  );
  expect((await h.service.clickButton("789", "456", "test-button")).isOk()).toBe(true);
  expect(h.calls.at(-1)?.body).toMatchObject({ guild_id: "999", channel_id: "789" });
  h.sessions.stop("123");
});

test("guilds come from the client's stores, and an unexpected shape is an explicit error", async () => {
  const h = serviceHarness([], false, { listGuilds: [{ id: "1", name: "Client", owner_id: "999", features: ["DISCOVERABLE"], permissions: "32", approximate_member_count: 1 }] });
  expect((await h.service.listGuilds()).unwrap()).toMatchObject([{ id: "1", memberCount: 1, manageGuild: true, administrator: false, canChangeWebPresence: true }]);
  expect(h.calls).toEqual([]);
  const broken = serviceHarness([], false, { listGuilds: [{ id: 1 }] });
  const result = await broken.service.listGuilds();
  expect(result.isErr() && result.error.message).toContain("unexpected shape");
});
