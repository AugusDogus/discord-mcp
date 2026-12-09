import { expect, test } from "bun:test";
import { PreloadedUserSettings } from "discord-protos";
import { z } from "zod";
import { serviceHarness } from "./testing/fake-service";

// The fake account's user ID is "123".
const guilds = [
  { id: "1", name: "Owned", owner: true, permissions: "2251799813685247", features: ["COMMUNITY", "DISCOVERABLE"] },
  { id: "2", name: "Admin", owner: false, permissions: "8", features: ["DISCOVERABLE", "SWP_CHANNEL_MESSAGES_DISABLED"] },
  { id: "3", name: "Manager", owner: false, permissions: "32", features: ["DISCOVERABLE", "SWP_CHANNEL_SUMMARIES_DISABLED"] },
  { id: "4", name: "Member", owner: false, permissions: "1024", features: ["COMMUNITY"] },
];
const content = {
  channel_summaries: {
    enabled: true,
    channels: [
      { channel_id: "10", eligible: true, included: true },
      { channel_id: "11", eligible: true, included: false },
      { channel_id: "12", eligible: false, included: false },
    ],
  },
  channel_messages: {
    enabled: true,
    channels: [
      { channel_id: "10", eligible: true, included: true },
      { channel_id: "11", eligible: true, included: true },
      { channel_id: "12", eligible: false, included: false },
    ],
  },
};
const channels = [
  { id: "10", type: 0, name: "general" },
  { id: "11", type: 5, name: "announcements" },
  { id: "12", type: 0, name: "staff" },
];
const settings = (privacy?: { swpMessagePromotionOptedOut: { value: boolean } }, dataVersion = 7) => ({
  settings: PreloadedUserSettings.toBase64(PreloadedUserSettings.create({ versions: { dataVersion }, ...(privacy ? { privacy } : {}) })),
});
const forbidden = () => new Response(null, { status: 403 });

test("list guilds decodes permissions, ownership, discoverability and guild-level Web Presence", async () => {
  const h = serviceHarness([], false, { listGuilds: guilds });
  const all = (await h.service.listGuilds()).unwrap();
  expect(all.map(({ id, permissions, owner, administrator, manageGuild, canChangeWebPresence, discoverable, webPresence }) => ({
    id, permissions, owner, administrator, manageGuild, canChangeWebPresence, discoverable, webPresence,
  }))).toEqual([
    { id: "1", permissions: "2251799813685247", owner: true, administrator: true, manageGuild: true, canChangeWebPresence: true, discoverable: true, webPresence: { channelSummariesEnabled: true, channelMessagesEnabled: true } },
    { id: "2", permissions: "8", owner: false, administrator: true, manageGuild: true, canChangeWebPresence: true, discoverable: true, webPresence: { channelSummariesEnabled: true, channelMessagesEnabled: false } },
    { id: "3", permissions: "32", owner: false, administrator: false, manageGuild: true, canChangeWebPresence: true, discoverable: true, webPresence: { channelSummariesEnabled: false, channelMessagesEnabled: true } },
    { id: "4", permissions: "1024", owner: false, administrator: false, manageGuild: false, canChangeWebPresence: false, discoverable: false, webPresence: null },
  ]);
  const administrable = (await h.service.listGuilds({ onlyAdministrable: true })).unwrap();
  expect(administrable.map((guild) => guild.id)).toEqual(["1", "2"]);
});
test("an owner_id match counts as ownership when Discord omits owner, and a missing bitfield grants nothing", async () => {
  const h = serviceHarness([], false, { listGuilds: [{ id: "5", name: "Mine", owner_id: "123" }, { id: "6", name: "Bare" }] });
  const [mine, bare] = (await h.service.listGuilds()).unwrap();
  expect(mine).toMatchObject({ owner: true, administrator: true, permissions: null });
  expect(bare).toMatchObject({ owner: false, administrator: false, manageGuild: false, permissions: null });
});
test("reading guild Web Presence uses discoverable-content and names each feature's channels", async () => {
  const h = serviceHarness([guilds, content, channels]);
  expect((await h.service.getGuildWebPresence("1")).unwrap()).toEqual({
    guildId: "1",
    channelSummaries: {
      enabled: true,
      includedChannels: [{ id: "10", name: "general" }],
      excludedChannels: [{ id: "11", name: "announcements" }],
      ineligibleChannels: [{ id: "12", name: "staff" }],
    },
    channelMessages: {
      enabled: true,
      includedChannels: [{ id: "10", name: "general" }, { id: "11", name: "announcements" }],
      excludedChannels: [],
      ineligibleChannels: [{ id: "12", name: "staff" }],
    },
  });
  expect(h.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /users/@me/guilds?limit=200",
    "GET /guilds/1/discoverable-content",
    "GET /guilds/1/channels",
  ]);
});
test("a 403 on Web Presence explains who can read it and that nothing changed", async () => {
  const h = serviceHarness([guilds, forbidden()]);
  const result = await h.service.getGuildWebPresence("3");
  expect(result.isErr() && result.error.message).toContain("only the owner and Administrator members can change them");
  expect(result.isErr() && result.error.message).toContain("Nothing was changed.");
  expect(result.isErr() && result.error.status).toBe(403);
});
test("setting guild Web Presence without confirm reads only and describes the minimal change", async () => {
  const h = serviceHarness([guilds, content, channels]);
  const change = { channelMessages: { enabled: false, excludeChannelIds: ["11"] }, channelSummaries: { includeChannelIds: ["10"] } };
  expect((await h.service.setGuildWebPresence("1", change, false)).unwrap()).toEqual({
    result: "dry_run",
    message: "Dry run: nothing was changed. Call again with the same arguments and confirm: true to apply these changes.",
    changes: [
      {
        feature: "channelMessages",
        title: "Channel Messages on the web",
        enabled: { from: true, to: false },
        include: [],
        exclude: [{ id: "11", name: "announcements" }],
      },
    ],
  });
  expect(h.calls.every((call) => call.method === "GET")).toBe(true);
  expect(h.statuses).toEqual([]);
});
test("confirmed guild Web Presence changes PATCH only what differs, as the client does", async () => {
  const updated = {
    ...content,
    channel_messages: { ...content.channel_messages, enabled: false },
    channel_summaries: { ...content.channel_summaries, channels: content.channel_summaries.channels.map((channel) => ({ ...channel, included: channel.eligible })) },
  };
  const h = serviceHarness([guilds, content, channels, updated]);
  const result = (
    await h.service.setGuildWebPresence(
      "1",
      { channelMessages: { enabled: false }, channelSummaries: { enabled: true, includeChannelIds: ["10", "11"] } },
      true,
    )
  ).unwrap();
  expect(h.calls[3]).toEqual({
    path: "/guilds/1/discoverable-content",
    method: "PATCH",
    body: {
      channel_summaries: { channels: [{ channel_id: "11", included: true }] },
      channel_messages: { enabled: false },
    },
  });
  expect(result).toMatchObject({
    result: "applied",
    settings: { channelMessages: { enabled: false }, channelSummaries: { excludedChannels: [] } },
  });
});
test("a request that matches the current settings sends no PATCH, even with confirm", async () => {
  const h = serviceHarness([guilds, content, channels]);
  const result = await h.service.setGuildWebPresence("1", { channelMessages: { enabled: true, includeChannelIds: ["10"] } }, true);
  expect(result.unwrap()).toMatchObject({ result: "unchanged" });
  expect(h.calls.map((call) => call.method)).toEqual(["GET", "GET", "GET"]);
});
test("unknown, ineligible or contradictory channels are refused before any write", async () => {
  for (const [change, message] of [
    [{ channelMessages: { includeChannelIds: ["99"] } }, "not in guild 1's Channel Messages on the web channel list"],
    [{ channelSummaries: { includeChannelIds: ["12"] } }, "not eligible for Channel Summaries on the web"],
    [{ channelMessages: { includeChannelIds: ["10"], excludeChannelIds: ["10"] } }, "both includeChannelIds and excludeChannelIds"],
  ] as const) {
    const h = serviceHarness([guilds, content, channels]);
    const result = await h.service.setGuildWebPresence("1", change, true);
    expect(result.isErr() && result.error.message).toContain(message);
    expect(h.calls.map((call) => call.method)).toEqual(["GET", "GET", "GET"]);
  }
});
test("a refused Web Presence PATCH says a write may have reached Discord", async () => {
  const h = serviceHarness([guilds, content, channels, forbidden()]);
  const result = await h.service.setGuildWebPresence("1", { channelMessages: { enabled: false } }, true);
  expect(result.isErr() && result.error.message).toContain("A write may have reached Discord");
});
test("the member setting reads as Discord's default until saved, and as the inverse of opted-out once saved", async () => {
  const h = serviceHarness([settings(), settings({ swpMessagePromotionOptedOut: { value: true } })]);
  expect((await h.service.getUserWebPresenceSetting()).unwrap()).toMatchObject({ source: "default", showMessageContent: null });
  expect((await h.service.getUserWebPresenceSetting()).unwrap()).toMatchObject({ source: "explicit", showMessageContent: false });
  expect(h.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /users/@me/settings-proto/1",
    "GET /users/@me/settings-proto/1",
  ]);
});
test("setting the member switch without confirm only reads", async () => {
  const h = serviceHarness([settings()]);
  expect((await h.service.setUserWebPresenceSetting(false, false)).unwrap()).toMatchObject({
    result: "dry_run",
    change: { from: null, to: false },
  });
  expect(h.calls.map((call) => call.method)).toEqual(["GET"]);
});
test("a confirmed member switch PATCHes only privacy.swp_message_promotion_opted_out with the data version", async () => {
  const saved = settings({ swpMessagePromotionOptedOut: { value: true } }, 8);
  const h = serviceHarness([settings(undefined, 7), saved]);
  const result = (await h.service.setUserWebPresenceSetting(false, true)).unwrap();
  expect(result).toMatchObject({ result: "applied", change: { from: null, to: false }, setting: { source: "explicit", showMessageContent: false } });
  const body = z.object({ settings: z.string(), required_data_version: z.number() }).parse(h.calls[1]?.body);
  expect(h.calls[1]).toMatchObject({ path: "/users/@me/settings-proto/1", method: "PATCH" });
  expect(body.required_data_version).toBe(7);
  // Field 8 (privacy) holding only field 35 (swp_message_promotion_opted_out) = BoolValue { value: true }.
  expect([...Buffer.from(body.settings, "base64")]).toEqual([0x42, 0x05, 0x9a, 0x02, 0x02, 0x08, 0x01]);
});
test("a matching member setting is not rewritten, and a concurrent change is reported", async () => {
  const unchanged = serviceHarness([settings({ swpMessagePromotionOptedOut: { value: false } })]);
  expect((await unchanged.service.setUserWebPresenceSetting(true, true)).unwrap()).toMatchObject({ result: "unchanged" });
  expect(unchanged.calls).toHaveLength(1);
  const raced = serviceHarness([settings(), { ...settings(), out_of_date: true }]);
  const result = await raced.service.setUserWebPresenceSetting(true, true);
  expect(result.isErr() && result.error.message).toContain("changed in another client");
});
test("the audit reads settings only where the client would show them and keeps per-guild failures", async () => {
  const h = serviceHarness([guilds, settings({ swpMessagePromotionOptedOut: { value: true } }), content, forbidden(), new Response(null, { status: 404 })]);
  const audit = (await h.service.auditWebPresence()).unwrap();
  expect(h.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /users/@me/guilds?limit=200",
    "GET /users/@me/settings-proto/1",
    "GET /guilds/1/discoverable-content",
    "GET /guilds/2/discoverable-content",
    "GET /guilds/3/discoverable-content",
  ]);
  expect(audit.memberSetting).toMatchObject({ source: "explicit", showMessageContent: false });
  expect(audit.guilds.map((guild) => guild.webPresence)).toEqual([
    {
      source: "settings",
      channelSummaries: { enabled: true, includedChannelCount: 1, eligibleChannelCount: 2 },
      channelMessages: { enabled: true, includedChannelCount: 2, eligibleChannelCount: 2 },
    },
    {
      source: "settings_unreadable",
      error: expect.stringContaining("HTTP 403"),
      channelSummariesEnabled: true,
      channelMessagesEnabled: false,
    },
    {
      source: "settings_unreadable",
      error: expect.stringContaining("not rolled the Web Presence settings out"),
      channelSummariesEnabled: false,
      channelMessagesEnabled: true,
    },
    { source: "not_discoverable" },
  ]);
  expect(audit.summary).toEqual({
    guildCount: 4,
    discoverableCount: 3,
    webPresenceManageableCount: 3,
    channelMessagesOn: [
      { id: "1", name: "Owned", canChangeWebPresence: true },
      { id: "3", name: "Manager", canChangeWebPresence: true },
    ],
    channelSummariesOn: [
      { id: "1", name: "Owned", canChangeWebPresence: true },
      { id: "2", name: "Admin", canChangeWebPresence: true },
    ],
  });
  expect(h.statuses).toEqual([]);
});
test("Web Presence tools send no Web Presence request where the client would not show the settings", async () => {
  const member = [{ id: "7", name: "Member", permissions: "1024", features: ["DISCOVERABLE"] }];
  for (const [list, guildId, reason] of [
    [guilds, "99", "not a member of guild 99"],
    [guilds, "4", "is not Discoverable"],
    [member, "7", "lacks the Manage Server permission"],
  ] as const) {
    for (const call of [
      (h: ReturnType<typeof serviceHarness>) => h.service.getGuildWebPresence(guildId),
      (h: ReturnType<typeof serviceHarness>) => h.service.setGuildWebPresence(guildId, { channelMessages: { enabled: false } }, true),
    ]) {
      const h = serviceHarness([list]);
      const result = await call(h);
      expect(result.isErr() && result.error.message).toContain(reason);
      expect(result.isErr() && result.error.message).toContain("no Web Presence request was sent");
      expect(h.calls.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /users/@me/guilds?limit=200"]);
    }
  }
});
