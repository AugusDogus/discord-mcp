import type { McpServer } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import * as z from "zod/v4";
import { DiscordPermissions } from "@/lib/discord/permissions";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { OAuthContext } from "@/lib/oauth/context";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";
import { ToolRunner } from "./tool-runner";
import { confirm, destructiveAnnotations, readAnnotations, snowflake, writeAnnotations } from "./tool-schema";
import { ToolUploads } from "./uploads";

/**
 * The Discord developer portal and OAuth2 consent screen as tools, so agents
 * manage the account's own apps and bots without driving a browser.
 */

const secretStore = (ctx: DiscordMcpContext) => ctx.secrets?.store ?? DiscordRuntime.secrets();
const secretOrigin = (ctx: DiscordMcpContext) => ctx.secrets?.origin ?? OAuthContext.originFromEnv().origin;

/** Holds a new secret for one-time pickup and describes how to collect it; the secret itself is not returned. */
const pickup = (ctx: DiscordMcpContext, applicationId: string, kind: "client secret" | "bot token") =>
  (secret: string) => {
    const { pickupId, token, expiresAt } = secretStore(ctx).deposit(secret);
    const url = `${secretOrigin(ctx)}/api/secrets/${pickupId}`;
    const file = kind === "client secret" ? "client-secret" : "bot-token";
    return {
      applicationId,
      reset: kind,
      previous: `Every earlier ${kind} for this application stopped working.`,
      pickup: { url, method: "GET", headers: { "x-pickup-token": token }, expiresAt },
      curl: `curl --fail-with-body -sS -H 'x-pickup-token: ${token}' '${url}' -o '<path to save the ${file}>'`,
      next: `The new ${kind} is not shown here. Run the curl command on a machine that can reach this server to save it straight to a file or secret store, without printing it. The pickup works once and expires at ${expiresAt}; if it is lost, reset again.`,
    };
  };

const permissions = z.array(DiscordPermissions.name);
const installParams = z.strictObject({
  scopes: z.array(z.string().min(1)).min(1).describe('OAuth2 scopes, e.g. ["bot", "applications.commands"]'),
  permissions: permissions.default([]).describe("Permissions the bot asks for when installed; usually few, never ADMINISTRATOR unless needed"),
});

export function registerApplicationsTools(server: McpServer, ctx: DiscordMcpContext): void {
  server.registerTool(
    "discord_list_applications",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "List applications",
      description:
        "List the Discord applications (developer portal apps and their bots) the account owns or develops through a team, with OAuth2 redirects, install settings and bot profile. Secrets are never included.",
      annotations: readAnnotations,
    },
    async () => ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.listApplications()),
  );
  server.registerTool(
    "discord_get_application",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Get application",
      description: "Read one of the account's Discord applications: settings, OAuth2 redirects, install settings, public key and bot profile. Secrets are never included.",
      inputSchema: z.object({ applicationId: snowflake }),
      annotations: readAnnotations,
    },
    async ({ applicationId }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.getApplication(applicationId)),
  );
  server.registerTool(
    "discord_update_application",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Update application",
      description:
        "Change an application's developer portal settings: name, description, icon, OAuth2 redirect URIs (the full list, replacing the old one), whether anyone can add its bot (public), install settings, interactions endpoint, and links. Only given fields change. Upload an icon file first with discord_create_attachment_upload (e.g. filename icon.png) and pass { uploadId }. A private app (public: false) cannot keep a Discord-provided install link: set installContexts.guild and installContexts.user to null first. Creating new applications is not available because Discord requires a captcha; ask the user to create it in the developer portal.",
      inputSchema: z.object({
        applicationId: snowflake,
        name: z.string().min(2).max(32).optional(),
        description: z.string().max(400).nullable().optional(),
        icon: ToolUploads.image.optional().describe("App icon shown on Discord's sign-in and install screens; null removes it"),
        redirectUris: z.array(z.url()).max(10).optional().describe("Complete list of OAuth2 redirect URIs; replaces the current list"),
        public: z.boolean().optional().describe("Whether anyone, not just the owner, can add the bot to servers"),
        requireCodeGrant: z.boolean().optional(),
        installContexts: z
          .strictObject({
            guild: installParams.nullable().optional().describe("Server install link parameters; null for no Discord-provided link"),
            user: installParams.nullable().optional().describe("User install link parameters; null for no Discord-provided link"),
          })
          .optional(),
        interactionsEndpointUrl: z.url().optional(),
        termsOfServiceUrl: z.url().nullable().optional(),
        privacyPolicyUrl: z.url().nullable().optional(),
        tags: z.array(z.string().min(1).max(20)).max(5).optional(),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ applicationId, icon, ...change }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const iconData = ToolUploads.imageData(ctx, "icon", icon);
        if (iconData.isErr()) return iconData;
        const updated = await discord.updateApplication(applicationId, { ...change, icon: iconData.value });
        if (updated.isOk()) ToolUploads.store(ctx).release(ToolRunner.accountOf(ctx), ToolUploads.uploadIds([icon]));
        return updated;
      }),
  );
  server.registerTool(
    "discord_update_application_bot",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Update application bot",
      description:
        "Change an application's bot user: username, avatar and profile banner. Only given fields change. Upload image files first with discord_create_attachment_upload and pass { uploadId }; null removes an image.",
      inputSchema: z.object({
        applicationId: snowflake,
        username: z.string().min(2).max(32).optional(),
        avatar: ToolUploads.image.optional(),
        banner: ToolUploads.image.optional().describe("Profile banner, ideally 680x240 or larger at that ratio"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ applicationId, username, avatar, banner }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const avatarData = ToolUploads.imageData(ctx, "avatar", avatar);
        if (avatarData.isErr()) return avatarData;
        const bannerData = ToolUploads.imageData(ctx, "banner", banner);
        if (bannerData.isErr()) return bannerData;
        const updated = await discord.updateApplicationBot(
          applicationId,
          { username, avatar: avatarData.value, banner: bannerData.value },
        );
        if (updated.isOk()) ToolUploads.store(ctx).release(ToolRunner.accountOf(ctx), ToolUploads.uploadIds([avatar, banner]));
        return updated;
      }),
  );
  server.registerTool(
    "discord_reset_application_secret",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Reset client secret",
      description:
        "Issue a new OAuth2 client secret for an application, revoking every earlier one (anything using the old secret stops signing people in). The secret is not returned: the result has a one-time pickup URL and curl command to save it straight to a file. Discord usually asks for two-factor verification: the call then says your Discord client is asking for the code. Ask the user to enter it on the discord-mcp dashboard, then call this tool again (Discord accepts the retry for a few minutes without asking again).",
      inputSchema: z.object({ applicationId: snowflake, confirm }),
      annotations: destructiveAnnotations,
    },
    async ({ applicationId, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const reset = await discord.resetApplicationSecret(applicationId, confirmed);
        return reset.isErr() ? reset : Result.ok(pickup(ctx, applicationId, "client secret")(reset.value));
      }),
  );
  server.registerTool(
    "discord_reset_application_bot_token",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Reset bot token",
      description:
        "Issue a new token for an application's bot, revoking every earlier one (running bot processes disconnect). The token is not returned: the result has a one-time pickup URL and curl command to save it straight to a file. Discord usually asks for two-factor verification: the call then says your Discord client is asking for the code. Ask the user to enter it on the discord-mcp dashboard, then call this tool again (Discord accepts the retry for a few minutes without asking again).",
      inputSchema: z.object({ applicationId: snowflake, confirm }),
      annotations: destructiveAnnotations,
    },
    async ({ applicationId, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const reset = await discord.resetApplicationBotToken(applicationId, confirmed);
        return reset.isErr() ? reset : Result.ok(pickup(ctx, applicationId, "bot token")(reset.value));
      }),
  );
  server.registerTool(
    "discord_authorize_application",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Authorize application",
      description:
        'Approve an OAuth2 authorization as this account, as if clicking Authorize on Discord\'s consent screen. Add a bot to a server: scopes ["bot"] (plus "applications.commands" for slash commands), guildId, and only the permissions it needs. Sign in to a website with Discord (for example to test a "Sign in with Discord" flow without a browser): copy client_id, scope, redirect_uri, state and code_challenge from the site\'s Discord authorize URL, give responseType "code", then load the returned redirectUrl with the same cookie jar that started the sign-in.',
      inputSchema: z.object({
        clientId: snowflake.describe("The application's client ID (its application ID)"),
        scopes: z.array(z.string().min(1)).min(1),
        guildId: snowflake.optional().describe("Server to add the bot or commands to"),
        permissions: permissions.optional().describe("Bot permissions; the bot gets a role with exactly these"),
        integrationType: z.enum(["guild", "user"]).default("guild"),
        responseType: z.enum(["code", "token"]).optional(),
        redirectUri: z.url().optional(),
        state: z.string().optional(),
        codeChallenge: z.string().optional().describe("PKCE S256 challenge from the site's authorize URL"),
        confirm,
      }),
      annotations: writeAnnotations,
    },
    async ({ confirm: confirmed, ...request }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.authorizeApplication(request, confirmed)),
  );
  server.registerTool(
    "discord_create_application",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Create application",
      description:
        "Create a new Discord application (and its bot) owned by the account, as the developer portal's New Application dialog does. Discord always asks for a captcha here: the call then says so, and the user solves it on the discord-mcp dashboard, after which the application is created. List applications afterwards to find it, then set it up with the other application tools.",
      inputSchema: z.object({ name: z.string().min(1).max(32), confirm }),
      annotations: writeAnnotations,
    },
    async ({ name, confirm: confirmed }) => ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.createApplication(name, confirmed)),
  );
}
