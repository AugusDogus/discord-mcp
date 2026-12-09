import { Result } from "better-result";
import { getDb } from "@/lib/db/client";
import { ClientBrowserRuntime } from "@/lib/client-browser/runtime";
import { DiscordAccountLease } from "@/lib/discord/account-lease";
import { DiscordAccountStore } from "@/lib/discord/account-store";
import { DiscordUser } from "@/lib/discord/user";
import { BrowserProcess } from "./browser-process";
import { LoginBrowser } from "./login-browser";

const key = Symbol.for("discord-mcp.login-browser");
type LoginGlobal = typeof globalThis & { [key]?: LoginBrowser };

const get = (): LoginBrowser => {
  const global: LoginGlobal = globalThis;
  global[key] ??= LoginBrowser.create({
    launch: BrowserProcess.fromEnv(),
    // The token names its user; the account's Discord client confirms the login once the profile is handed over.
    verify: async (token) => {
      const user = DiscordUser.fromToken(token);
      return user === null ? Result.err({ message: "Discord returned a login this server cannot read. Nothing was saved; try again." }) : Result.ok(user);
    },
    save: (userId, login, signal) => DiscordAccountLease.run(userId, async () => {
      if (signal.aborted) return Result.err({ message: "The Discord login was stopped before saving. Stored accounts were not changed." });
      return DiscordAccountStore.save(getDb(), userId, login);
    }),
    handoff: ClientBrowserRuntime.handoffDir,
    loggedIn: (account, login) =>
      void (async () => {
        const answer = await ClientBrowserRuntime.forAccount(account.accountId, login.token, login.user.id).call("currentUser");
        const user = answer.isOk() ? DiscordUser.fromApi(answer.value) : null;
        if (user !== null) await DiscordAccountStore.markVerified(getDb(), account, user);
      })(),
    now: Date.now,
    idleMs: 15 * 60_000,
    unknownMs: LoginBrowser.UNKNOWN_GRACE_MS,
  });
  return global[key];
};
export const LoginBrowserRuntime = { get } as const;
