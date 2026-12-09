import { Result } from "better-result";
import { z } from "zod";
import type { GatewaySession } from "@/lib/discord/gateway";
import type { SessionProvider } from "@/lib/discord/presence";
import { DiscordRest, type DiscordApiError } from "@/lib/discord/rest";
import type { ClientCaller } from "./client-transport";
import type { ClientBrowserError } from "./launcher";

export type ClientPresenceDeps = {
  /** How long the client stays online after an agent's write when "show me online" is on. */
  readonly onlineMs: number;
  /** Runs a bridge tool only if the account's client is already open; never starts one. */
  readonly callIfOpen: (accountId: string, tool: string, args?: unknown) => Promise<Result<unknown, ClientBrowserError>>;
  readonly setTimer: (run: () => void, ms: number) => { readonly cancel: () => void };
};

const sessionSchema = z.object({ sessionId: z.string().min(1).nullable() });

/**
 * Gateway sessions from the account's Discord client instead of a separate
 * connection: interactions use the client's own session id, and a write with
 * "show me online" lifts the client's forced invisibility for the online
 * window, after which it goes back to invisible.
 */
const create = (deps: ClientPresenceDeps) => {
  const windows = new Map<string, { readonly cancel: () => void }>();
  const invisibleAgain = (accountId: string) => {
    windows.get(accountId)?.cancel();
    windows.delete(accountId);
    void deps.callIfOpen(accountId, "presence", { online: false });
  };
  const keepOnline = (accountId: string) => {
    windows.get(accountId)?.cancel();
    windows.set(accountId, deps.setTimer(() => invisibleAgain(accountId), deps.onlineMs));
  };
  const provider = (client: ClientCaller): SessionProvider => ({
    stop: invisibleAgain,
    withSession: async <T>(
      accountId: string,
      _token: string,
      online: boolean,
      action: (session: GatewaySession) => Promise<Result<T, DiscordApiError>>,
    ): Promise<Result<T, DiscordApiError>> => {
      if (online) {
        const shown = await client.call("presence", { online: true });
        if (shown.isErr()) return Result.err(DiscordRest.error("show the account online", null, `${shown.error.message} Nothing was sent.`));
      }
      try {
        const answer = await client.call("session");
        const parsed = answer.isOk() ? sessionSchema.safeParse(answer.value) : null;
        const sessionId = parsed?.success ? parsed.data.sessionId : null;
        if (sessionId === null)
          return Result.err(
            DiscordRest.error(
              "use the Discord client's session",
              null,
              answer.isErr() ? `${answer.error.message} Nothing was sent.` : "The Discord client is not connected to Discord right now. Nothing was sent; try again in a moment.",
            ),
          );
        return await action({ sessionId, alive: () => true, setStatus: () => undefined, close: () => undefined });
      } finally {
        if (online) keepOnline(accountId);
      }
    },
  });
  return { provider, stop: invisibleAgain } as const;
};

export type ClientPresence = ReturnType<typeof create>;
export const ClientPresence = { create } as const;
