import { registerAccountTools } from "./account-tools";
import { registerMessagesTools } from "./messages-tools";
import { registerInteractionsTools } from "./interactions-tools";
import { registerGuildsTools } from "./guilds-tools";
import { registerPollsTools } from "./polls-tools";
import { registerForumTools } from "./forum-tools";
import { registerApplicationsTools } from "./applications-tools";
import { registerWebPresenceTools } from "./web-presence-tools";
import { McpServer } from "@modelcontextprotocol/server";
import type { DiscordMcpContext, DiscordToolRegistrar } from "./context";

export type { DiscordMcpContext, DiscordToolRegistrar } from "./context";

const instructions = [
  "discord-mcp acts as the user's own Discord account: the one chosen when this connection was approved.",
  "Call get_status first. If the account is not logged in, ask the user to log in from the discord-mcp dashboard.",
  "Use these tools instead of a browser for Discord work: the developer portal (applications, OAuth2 redirects, icons, bot profile, client secrets and bot tokens), adding bots to servers or approving OAuth2 sign-ins, server roles and permissions, and searching a whole server.",
  "Every tool runs in the user's own Discord client. When a call says Discord asked for a captcha or two-factor code, ask the user to answer it on the discord-mcp dashboard; the client then finishes the action itself. Check the result before repeating a write, or it may happen twice.",
].join("\n");

const registrars: readonly DiscordToolRegistrar[] = [
  registerAccountTools,
  registerMessagesTools,
  registerPollsTools,
  registerForumTools,
  registerInteractionsTools,
  registerGuildsTools,
  registerApplicationsTools,
  registerWebPresenceTools,
];

/**
 * Builds a fresh MCP server bound to one authenticated grant. Called once per
 * HTTP request by the `/api/mcp` route (stateless serving).
 */
export const createDiscordMcpServer = (ctx: DiscordMcpContext): McpServer => {
  const server = new McpServer({ name: "discord-mcp", version: "0.1.0" }, { instructions });
  for (const register of registrars) register(server, ctx);
  return server;
};
