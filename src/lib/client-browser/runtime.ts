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

/** 90 to 240 seconds: long enough for an agent's burst of calls, and not the same every time. */
const idleMs = () => 90_000 + Math.floor(Math.random() * 150_000);

const session = (): ClientSession => {
  const global: ClientGlobal = globalThis;
  global[key] ??= ClientSession.create({
    launcher: ClientLauncher.fromEnv(),
    idleMs,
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

/** Closes the account's client browser and deletes its profile, for logout and rejected logins. */
const stop = (accountId: string) => {
  const global: ClientGlobal = globalThis;
  if (global[key] !== undefined) void global[key].forget(accountId);
  else if (enabled()) void ClientLauncher.fromEnv().forget(accountId);
};

/** Where the login browser should leave its profile for this account's client, or null when the client browser is off. */
const handoffDir = (accountId: string) => (enabled() ? ClientLauncher.handoffDir(ClientLauncher.profileRoot(process.env), accountId) : null);

export const ClientBrowserRuntime = { enabled, forAccount, stop, handoffDir } as const;
