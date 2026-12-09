import { Result } from "better-result";
import { ClientBrowserRuntime } from "@/lib/client-browser/runtime";
import { ClientTransport, type ClientCaller } from "@/lib/client-browser/client-transport";
import { getDb } from "@/lib/db/client";
import { DiscordAccountLease } from "./account-lease";
import { DiscordAccountEndpoint } from "./account-endpoint";
import { DiscordLogout } from "./logout";
import { RequestGuard } from "@/lib/http/request-guard";
import { DiscordAccountStore, type DiscordAccountKey } from "./account-store";
import { DiscordAccountHealth, type AccountHealth } from "./account-health";
import { AttachmentUploads } from "./attachment-uploads";
import { SecretPickups } from "./secret-pickups";
import { DiscordRest } from "./rest";

const uploadsKey = Symbol.for("discord-mcp.attachment-uploads");
const secretsKey = Symbol.for("discord-mcp.secret-pickups");
type RuntimeGlobal = typeof globalThis & {
  [uploadsKey]?: AttachmentUploads;
  [secretsKey]?: SecretPickups;
};
/** Files agents uploaded for their next message; process memory only. */
const uploads = () => {
  const global: RuntimeGlobal = globalThis;
  global[uploadsKey] ??= AttachmentUploads.create({ now: Date.now, ...AttachmentUploads.defaults });
  return global[uploadsKey];
};
/** New client secrets and bot tokens waiting for their one-time pickup; process memory only. */
const secrets = () => {
  const global: RuntimeGlobal = globalThis;
  global[secretsKey] ??= SecretPickups.create({ now: Date.now, ...SecretPickups.defaults });
  return global[secretsKey];
};
/** Discord rejected the account's login: close its client and mark it signed out. */
const rejectedFor = (account: DiscordAccountKey) => async () => {
  ClientBrowserRuntime.stop(account.accountId);
  return DiscordAccountStore.markRejected(getDb(), account);
};
/** Requests through one of the account's Discord client pages (the app, or the developer portal). */
const clientRest = (account: DiscordAccountKey, client: ClientCaller) =>
  DiscordRest.over(ClientTransport.create(client), { rejected: rejectedFor(account) });
/**
 * The account's user for health checks: asked only of an open client (from
 * its own memory, no request); a closed one is not started just to check.
 */
const currentUser = async (account: DiscordAccountKey) => {
  const answer = await ClientBrowserRuntime.ifOpen(account.accountId, "currentUser");
  if (answer.isErr()) return Result.err(DiscordRest.error("check the Discord login", null, answer.error.message));
  return answer.value === null ? null : Result.ok(answer.value);
};
const checkHealth = (account: DiscordAccountKey) =>
  DiscordAccountHealth.check(
    {
      credentials: (id) => DiscordAccountStore.credentials(getDb(), id),
      currentUser,
      verified: (id, user) => DiscordAccountStore.markVerified(getDb(), id, user),
      now: Date.now,
    },
    account,
  );
const health = (account: DiscordAccountKey) => DiscordAccountLease.run(account.userId, () => checkHealth(account));

/** A stored account as the dashboard lists it. */
export type DashboardAccount =
  | { readonly kind: "health"; readonly id: string; readonly health: AccountHealth }
  | { readonly kind: "unreadable"; readonly id: string; readonly message: string };

/** Every stored account of the user with its current health, oldest first. */
const accounts = (userId: string): Promise<Result<DashboardAccount[], { readonly message: string }>> =>
  DiscordAccountLease.run(userId, async () => {
    const listed = await DiscordAccountStore.list(getDb(), userId);
    if (listed.isErr()) return listed;
    const result: DashboardAccount[] = [];
    for (const entry of listed.value) {
      if (entry.kind === "unreadable") {
        result.push({ kind: "unreadable", id: entry.id, message: entry.error.message });
        continue;
      }
      const checked = await checkHealth({ userId, accountId: entry.record.id });
      if (checked.isErr()) return checked;
      result.push({ kind: "health", id: entry.record.id, health: checked.value });
    }
    return Result.ok(result);
  });

const accountAction = (request: Request, action: "logout" | "presence") =>
  DiscordAccountEndpoint.handle(
    {
      guard: RequestGuard.requireSignedIn,
      logout: (account) =>
        DiscordAccountLease.run(account.userId, () =>
          DiscordLogout.run(
            {
              db: getDb(),
              credentials: (id) => DiscordAccountStore.credentials(getDb(), id),
              // The logout request is the account's Discord client's own.
              rest: (id, credentials) => clientRest(id, ClientBrowserRuntime.forAccount(id.accountId, credentials.token, credentials.record.user.id)),
              stop: (id) => ClientBrowserRuntime.stop(id.accountId),
              now: Date.now,
            },
            account,
          ),
        ),
      presence: (account, enabled) =>
        DiscordAccountLease.run(account.userId, async () => {
          const saved = await DiscordAccountStore.setPresenceOnWrite(getDb(), account, enabled);
          // Turning "show me online" off ends the client's online window at once.
          if (saved.isOk()) ClientBrowserRuntime.presence().stop(account.accountId);
          return saved;
        }),
    },
    request,
    action,
  );
export const DiscordRuntime = { uploads, secrets, clientRest, health, accounts, accountAction } as const;
