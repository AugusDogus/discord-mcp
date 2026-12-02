import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";
import { ToolRunner } from "./tool-runner";
import { snowflake, confirm, readAnnotations, writeAnnotations } from "./tool-schema";

const featureChange = (title: string) =>
  z
    .object({
      enabled: z.boolean().describe(`Turn ${title} on or off for the whole server`).optional(),
      includeChannelIds: z
        .array(snowflake)
        .max(500)
        .describe("Eligible channels to publish from")
        .optional(),
      excludeChannelIds: z
        .array(snowflake)
        .max(500)
        .describe("Eligible channels to stop publishing from")
        .optional(),
    })
    .describe(`Changes to ${title}; omitted fields stay as they are`)
    .optional();

const dryRun =
  "Without confirm: true it only reads the current value and returns result \"dry_run\" with the changes it would make; nothing is changed. With confirm: true it saves and returns result \"applied\" with the new value, or \"unchanged\" when nothing differs.";

export function registerWebPresenceTools(server: McpServer, ctx: DiscordMcpContext): void {
  server.registerTool(
    "discord_get_guild_web_presence",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Get guild Web Presence",
      description:
        "Read a Discoverable guild's Web Presence settings (Server Settings > Community > Web Presence): whether Channel Summaries and Channel Messages on the web are enabled, and each feature's included, excluded and ineligible channels with names. It first checks the account's guild list and sends no Web Presence request unless the guild is Discoverable and the account has Manage Server, as the Discord client does.",
      inputSchema: z.object({ guildId: snowflake }),
      annotations: readAnnotations,
    },
    async ({ guildId }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.getGuildWebPresence(guildId)),
  );
  server.registerTool(
    "discord_set_guild_web_presence",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Set guild Web Presence",
      description: `Change a Discoverable guild's Web Presence: turn Channel Summaries or Channel Messages on the web on or off, and include or exclude eligible channels. The same membership, Discoverable and Manage Server check runs first; Discord's help says only the owner and Administrator members can change these. Enabling either feature can make server content public on Server Web Pages and in search engines. ${dryRun}`,
      inputSchema: z.object({
        guildId: snowflake,
        channelSummaries: featureChange("Channel Summaries on the web"),
        channelMessages: featureChange("Channel Messages on the web"),
        confirm: confirm.default(false),
      }),
      annotations: writeAnnotations,
    },
    async ({ guildId, channelSummaries, channelMessages, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) =>
        discord.setGuildWebPresence(
          guildId,
          {
            ...(channelSummaries === undefined ? {} : { channelSummaries }),
            ...(channelMessages === undefined ? {} : { channelMessages }),
          },
          confirmed,
        ),
      ),
  );
  server.registerTool(
    "discord_get_user_web_presence_setting",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Get Discoverable message setting",
      description:
        'Read the account\'s "Show my message content from Discoverable channels on web pages" setting (User Settings > Data & Privacy). source "explicit" gives the saved showMessageContent; source "default" means it was never changed and Discord\'s regional default applies.',
      annotations: readAnnotations,
    },
    async () => ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.getUserWebPresenceSetting()),
  );
  server.registerTool(
    "discord_set_user_web_presence_setting",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Set Discoverable message setting",
      description: `Set the account's "Show my message content from Discoverable channels on web pages" setting, which covers every Discoverable server. It affects messages sent after the change only. ${dryRun}`,
      inputSchema: z.object({
        showMessageContent: z.boolean().describe("true shows your messages on web pages; false hides them"),
        confirm: confirm.default(false),
      }),
      annotations: writeAnnotations,
    },
    async ({ showMessageContent, confirm: confirmed }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) =>
        discord.setUserWebPresenceSetting(showMessageContent, confirmed),
      ),
  );
  server.registerTool(
    "discord_audit_web_presence",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Audit Web Presence",
      description:
        "Read-only report across every guild: which are Discoverable, whether the account can change their Web Presence, and whether Channel Messages and Channel Summaries on the web are on, plus the account's own message setting. Guilds where the Discord client would show the settings (Discoverable, Manage Server) are read from their settings with channel counts; others from the guild's features only.",
      annotations: readAnnotations,
    },
    async () => ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.auditWebPresence()),
  );
}
