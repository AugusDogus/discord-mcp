import { Result } from "better-result";
import { ClientPresence } from "./client-presence";
import { ClientSession } from "./client-session";
import { ClientLauncher } from "./launcher";

/**
 * The process-wide client browser manager. Opt in with
 * DISCORD_MCP_CLIENT=vencord; otherwise tools keep using REST and no client
 * browser starts. Proof of concept: only discord_list_guilds uses it so far.
 */
const key = Symbol.for("discord-mcp.client-session");
const presenceKey = Symbol.for("discord-mcp.client-presence");
type ClientGlobal = typeof globalThis & { [key]?: ClientSession; [presenceKey]?: ClientPresence };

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
  enabled() ? { call: (tool: string, args?: unknown) => session().call({ key: accountId, token, userId }, tool, args) } : undefined;

/** Interactions and "show me online" through each account's client; online lasts three minutes after a write. */
const presence = (): ClientPresence => {
  const global: ClientGlobal = globalThis;
  global[presenceKey] ??= ClientPresence.create({
    onlineMs: 180_000,
    callIfOpen: (accountId, tool, args) => session().callIfOpen(accountId, tool, args),
    setTimer: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    },
  });
  return global[presenceKey];
};

/** Closes the account's client browser and deletes its profile, for logout and rejected logins. */
const stop = (accountId: string) => {
  const global: ClientGlobal = globalThis;
  if (global[key] !== undefined) void global[key].forget(accountId);
  else if (enabled()) void ClientLauncher.fromEnv().forget(accountId);
};

/** Where the login browser should leave its profile for this account's client, or null when the client browser is off. */
const handoffDir = (accountId: string) => (enabled() ? ClientLauncher.handoffDir(ClientLauncher.profileRoot(process.env), accountId) : null);

/** Runs a bridge tool on the account's client only if it is already open (null otherwise); never starts one. */
const ifOpen = (accountId: string, tool: string, args?: unknown) => {
  const global: ClientGlobal = globalThis;
  return global[key] === undefined ? Promise.resolve(Result.ok(null)) : global[key].callIfOpen(accountId, tool, args);
};

export const ClientBrowserRuntime = { enabled, forAccount, presence, ifOpen, stop, handoffDir } as const;
