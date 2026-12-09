import { Result } from "better-result";
import { ClientPresence } from "./client-presence";
import { z } from "zod";
import { ClientSession, type ClientInput } from "./client-session";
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
  enabled()
    ? {
        call: (tool: string, args?: unknown) => session().call({ key: accountId, token, userId }, tool, args),
        /** The same browser's developer portal page, for application tools. */
        portal: { call: (tool: string, args?: unknown) => session().call({ key: accountId, token, userId }, tool, args, "portal") },
      }
    : undefined;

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

const promptsSchema = z.object({ open: z.array(z.string()) });
/** The captcha or two-factor prompts an open client is showing, or null when it is closed (never started for this). */
const prompts = async (accountId: string): Promise<Result<readonly string[] | null, { readonly message: string }>> => {
  const answer = await ifOpen(accountId, "prompts");
  if (answer.isErr() || answer.value === null) return answer.isErr() ? answer : Result.ok(null);
  const parsed = promptsSchema.safeParse(answer.value);
  if (!parsed.success) return Result.err({ message: "The Discord client reported its prompts in an unexpected shape. Update the discord-mcp bridge." });
  // The developer portal's page, if open, can show its own prompts.
  const global: ClientGlobal = globalThis;
  const portal = global[key] === undefined ? Result.ok(null) : await global[key].portalIfOpen(accountId, "prompts");
  const portalPrompts = portal.isOk() ? promptsSchema.safeParse(portal.value) : null;
  return Result.ok([...parsed.data.open, ...(portalPrompts?.success ? portalPrompts.data.open : [])]);
};
/** A JPEG of an open client's page, or null when it is closed. */
const screenshot = (accountId: string) => {
  const global: ClientGlobal = globalThis;
  return global[key] === undefined ? Promise.resolve(Result.ok(null)) : global[key].screenshot(accountId);
};
/** One click, text or key to an open client's page; false when it is closed. */
const input = (accountId: string, event: ClientInput) => {
  const global: ClientGlobal = globalThis;
  return global[key] === undefined ? Promise.resolve(Result.ok(false)) : global[key].input(accountId, event);
};

export const ClientBrowserRuntime = { enabled, forAccount, presence, ifOpen, prompts, screenshot, input, stop, handoffDir } as const;
