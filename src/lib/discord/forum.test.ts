import { expect, test } from "bun:test";
import { DiscordForum } from "./forum";
import { message, serviceHarness } from "./testing/fake-service";

const tags = [
  { id: "901", name: "Art", moderated: false, emoji_id: null, emoji_name: "🎨" },
  { id: "902", name: "Featured", moderated: true, emoji_id: "777", emoji_name: "star" },
];
const forum = (flags = 0) => ({
  id: "500",
  type: 15,
  guild_id: "100",
  name: "creations",
  flags,
  available_tags: tags,
  default_auto_archive_duration: 10080,
});
const channel = (flags = 0) => ({ channel: forum(flags) });
const thread = {
  id: "175928847299117063",
  type: 11,
  guild_id: "100",
  parent_id: "500",
  name: "My drawing",
  owner_id: "123",
  last_message_id: "175928847299117064",
  message_count: 4,
  flags: 2,
  applied_tags: ["901", "999"],
  thread_metadata: { archived: true, locked: false, create_timestamp: "2026-12-01T10:00:00.123000+00:00" },
};

test("snowflakes carry their creation time", () => {
  expect(DiscordForum.snowflakeTime("175928847299117063")).toBe("2016-04-30T11:18:25.796Z");
});
test("listing posts uses the client's thread search for active and archived posts and describes each post", async () => {
  const first = { ...message, id: "175928847299117063", channel_id: thread.id, author: { id: "123", username: "artist", global_name: "Artist" } };
  const h = serviceHarness([{ threads: [thread], has_more: true, total_results: 40, first_messages: [first] }], false, channel());
  const page = (await h.service.listForumPosts("500", { tagIds: [], sortBy: "last_activity", sortOrder: "desc", limit: 25, offset: 0 })).unwrap();
  expect(h.calls.map((call) => call.path)).toEqual([
    "/channels/500/threads/search?sort_by=last_message_time&sort_order=desc&limit=25&offset=0",
  ]);
  expect(page).toEqual({
    forum: {
      id: "500",
      guildId: "100",
      name: "creations",
      kind: "forum",
      requiresTag: false,
      availableTags: [
        { id: "901", name: "Art", emoji: "🎨", moderated: false },
        { id: "902", name: "Featured", emoji: "star:777", moderated: true },
      ],
    },
    total: 40,
    hasMore: true,
    nextOffset: 1,
    posts: [
      {
        threadId: thread.id,
        title: "My drawing",
        url: `https://discord.com/channels/100/${thread.id}`,
        author: { id: "123", username: "artist", globalName: "Artist" },
        createdAt: "2026-12-01T10:00:00.123Z",
        lastActivityAt: "2016-04-30T11:18:25.796Z",
        messageCount: 4,
        appliedTags: [
          { id: "901", name: "Art" },
          { id: "999", name: null },
        ],
        archived: true,
        locked: false,
        pinned: true,
      },
    ],
  });
});
test("filters, sort and offset reach the search; unknown tags and non-forums are refused before any request", async () => {
  const h = serviceHarness([{ threads: [], has_more: false, total_results: 0 }], false, channel());
  const listed = await h.service.listForumPosts("500", { archived: false, tagIds: ["901"], sortBy: "created", sortOrder: "asc", limit: 10, offset: 25 });
  expect(listed.unwrap()).toMatchObject({ posts: [], hasMore: false, nextOffset: null });
  expect(h.calls[0]?.path).toBe(
    "/channels/500/threads/search?archived=false&sort_by=creation_time&sort_order=asc&limit=10&offset=25&tag=901&tag_setting=match_some",
  );
  const unknown = await h.service.listForumPosts("500", { tagIds: ["123"], sortBy: "created", sortOrder: "asc", limit: 10, offset: 0 });
  expect(unknown.isErr() && unknown.error.message).toContain("not one of this forum's tags");

  const text = serviceHarness([], false, { channel: { id: "789", type: 0, guild_id: "100" } });
  const refused = await text.service.listForumPosts("789", { tagIds: [], sortBy: "created", sortOrder: "desc", limit: 25, offset: 0 });
  expect(refused.isErr() && refused.error.message).toContain("is a text channel, not a forum");
  expect(text.calls).toEqual([]);
  expect(h.calls).toHaveLength(1);
});
test("a forum Discord is still indexing says when to retry", async () => {
  const h = serviceHarness([new Response(JSON.stringify({ retry_after: 4.2 }), { status: 202 })], false, channel());
  const listed = await h.service.listForumPosts("500", { tagIds: [], sortBy: "last_activity", sortOrder: "desc", limit: 25, offset: 0 });
  expect(listed.isErr() && listed.error.message).toContain("Retry in 5 seconds");
});
test("a text post is created with the forum's archive time, tags and mentions off, and returns its thread and URL", async () => {
  const created = { ...thread, id: "600", name: "Hello", applied_tags: ["901"], message: { ...message, id: "600", channel_id: "600", content: "hi <@1>" } };
  const h = serviceHarness([created], false, channel());
  const post = (await h.service.createForumPost("500", { title: "Hello", content: "hi <@1>", tagIds: ["901", "901"] })).unwrap();
  expect(h.calls).toEqual([
    {
      path: "/channels/500/threads",
      method: "POST",
      body: {
        name: "Hello",
        auto_archive_duration: 10080,
        applied_tags: ["901"],
        message: { content: "hi <@1>", allowed_mentions: { parse: [], replied_user: false } },
      },
    },
  ]);
  expect(h.clientCalls.map((call) => call.tool)).not.toContain("uploadFiles");
  expect(post).toMatchObject({
    threadId: "600",
    title: "Hello",
    url: "https://discord.com/channels/100/600",
    appliedTags: [{ id: "901", name: "Art" }],
    message: { id: "600", guildId: "100", url: "https://discord.com/channels/100/600/600" },
  });
});
test("an image-only post uploads through the client first, then names the uploads in its opening message", async () => {
  const h = serviceHarness([{ ...thread, id: "600", name: "Pic" }], false, {
    ...channel(),
    uploadFiles: [{ filename: "pic.png", uploadedFilename: "abc/pic.png" }],
  });
  const bytes = new Uint8Array([137, 80, 78, 71]);
  expect((await h.service.createForumPost("500", { title: "Pic", attachments: [{ filename: "pic.png", bytes }] })).isOk()).toBe(true);
  expect(h.clientCalls.find((call) => call.tool === "uploadFiles")?.args).toEqual({
    channelId: "500",
    files: [{ filename: "pic.png", base64: Buffer.from(bytes).toString("base64") }],
  });
  expect(h.calls[0]?.body).toEqual({
    name: "Pic",
    auto_archive_duration: 10080,
    applied_tags: [],
    message: { content: "", attachments: [{ id: "0", filename: "pic.png", uploaded_filename: "abc/pic.png" }] },
  });
});
test("required, unknown or too many tags and empty posts are refused before anything is uploaded or posted, listing the tags", async () => {
  const h = serviceHarness([], false, { ...channel(16), uploadFiles: [] });
  const file = { filename: "pic.png", bytes: new Uint8Array([1]) };
  const missing = await h.service.createForumPost("500", { title: "Pic", attachments: [file] });
  expect(missing.isErr() && missing.error.message).toBe(
    "This forum requires at least one tag on every post; pass tagIds. Available tags: Art (901), Featured (902, moderators only). Nothing was posted.",
  );
  const unknown = await h.service.createForumPost("500", { title: "Pic", tagIds: ["3"], attachments: [file] });
  expect(unknown.isErr() && unknown.error.message).toContain("Tag 3 is not one of this forum's tags");
  const many = await h.service.createForumPost("500", { title: "Pic", tagIds: ["1", "2", "3", "4", "5", "6"], attachments: [file] });
  expect(many.isErr() && many.error.message).toContain("at most 5 tags");
  const empty = await h.service.createForumPost("500", { title: "Pic", content: "  ", tagIds: ["901"] });
  expect(empty.isErr() && empty.error.message).toContain("needs text or at least one attachment");
  expect(h.calls).toEqual([]);
  expect(h.clientCalls.map((call) => call.tool)).not.toContain("uploadFiles");
});
test("a failed upload posts nothing and names Discord's limits", async () => {
  const h = serviceHarness([], false, channel());
  // The fake client has no uploadFiles answer, so the upload fails.
  const failed = await h.service.createForumPost("500", { title: "Pic", attachments: [{ filename: "pic.png", bytes: new Uint8Array([1]) }] });
  expect(failed.isErr() && failed.error.message).toContain("Nothing was posted. Discord allows 10 MiB per file without Nitro");
  expect(h.calls).toEqual([]);
});
test("fetching a forum's messages points to its posts, and search results carry the guild they came from", async () => {
  const h = serviceHarness([[], { total_results: 1, messages: [[message]] }], false, channel());
  const fetched = await h.service.fetchMessages("500", 50);
  expect(fetched.isErr() && fetched.error.message).toContain("discord_list_forum_posts");
  const found = (await h.service.searchMessages({ kind: "channel", channelId: "500" }, {})).unwrap();
  expect(found.messages[0]).toMatchObject({ guildId: "100", url: "https://discord.com/channels/100/789/456" });
  const guild = serviceHarness([{ total_results: 1, messages: [[message]] }]);
  const wide = (await guild.service.searchMessages({ kind: "guild", guildId: "100" }, {})).unwrap();
  expect(wide.messages[0]?.guildId).toBe("100");
});
