import { ClientSession } from "./client-session";
import { ClientLauncher } from "./launcher";

/**
 * The process-wide client browser manager. Opt in with
 * DISCORD_MCP_CLIENT=vencord; otherwise tools keep using REST and no client
 * browser starts. Proof of concept: only discord_list_guilds uses it so far.
 */
const key = Symbol.for("discord-mcp.client-session");
type ClientGlobal = typeof globalThis & { [key]?: ClientSession };

const enabled = (env: Readonly<Record<string, string | undefined>> = process.env) => env.DISCORD_MCP_CLIENT?.trim() === "vencord";

const session = (): ClientSession => {
  const global: ClientGlobal = globalThis;
  global[key] ??= ClientSession.create({
    launch: ClientLauncher.fromEnv(),
    // Matches the gateway sessions' two idle minutes: the Discord session ends soon after the last call.
    idleMs: 120_000,
    readyTimeoutMs: 60_000,
    pollMs: 500,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  return global[key];
};

/** A per-account client for DiscordService, or undefined when the client browser is off. */
const forAccount = (accountId: string, token: string, userId: string) =>
  enabled() ? { call: (tool: string) => session().call({ key: accountId, token, userId }, tool) } : undefined;

/** Closes the account's client browser, for logout and rejected logins. */
const stop = (accountId: string) => {
  const global: ClientGlobal = globalThis;
  void global[key]?.close(accountId);
};

export const ClientBrowserRuntime = { enabled, forAccount, stop } as const;
