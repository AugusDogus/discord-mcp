import { expect, test } from "bun:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { z } from "zod";
import { AttachmentUploads } from "@/lib/discord/attachment-uploads";
import { SecretPickups } from "@/lib/discord/secret-pickups";
import { serviceHarness } from "@/lib/discord/testing/fake-service";
import type { DiscordMcpContext } from "./context";
import { createDiscordMcpServer } from "./server";

const result = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
  }),
});
const call = async (name: string, args: Record<string, unknown>, extras: Partial<DiscordMcpContext>) => {
  const handler = createMcpHandler(() =>
    createDiscordMcpServer({
      ...extras,
      auth: { userId: "123", clientId: "test-client", grantId: "test-grant", discordAccountId: "test-account", scopes: ["discord:read", "discord:write"] },
    }),
  );
  const response = await handler.fetch(
    new Request("https://discord-mcp.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return result.parse(JSON.parse(data ? data.slice(6) : text)).result;
};
const challenge = Response.json(
  { message: "Two factor is required for this operation", code: 60003, mfa: { ticket: "test-ticket", methods: [{ type: "totp" }, { type: "sms" }] } },
  { status: 401 },
);
const app = { id: "123", name: "PK Secret Santa", redirect_uris: [], integration_types_config: { "0": { oauth2_install_params: { scopes: ["bot"], permissions: "8" } }, "1": {} } };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

test("resetting a client secret goes through two-factor and hands the secret out once, never in the tool result", async () => {
  const h = serviceHarness([challenge, { token: "test-mfa-jwt" }, { secret: "test-secret-not-real" }]);
  const secrets = { store: SecretPickups.create({ now: () => 0, ...SecretPickups.defaults }), origin: "https://discord-mcp.test:6443" };
  const extras: Partial<DiscordMcpContext> = { service: async () => Result.ok(h.service), secrets };

  const first = await call("discord_reset_application_secret", { applicationId: "123", confirm: true }, extras);
  expect(first.isError).toBe(true);
  expect(first.content[0]?.text).toContain('ticket: "test-ticket"');
  expect(first.content[0]?.text).toContain("totp, sms");

  const second = await call(
    "discord_reset_application_secret",
    { applicationId: "123", confirm: true, mfa: { ticket: "test-ticket", type: "totp", code: "123456" } },
    extras,
  );
  expect(second.isError).toBeUndefined();
  expect(JSON.stringify(second)).not.toContain("test-secret-not-real");
  expect(h.calls.slice(1)).toEqual([
    { path: "/mfa/finish", method: "POST", body: { ticket: "test-ticket", mfa_type: "totp", data: "123456" } },
    { path: "/applications/123/reset", method: "POST", body: null },
  ]);
  expect(h.headers[2]?.get("x-discord-mfa-authorization")).toBe("test-mfa-jwt");

  const pickup = z
    .object({ pickup: z.object({ url: z.string(), headers: z.object({ "x-pickup-token": z.string() }) }) })
    .parse(second.structuredContent).pickup;
  const id = pickup.url.split("/").at(-1) ?? "";
  expect(secrets.store.collect(id, "wrong-token").isErr()).toBe(true);
  expect(secrets.store.collect(id, pickup.headers["x-pickup-token"]).unwrap()).toBe("test-secret-not-real");
  expect(secrets.store.collect(id, pickup.headers["x-pickup-token"]).isErr()).toBe(true);
});
test("revoking ADMINISTRATOR from a bot's role keeps its other permissions", async () => {
  // ADMINISTRATOR (8) + SEND_MESSAGES (2048) + an unnamed bit (1 << 60).
  const permissions = (8n + 2048n + (1n << 60n)).toString();
  const botRole = { id: "456", name: "PK Secret Santa", position: 3, permissions, managed: true, tags: { bot_id: "123" } };
  const h = serviceHarness([{ ...botRole, permissions: (2048n + (1n << 60n)).toString() }], false, { guildRoles: [botRole] });
  const updated = await call(
    "discord_update_guild_role",
    { guildId: "999", roleId: "456", revoke: ["ADMINISTRATOR"], confirm: true },
    { service: async () => Result.ok(h.service) },
  );
  expect(updated.isError).toBeUndefined();
  expect(h.calls).toEqual([{ path: "/guilds/999/roles/456", method: "PATCH", body: { permissions: (2048n + (1n << 60n)).toString() } }]);
  expect(updated.structuredContent).toMatchObject({
    before: { botId: "123", permissions: ["ADMINISTRATOR", "SEND_MESSAGES"] },
    after: { permissions: ["SEND_MESSAGES"], unknownBits: (1n << 60n).toString() },
  });
});
test("an uploaded icon becomes a data URL, and clearing one install context keeps the other", async () => {
  const uploads = { store: AttachmentUploads.create({ now: () => 0, ...AttachmentUploads.defaults }), origin: "https://discord-mcp.test:6443" };
  const ticket = uploads.store.begin({ userId: "123", accountId: "test-account" }, "icon.png").unwrap();
  await uploads.store.receive(ticket.uploadId, ticket.token, async () => Result.ok(PNG));
  const h = serviceHarness([app, app]);
  const updated = await call(
    "discord_update_application",
    {
      applicationId: "123",
      icon: { uploadId: ticket.uploadId },
      redirectUris: ["https://pk-secret-santa.vercel.app/api/auth/callback/discord"],
      public: false,
      installContexts: { guild: null },
    },
    { service: async () => Result.ok(h.service), uploads },
  );
  expect(updated.isError).toBeUndefined();
  expect(h.calls[1]).toEqual({
    path: "/applications/123",
    method: "PATCH",
    body: {
      icon: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
      redirect_uris: ["https://pk-secret-santa.vercel.app/api/auth/callback/discord"],
      bot_public: false,
      integration_types_config: { "0": { oauth2_install_params: null }, "1": {} },
    },
  });
  expect(uploads.store.file({ userId: "123", accountId: "test-account" }, ticket.uploadId).isErr()).toBe(true);
});
test("an image that is not PNG, JPEG, GIF or WebP is refused before reaching Discord", async () => {
  const h = serviceHarness();
  const refused = await call(
    "discord_update_application_bot",
    { applicationId: "123", avatar: { data: Buffer.from("not an image").toString("base64") } },
    { service: async () => Result.ok(h.service) },
  );
  expect(refused.isError).toBe(true);
  expect(refused.content[0]?.text).toContain("not a PNG");
  expect(h.calls).toEqual([]);
});
test("authorizing adds a bot to a server with named permissions and returns the redirect", async () => {
  const h = serviceHarness([{ location: "https://discord.com/oauth2/authorized" }]);
  const authorized = await call(
    "discord_authorize_application",
    { clientId: "123", scopes: ["bot", "applications.commands"], guildId: "999", permissions: ["SEND_MESSAGES", "EMBED_LINKS"], confirm: true },
    { service: async () => Result.ok(h.service) },
  );
  expect(authorized.structuredContent).toEqual({ authorized: true, redirectUrl: "https://discord.com/oauth2/authorized" });
  const url = new URL(`https://test.invalid${h.calls[0]?.path}`);
  expect(url.pathname).toBe("/oauth2/authorize");
  expect(url.searchParams.get("client_id")).toBe("123");
  expect(url.searchParams.get("scope")).toBe("bot applications.commands");
  expect(h.calls[0]?.body).toEqual({ authorize: true, integration_type: 0, guild_id: "999", permissions: String(2048 + 16384) });
});
test("a rejected two-factor code explains how to retry and does not sign the account out", async () => {
  const h = serviceHarness([new Response(JSON.stringify({ code: 60008 }), { status: 400 })]);
  const failed = await call(
    "discord_reset_application_bot_token",
    { applicationId: "123", confirm: true, mfa: { ticket: "test-ticket", type: "sms", code: "000000" } },
    { service: async () => Result.ok(h.service), secrets: { store: SecretPickups.create({ now: () => 0, ...SecretPickups.defaults }), origin: "https://x.test" } },
  );
  expect(failed.isError).toBe(true);
  expect(failed.content[0]?.text).toContain("did not accept the two-factor code");
  expect(h.calls.map((item) => item.path)).toEqual(["/mfa/finish"]);
});
test("list results carry structured content", async () => {
  const h = serviceHarness([[app]]);
  const listed = await call("discord_list_applications", {}, { service: async () => Result.ok(h.service) });
  expect(listed.structuredContent).toMatchObject({
    items: [{ id: "123", name: "PK Secret Santa", installContexts: { guild: { installParams: { scopes: ["bot"], permissions: ["ADMINISTRATOR"] } }, user: { installParams: null } } }],
  });
});
