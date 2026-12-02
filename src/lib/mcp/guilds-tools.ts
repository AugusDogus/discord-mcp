import type { McpServer } from "@modelcontextprotocol/server";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";
import { ToolRunner } from "./tool-runner";
import * as z from "zod/v4";
import { DiscordMfa } from "@/lib/discord/mfa";
import { DiscordPermissions } from "@/lib/discord/permissions";
import { snowflake, confirm, readAnnotations, writeAnnotations, destructiveAnnotations } from "./tool-schema";

export function registerGuildsTools(server: McpServer, ctx: DiscordMcpContext): void {
  server.registerTool(
    "discord_list_guilds",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "List Discord guilds",
      description:
        "List every guild available to the logged-in account, with the account's permission bitfield, effective owner, administrator and manageGuild flags, discoverable, canChangeWebPresence (Discoverable and Manage Server: when the Discord client shows Web Presence settings), and the guild-level Web Presence state from its features.",
      inputSchema: z.object({
        onlyAdministrable: z
          .boolean()
          .describe("Only guilds the account owns or holds Administrator in")
          .optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ onlyAdministrable }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) =>
        discord.listGuilds(onlyAdministrable === undefined ? {} : { onlyAdministrable }),
      ),
  );
  server.registerTool(
    "discord_list_guild_channels",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "List guild channels",
      description: "List channels in a Discord guild.",
      inputSchema: z.object({ guildId: snowflake }),
      annotations: readAnnotations,
    },
    async ({ guildId }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.listGuildChannels(guildId)),
  );
  server.registerTool(
    "discord_join_guild",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Join guild",
      description: "Join a Discord guild using an invite URL or code.",
      inputSchema: z.object({
        invite: z.string().min(1),
        confirm,
      }),
      annotations: writeAnnotations,
    },
    async ({ invite, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.joinGuild(invite, confirmed)),
  );
  server.registerTool(
    "discord_leave_guild",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Leave guild",
      description: "Permanently leave a Discord guild. Guilds owned by the account cannot be left.",
      inputSchema: z.object({
        guildId: snowflake,
        confirm,
      }),
      annotations: destructiveAnnotations,
    },
    async ({ guildId, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.leaveGuild(guildId, confirmed)),
  );
  server.registerTool(
    "discord_get_guild_layout",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Get guild layout",
      description: "Read the account's ordered guild folders. Anonymous one-guild entries are ungrouped guilds.",
      annotations: readAnnotations,
    },
    async () => ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.getGuildLayout()),
  );
  server.registerTool(
    "discord_replace_guild_layout",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Replace guild layout",
      description:
        "Replace the complete ordered guild and folder layout. Every current guild ID must appear exactly once. Omit id, name, and color for an ungrouped guild.",
      inputSchema: z.object({
        folders: z
          .array(
            z.object({
              id: snowflake.describe("Existing folder ID. Omit to create a folder.").optional(),
              name: z.string().max(100).optional(),
              color: z.number().int().min(0).max(0xffffff).optional(),
              guildIds: z.array(snowflake).min(1),
            }),
          )
          .min(1),
        confirm,
      }),
      annotations: destructiveAnnotations,
    },
    async ({ folders, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.replaceGuildLayout(folders, confirmed)),
  );
  server.registerTool(
    "discord_list_guild_roles",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "List guild roles",
      description:
        "List a server's roles from highest to lowest, each with its permissions by name. A bot's own role (created when it was added) has botId set.",
      inputSchema: z.object({ guildId: snowflake }),
      annotations: readAnnotations,
    },
    async ({ guildId }) => ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.listGuildRoles(guildId)),
  );
  server.registerTool(
    "discord_update_guild_role",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Update guild role",
      description:
        'Edit a server role, including a bot\'s own role, as Server Settings > Roles does. Permissions change by name: grant adds, revoke removes, all others stay as they are (e.g. revoke: ["ADMINISTRATOR"]). Needs Manage Roles on a role below your highest one, or server ownership. Returns the role before and after. Servers requiring two-factor for moderation may ask for verification: retry with mfa.',
      inputSchema: z.object({
        guildId: snowflake,
        roleId: snowflake,
        name: z.string().min(1).max(100).optional(),
        color: z.number().int().min(0).max(0xffffff).optional(),
        hoist: z.boolean().optional().describe("Show members with this role separately in the member list"),
        mentionable: z.boolean().optional(),
        grant: z.array(DiscordPermissions.name).optional(),
        revoke: z.array(DiscordPermissions.name).optional(),
        confirm,
        mfa: DiscordMfa.input.optional(),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ guildId, roleId, confirm: confirmed, mfa, ...change }) =>
      ToolRunner.run(
        ctx,
        ToolScope.write,
        async (discord) => await discord.updateGuildRole(guildId, roleId, change, confirmed, mfa),
      ),
  );
}
