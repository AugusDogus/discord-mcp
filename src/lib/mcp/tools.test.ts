import { expect, test } from "bun:test";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { z } from "zod";
import { AttachmentUploads } from "@/lib/discord/attachment-uploads";
import { message, serviceHarness } from "@/lib/discord/testing/fake-service";
import type { McpScope } from "@/lib/oauth/scopes";
import { createDiscordMcpServer } from "./server";
import type { DiscordMcpContext } from "./context";

const requests: Readonly<Record<string, Record<string, unknown>>> = {
  discord_get_account: {},
  discord_list_guilds: {},
  discord_list_guild_channels: { guildId: "123" },
  discord_list_dms: {},
  discord_open_dm: { userId: "123" },
  discord_get_user: { userId: "123" },
  discord_fetch_messages: { channelId: "123" },
  discord_fetch_message: { channelId: "123", messageId: "456" },
  discord_search_messages: { channelId: "123" },
  discord_send_message: { channelId: "123", content: "test" },
  discord_create_attachment_upload: { filename: "clip.mp4" },
  discord_list_forum_posts: { channelId: "123" },
  discord_create_forum_post: { channelId: "123", title: "test", content: "test" },
  discord_create_poll: { channelId: "123", question: "test", answers: [{ text: "test" }] },
  discord_get_poll_results: { channelId: "123", messageId: "456" },
  discord_end_poll: { channelId: "123", messageId: "456", confirm: false },
  discord_edit_own_message: { channelId: "123", messageId: "456", content: "test" },
  discord_delete_own_message: { channelId: "123", messageId: "456", confirm: false },
  discord_add_reaction: { channelId: "123", messageId: "456", emoji: "👍" },
  discord_remove_own_reaction: { channelId: "123", messageId: "456", emoji: "👍" },
  discord_create_thread: { channelId: "123", messageId: "456", name: "test" },
  discord_update_thread: { threadId: "123", archived: true },
  discord_invoke_slash_command: { channelId: "123", applicationId: "456", commandName: "test" },
  discord_click_button: { channelId: "123", messageId: "456", customId: "test" },
  discord_select_menu: { channelId: "123", messageId: "456", customId: "test", values: ["test"] },
  discord_join_guild: { invite: "test", confirm: false },
  discord_leave_guild: { guildId: "123", confirm: false },
  discord_get_guild_layout: {},
  discord_replace_guild_layout: { folders: [{ guildIds: ["123"] }], confirm: false },
  discord_list_guild_roles: { guildId: "123" },
  discord_update_guild_role: { guildId: "123", roleId: "456", revoke: ["ADMINISTRATOR"], confirm: false },
  discord_list_applications: {},
  discord_get_application: { applicationId: "123" },
  discord_update_application: { applicationId: "123", name: "test" },
  discord_update_application_bot: { applicationId: "123", username: "test" },
  discord_reset_application_secret: { applicationId: "123", confirm: false },
  discord_reset_application_bot_token: { applicationId: "123", confirm: false },
  discord_authorize_application: { clientId: "123", scopes: ["bot"], guildId: "456", confirm: false },
  discord_create_application: { name: "test", confirm: false },
  discord_get_guild_web_presence: { guildId: "123" },
  discord_set_guild_web_presence: { guildId: "123", channelMessages: { enabled: false } },
  discord_get_user_web_presence_setting: {},
  discord_set_user_web_presence_setting: { showMessageContent: false },
  discord_audit_web_presence: {},
  get_status: {},
};
const reads = new Set([
  "discord_get_account",
  "discord_list_guilds",
  "discord_list_guild_channels",
  "discord_list_dms",
  "discord_get_user",
  "discord_fetch_messages",
  "discord_fetch_message",
  "discord_search_messages",
  "discord_list_forum_posts",
  "discord_get_poll_results",
  "discord_get_guild_layout",
  "discord_list_guild_roles",
  "discord_list_applications",
  "discord_get_application",
  "discord_get_guild_web_presence",
  "discord_get_user_web_presence_setting",
  "discord_audit_web_presence",
  "get_status",
]);
const rpc = async (
  scopes: readonly McpScope[],
  method: string,
  params: Record<string, unknown> = {},
  extras: Partial<DiscordMcpContext> = {},
  authInfo?: AuthInfo,
) => {
  const handler = createMcpHandler(() =>
    createDiscordMcpServer({
      ...extras,
      auth: { userId: "123", clientId: "test-client", grantId: "test-grant", discordAccountId: "test-account", scopes },
    }),
  );
  return handler.fetch(
    new Request("https://discord-mcp.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    authInfo ? { authInfo } : undefined,
  );
};
const json = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : text);
};
const result = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string() })),
  }),
});

test("HTTP MCP exposes every source tool and get_status, preserving annotations and dropping attachmentPaths", async () => {
  const response = await json(await rpc(["discord:read", "discord:write"], "tools/list"));
  const tools = z
    .object({
      result: z.object({
        tools: z.array(
          z.object({
            name: z.string(),
            annotations: z.object({ readOnlyHint: z.boolean(), destructiveHint: z.boolean() }),
            inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }),
          }),
        ),
      }),
    })
    .parse(response).result.tools;
  expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(requests).sort());
  for (const tool of tools) {
    expect(tool.annotations.readOnlyHint).toBe(reads.has(tool.name));
    expect(tool.annotations.destructiveHint).toBe(
      [
        "discord_delete_own_message",
        "discord_end_poll",
        "discord_leave_guild",
        "discord_replace_guild_layout",
        "discord_reset_application_secret",
        "discord_reset_application_bot_token",
      ].includes(tool.name),
    );
    expect(tool.inputSchema.properties).not.toHaveProperty("attachmentPaths");
  }
});
test("every tool enforces its read or write scope before loading account credentials", async () => {
  let loaded = 0;
  for (const [name, args] of Object.entries(requests)) {
    const expected = reads.has(name) ? "discord:read" : "discord:write";
    const scopes: McpScope[] = [expected === "discord:read" ? "discord:write" : "discord:read"];
    const response = await rpc(
      scopes,
      "tools/call",
      { name, arguments: args },
      {
        service: async () => {
          loaded++;
          return Result.err({ message: "Should not load." });
        },
        health: async () => {
          loaded++;
          return Result.ok({ kind: "login", account: null });
        },
      },
    );
    const parsed = result.parse(await json(response)).result;
    expect(parsed.isError).toBe(true);
    expect(parsed.content[0]?.text).toContain(expected);
  }
  expect(loaded).toBe(0);
});
test("HTTP scope challenges return 403; destructive calls with confirm false make no Discord requests", async () => {
  const response = await rpc(
    ["discord:read"],
    "tools/call",
    { name: "discord_send_message", arguments: requests.discord_send_message },
    {},
    {
      token: "test-access-token-not-real",
      clientId: "test",
      scopes: ["discord:read"],
      resource: new URL("https://discord-mcp.test/api/mcp"),
    },
  );
  expect(response.status).toBe(403);
  expect(response.headers.get("www-authenticate")).toContain('scope="discord:write"');
  const h = serviceHarness();
  for (const name of [
    "discord_delete_own_message",
    "discord_end_poll",
    "discord_leave_guild",
    "discord_replace_guild_layout",
    "discord_join_guild",
    "discord_update_guild_role",
    "discord_reset_application_secret",
    "discord_reset_application_bot_token",
    "discord_authorize_application",
  ]) {
    const called = result.parse(
      await json(
        await rpc(
          ["discord:write"],
          "tools/call",
          { name, arguments: requests[name] },
          { service: async () => Result.ok(h.service) },
        ),
      ),
    ).result;
    expect(called.isError).toBe(true);
    expect(called.content[0]?.text).toContain("confirm");
  }
  expect(h.calls).toEqual([]);
});
test("get_status reports token health without exposing a token", async () => {
  const response = result.parse(
    await json(
      await rpc(
        ["discord:read"],
        "tools/call",
        { name: "get_status", arguments: {} },
        { health: async () => Result.ok({ kind: "login", account: null }) },
      ),
    ),
  ).result;
  expect(response.isError).toBeUndefined();
  expect(response.content[0]?.text).toContain('"login"');
});
test("tools and get_status act as the grant's Discord account, with no account argument", async () => {
  const seen: unknown[] = [];
  const h = serviceHarness([[{ id: "123", name: "Test" }]]);
  const extras: Partial<DiscordMcpContext> = {
    service: async (account) => {
      seen.push(account);
      return Result.ok(h.service);
    },
    health: async (account) => {
      seen.push(account);
      return Result.ok({ kind: "login", account: null });
    },
  };
  const response = await json(await rpc(["discord:read"], "tools/list"));
  const tools = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }) })) }) }).parse(response).result.tools;
  for (const tool of tools) expect(tool.inputSchema.properties ?? {}).not.toHaveProperty("account");
  for (const name of ["discord_list_guilds", "get_status"])
    expect(result.parse(await json(await rpc(["discord:read"], "tools/call", { name, arguments: {} }, extras))).result.isError).toBeUndefined();
  expect(seen).toEqual([
    { userId: "123", accountId: "test-account" },
    { userId: "123", accountId: "test-account" },
  ]);
});
const uploadsHarness = () => ({
  store: AttachmentUploads.create({ now: () => 0, ...AttachmentUploads.defaults }),
  origin: "https://discord-mcp.test:6443",
});
const call = async (name: string, args: Record<string, unknown>, extras: Partial<DiscordMcpContext>) =>
  result.parse(await json(await rpc(["discord:write"], "tools/call", { name, arguments: args }, extras))).result;

test("discord_send_message exposes optional content and upload or base64 attachments in its schema", async () => {
  const response = await json(await rpc(["discord:write"], "tools/list"));
  const tools = z
    .object({ result: z.object({ tools: z.array(z.object({ name: z.string(), description: z.string(), inputSchema: z.record(z.string(), z.unknown()) })) }) })
    .parse(response).result.tools;
  const send = tools.find((tool) => tool.name === "discord_send_message");
  const schema = z
    .object({
      required: z.array(z.string()),
      properties: z.object({
        attachments: z.object({ maxItems: z.literal(10), items: z.object({ anyOf: z.array(z.object({ required: z.array(z.string()) })) }) }),
      }),
    })
    .parse(send?.inputSchema);
  expect(schema.required).toEqual(["channelId"]);
  expect(schema.properties.attachments.items.anyOf.map((option) => option.required)).toEqual([["uploadId"], ["filename", "data"]]);
  expect(send?.description).toContain("discord_create_attachment_upload");
  expect(send?.description).toContain("10 MiB per file without Nitro");
});
test("an agent uploads a file over HTTP and sends it with no text; the upload is used once by its own account", async () => {
  const uploads = uploadsHarness();
  const sent = { ...message, content: "", attachments: [{ id: "1", filename: "clip.mp4", size: 5, url: "https://cdn.discordapp.com/x/clip.mp4" }] };
  const h = serviceHarness([sent]);
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service), uploads };
  const created = await call("discord_create_attachment_upload", { filename: "clip.mp4" }, extras);
  expect(created.isError).toBeUndefined();
  const ticket = z
    .object({ uploadId: z.string(), uploadUrl: z.string(), method: z.literal("PUT"), headers: z.object({ "x-upload-token": z.string() }), curl: z.string() })
    .parse(JSON.parse(created.content[0]?.text ?? ""));
  expect(ticket.uploadUrl).toBe(`https://discord-mcp.test:6443/api/uploads/${ticket.uploadId}`);
  expect(ticket.curl).toContain(ticket.headers["x-upload-token"]);
  expect(h.calls).toEqual([]);

  const put = new Request(ticket.uploadUrl, { method: "PUT", body: new Uint8Array([1, 2, 3, 4, 5]) });
  const received = await uploads.store.receive(ticket.uploadId, ticket.headers["x-upload-token"], (max) =>
    AttachmentUploads.readBody(put, max),
  );
  expect(received.unwrap()).toMatchObject({ size: 5, filename: "clip.mp4" });

  const first = await call("discord_send_message", { channelId: "789", attachments: [{ uploadId: ticket.uploadId }] }, extras);
  expect(first.isError).toBeUndefined();
  expect(h.clientCalls[0]?.args).toMatchObject({ content: "", files: [{ filename: "clip.mp4", base64: Buffer.from([1, 2, 3, 4, 5]).toString("base64") }] });

  const reused = await call("discord_send_message", { channelId: "789", attachments: [{ uploadId: ticket.uploadId }] }, extras);
  expect(reused.isError).toBe(true);
  expect(reused.content[0]?.text).toContain("was not found");
  expect(h.calls).toHaveLength(1);
});
test("uploads from another Discord account and messages with neither text nor files never reach Discord", async () => {
  const uploads = uploadsHarness();
  const h = serviceHarness();
  const foreign = uploads.store.begin({ userId: "123", accountId: "other-account" }, "clip.mp4").unwrap();
  await uploads.store.receive(foreign.uploadId, foreign.token, async () => Result.ok(new Uint8Array([1])));
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service), uploads };
  const stolen = await call("discord_send_message", { channelId: "789", attachments: [{ uploadId: foreign.uploadId }] }, extras);
  expect(stolen.isError).toBe(true);
  expect(stolen.content[0]?.text).toContain("was not found");
  const empty = await call("discord_send_message", { channelId: "789" }, extras);
  expect(empty.isError).toBe(true);
  expect(empty.content[0]?.text).toContain("text content or at least one attachment");
  expect(h.calls).toEqual([]);
});
test("inline base64 attachments send without an upload", async () => {
  const h = serviceHarness([message]);
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service), uploads: uploadsHarness() };
  const sent = await call(
    "discord_send_message",
    { channelId: "789", content: "notes", attachments: [{ filename: "notes.txt", data: Buffer.from("hello").toString("base64") }] },
    extras,
  );
  expect(sent.isError).toBeUndefined();
  expect(h.clientCalls[0]?.args).toMatchObject({ content: "notes", files: [{ filename: "notes.txt", base64: Buffer.from("hello").toString("base64") }] });
});
test("Web Presence setters default to a dry run over HTTP: confirm is optional and omitting it sends only reads", async () => {
  const response = await json(await rpc(["discord:write"], "tools/list"));
  const tools = z
    .object({ result: z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ required: z.array(z.string()).optional() }) })) }) })
    .parse(response).result.tools;
  expect(tools.find((tool) => tool.name === "discord_set_guild_web_presence")?.inputSchema.required).toEqual(["guildId"]);
  expect(tools.find((tool) => tool.name === "discord_set_user_web_presence_setting")?.inputSchema.required).toEqual(["showMessageContent"]);
  const content = { enabled: true, channels: [{ channel_id: "10", eligible: true, included: true }] };
  const h = serviceHarness([{ channel_summaries: content, channel_messages: content }], false, {
    listGuilds: [{ id: "123", name: "Test", permissions: "32", features: ["DISCOVERABLE"] }],
    guildChannels: [{ id: "10", type: 0, name: "general" }],
    settings: { dataVersion: 1, folders: [], swpOptedOut: null },
  });
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service) };
  for (const [name, args] of [
    ["discord_set_guild_web_presence", requests.discord_set_guild_web_presence],
    ["discord_set_user_web_presence_setting", requests.discord_set_user_web_presence_setting],
  ] as const) {
    const called = await call(name, args ?? {}, extras);
    expect(called.isError).toBeUndefined();
    expect(JSON.parse(called.content[0]?.text ?? "")).toMatchObject({ result: "dry_run" });
  }
  expect(h.calls.map((item) => item.method)).toEqual(["GET"]);
});
test("discord_list_guilds filters to administrable guilds over HTTP", async () => {
  const h = serviceHarness([], false, { listGuilds: [{ id: "1", name: "Admin", permissions: "8" }, { id: "2", name: "Member", permissions: "0" }] });
  const listed = result.parse(
    await json(await rpc(["discord:read"], "tools/call", { name: "discord_list_guilds", arguments: { onlyAdministrable: true } }, { service: async () => Result.ok(h.service) })),
  ).result;
  expect(JSON.parse(listed.content[0]?.text ?? "")).toMatchObject([{ id: "1", administrator: true, discoverable: false, canChangeWebPresence: false }]);
});
test("an uploaded image becomes a forum post with no text over HTTP; the upload is used once, and the schemas expose tags and attachments", async () => {
  const response = await json(await rpc(["discord:read", "discord:write"], "tools/list"));
  const tools = z
    .object({ result: z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.record(z.string(), z.unknown()) })) }) })
    .parse(response).result.tools;
  const create = z
    .object({
      required: z.array(z.string()),
      properties: z.object({
        tagIds: z.object({ maxItems: z.literal(5) }),
        attachments: z.object({ items: z.object({ anyOf: z.array(z.object({ required: z.array(z.string()) })) }) }),
      }),
    })
    .parse(tools.find((tool) => tool.name === "discord_create_forum_post")?.inputSchema);
  expect(create.required).toEqual(["channelId", "title"]);
  expect(create.properties.attachments.items.anyOf.map((option) => option.required)).toEqual([["uploadId"], ["filename", "data"]]);
  expect(Object.keys(z.object({ properties: z.record(z.string(), z.unknown()) }).parse(tools.find((tool) => tool.name === "discord_list_forum_posts")?.inputSchema).properties)).toEqual(
    ["channelId", "archived", "tagIds", "sortBy", "sortOrder", "limit", "offset"],
  );

  const uploads = uploadsHarness();
  const h = serviceHarness([{ id: "600", type: 11, guild_id: "100", name: "Pic" }], false, {
    channel: { id: "500", type: 15, guild_id: "100", available_tags: [] },
    uploadFiles: [{ filename: "pic.png", uploadedFilename: "abc/pic.png" }],
  });
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service), uploads };
  const ticket = uploads.store.begin({ userId: "123", accountId: "test-account" }, "pic.png").unwrap();
  await uploads.store.receive(ticket.uploadId, ticket.token, async () => Result.ok(new Uint8Array([1, 2, 3])));
  const post = await call("discord_create_forum_post", { channelId: "500", title: "Pic", attachments: [{ uploadId: ticket.uploadId }] }, extras);
  expect(post.isError).toBeUndefined();
  expect(JSON.parse(post.content[0]?.text ?? "")).toMatchObject({ threadId: "600", url: "https://discord.com/channels/100/600" });
  expect(h.clientCalls.find((entry) => entry.tool === "uploadFiles")?.args).toMatchObject({ files: [{ filename: "pic.png", base64: Buffer.from([1, 2, 3]).toString("base64") }] });
  const reused = await call("discord_create_forum_post", { channelId: "500", title: "Pic", attachments: [{ uploadId: ticket.uploadId }] }, extras);
  expect(reused.content[0]?.text).toContain("was not found");
  expect(h.calls).toHaveLength(1);
});
