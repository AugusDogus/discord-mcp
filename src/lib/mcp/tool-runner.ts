import type { CallToolResult } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { ClientBrowserRuntime } from "@/lib/client-browser/runtime";
import { DiscordAccountLease } from "@/lib/discord/account-lease";
import { DiscordAccountStore, type DiscordAccountKey } from "@/lib/discord/account-store";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { DiscordService } from "@/lib/discord/service";
import { getDb } from "@/lib/db/client";
import { OAuthGrants } from "@/lib/oauth/grants";
import type { McpScope } from "@/lib/oauth/scopes";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";

const failure = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });
/** MCP structured content must be an object, so lists arrive as `{ items }` and other values as `{ value }`. */
const structured = (value: unknown): Record<string, unknown> =>
  Array.isArray(value)
    ? { items: value }
    : typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value))
      : { value };
const toToolResult = <T>(result: Result<T, { readonly message: string }>): CallToolResult =>
  result.isErr()
    ? failure(result.error.message)
    : { content: [{ type: "text", text: JSON.stringify(result.value, null, 2) }], structuredContent: structured(result.value) };

const load = async (account: DiscordAccountKey) => {
  const credentials = await DiscordAccountStore.credentials(getDb(), account);
  if (credentials.isErr()) return credentials;
  if (credentials.value === null) return Result.err({ message: OAuthGrants.ACCOUNT_LOGGED_OUT_MESSAGE });
  if (credentials.value.record.status !== "active")
    return Result.err({
      message: "Discord signed this connection's account out. Log in to that account again from the discord-mcp dashboard (Add account), then retry. Nothing was sent.",
    });
  const client = ClientBrowserRuntime.forAccount(account.accountId, credentials.value.token, credentials.value.record.user.id);
  if (client === undefined)
    return Result.err({ message: "discord-mcp runs every tool in its Discord client, which is turned off. Set DISCORD_MCP_CLIENT=vencord and restart. Nothing was sent." });
  return Result.ok(
    DiscordService.create({
      credentials: credentials.value,
      // Every request and gateway session is the Discord client's own.
      rest: DiscordRuntime.clientRest(account, client),
      portalRest: DiscordRuntime.clientRest(account, client.portal),
      sessions: ClientBrowserRuntime.presence().provider(client),
      rejected: () => DiscordAccountStore.markRejected(getDb(), account),
      client,
    }),
  );
};
/** The account this request's grant acts as. */
const accountOf = (ctx: DiscordMcpContext): DiscordAccountKey => ({ userId: ctx.auth.userId, accountId: ctx.auth.discordAccountId });
const run = async (
  ctx: DiscordMcpContext,
  scope: McpScope,
  action: (service: DiscordService) => Promise<Result<unknown, { readonly message: string }>>,
): Promise<CallToolResult> => {
  const denied = ToolScope.check(ctx, scope);
  if (denied) return denied;
  return DiscordAccountLease.run(ctx.auth.userId, async () => {
    // A request can have waited behind logout after its HTTP authentication.
    if (ctx.service === undefined) {
      const grant = await OAuthGrants.load(getDb(), ctx.auth.grantId);
      if (grant.isErr()) return failure(grant.error.message);
      if (grant.value !== null && grant.value.userId === ctx.auth.userId && OAuthGrants.lostAccount(grant.value))
        return failure(OAuthGrants.ACCOUNT_LOGGED_OUT_MESSAGE);
      if (
        grant.value === null ||
        grant.value.revokedAt !== null ||
        grant.value.userId !== ctx.auth.userId ||
        grant.value.discordAccountId !== ctx.auth.discordAccountId
      )
        return failure("This agent was disconnected. Re-authorize it from the dashboard before retrying.");
    }
    const service = await (ctx.service ?? load)(accountOf(ctx));
    if (service.isErr()) return failure(service.error.message);
    return toToolResult(await action(service.value));
  });
};
export const ToolRunner = { run, toToolResult, accountOf } as const;
