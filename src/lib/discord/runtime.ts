import { Result } from "better-result";
import { z } from "zod";
import { ClientBrowserRuntime } from "@/lib/client-browser/runtime";
import { ClientTransport, type ClientCaller } from "@/lib/client-browser/client-transport";
import { getDb } from "@/lib/db/client";
import { DiscordAccountLease } from "./account-lease";
import { DiscordAccountEndpoint } from "./account-endpoint";
import { DiscordLogout } from "./logout";
import { RequestGuard } from "@/lib/http/request-guard";
import { DiscordAccountStore, type DiscordAccountKey, type DiscordCredentials } from "./account-store";
import { DiscordAccountHealth, type AccountHealth } from "./account-health";
import { AttachmentUploads } from "./attachment-uploads";
import { SecretPickups } from "./secret-pickups";
import { DiscordGateway } from "./gateway";
import { DiscordPresence } from "./presence";
import { DiscordRest } from "./rest";

const key = Symbol.for("discord-mcp.presence");
const uploadsKey = Symbol.for("discord-mcp.attachment-uploads");
const secretsKey = Symbol.for("discord-mcp.secret-pickups");
type RuntimeGlobal = typeof globalThis & {
  [key]?: DiscordPresence;
  [uploadsKey]?: AttachmentUploads;
  [secretsKey]?: SecretPickups;
};
const sessions = () => {
  const global: RuntimeGlobal = globalThis;
  if (!global[key]) {
    const manager = DiscordPresence.create({
      connect: DiscordGateway.connect,
      now: Date.now,
      idleMs: 120_000,
      onlineMs: 180_000,
    });
    const timer = setInterval(manager.sweep, 1_000);
    timer.unref();
    global[key] = manager;
  }
  return global[key];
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
/** Discord rejected the account's login: end its sessions and client, and mark it signed out. */
const rejectedFor = (account: DiscordAccountKey) => async () => {
  sessions().stop(account.accountId);
  ClientBrowserRuntime.stop(account.accountId);
  return DiscordAccountStore.markRejected(getDb(), account);
};
const rest = (account: DiscordAccountKey, token: string) =>
  DiscordRest.create(token, { fetch: (url, init) => fetch(url, init), rejected: rejectedFor(account) });
/** Requests through the account's Discord client (DISCORD_MCP_CLIENT=vencord). */
const clientRest = (account: DiscordAccountKey, client: ClientCaller) =>
  DiscordRest.over(ClientTransport.create(client), { rejected: rejectedFor(account) });
/**
 * The account's user for health checks. With the Discord client, only an
 * open client is asked (from its own memory, no request); a closed one is not
 * started just to check.
 */
const currentUser = async (account: DiscordAccountKey, credentials: DiscordCredentials) => {
  if (!ClientBrowserRuntime.enabled())
    return rest(account, credentials.token).request("check the Discord login", "/users/@me", z.unknown());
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
              // With the Discord client, the logout request is the client's own.
              rest: (id, credentials) => {
                const client = ClientBrowserRuntime.forAccount(id.accountId, credentials.token, credentials.record.user.id);
                return client === undefined ? rest(id, credentials.token) : clientRest(id, client);
              },
              stop: (id) => {
                sessions().stop(id.accountId);
                ClientBrowserRuntime.stop(id.accountId);
              },
              now: Date.now,
            },
            account,
          ),
        ),
      presence: (account, enabled) =>
        DiscordAccountLease.run(account.userId, async () => {
          const saved = await DiscordAccountStore.setPresenceOnWrite(getDb(), account, enabled);
          if (saved.isOk()) {
            sessions().stop(account.accountId);
            // Turning "show me online" off ends a client's online window at once.
            if (ClientBrowserRuntime.enabled()) ClientBrowserRuntime.presence().stop(account.accountId);
          }
          return saved;
        }),
    },
    request,
    action,
  );
export const DiscordRuntime = { sessions, uploads, secrets, rest, clientRest, health, accounts, accountAction } as const;
