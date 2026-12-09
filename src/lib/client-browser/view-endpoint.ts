import { Result } from "better-result";
import { z } from "zod";
import type { DiscordAccountKey } from "@/lib/discord/account-store";
import type { RequestRejectedError, SignedInRequest } from "@/lib/http/request-guard";
import { RequestGuard } from "@/lib/http/request-guard";
import type { ClientInput } from "./client-session";

export type ClientViewDeps = {
  /** Read-only routes: the session alone. */
  readonly session: (request: Request) => Promise<Result<SignedInRequest, RequestRejectedError>>;
  /** Input: the session and our own Origin. */
  readonly signedIn: (request: Request) => Promise<Result<SignedInRequest, RequestRejectedError>>;
  /** Whether the stored account belongs to this app user. */
  readonly owns: (key: DiscordAccountKey) => Promise<Result<boolean, { readonly message: string }>>;
  /** Prompts the account's open client is showing, or null when it is closed. */
  readonly prompts: (accountId: string) => Promise<Result<readonly string[] | null, { readonly message: string }>>;
  readonly screenshot: (accountId: string) => Promise<Result<Uint8Array | null, { readonly message: string }>>;
  readonly input: (accountId: string, event: ClientInput) => Promise<Result<boolean, { readonly message: string }>>;
};

const NO_STORE = { "cache-control": "no-store" };
const accountId = z.string().min(1).max(128);
const inputSchema: z.ZodType<ClientInput> = z.union([
  z.object({ kind: z.literal("click"), x: z.number().finite().min(0).max(4096), y: z.number().finite().min(0).max(4096) }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("key"), key: z.enum(["Enter", "Backspace", "Tab", "Escape"]) }).strict(),
]);
const postSchema = z.object({ accountId, input: inputSchema }).strict();

/** The account named in the request, if it is the signed-in user's; otherwise the error response. */
const owned = async (deps: ClientViewDeps, userId: string, id: string): Promise<Result<string, Response>> => {
  const owns = await deps.owns({ userId, accountId: id });
  if (owns.isErr()) return Result.err(RequestGuard.errorResponse(503, owns.error.message));
  return owns.value ? Result.ok(id) : Result.err(RequestGuard.errorResponse(404, "That Discord account is not logged in to discord-mcp. Reload the dashboard."));
};

/**
 * GET ?id=: the prompts the account's Discord client is showing (it is never
 * started for this). GET ?id=&frame=1: a JPEG of its page. Both only for the
 * signed-in owner, so they can answer a captcha or two-factor prompt there.
 */
const get = async (deps: ClientViewDeps, request: Request): Promise<Response> => {
  const session = await deps.session(request);
  if (session.isErr()) return RequestGuard.errorResponse(session.error.status, session.error.message);
  const params = new URL(request.url).searchParams;
  const id = accountId.safeParse(params.get("id"));
  if (!id.success) return RequestGuard.errorResponse(400, "Name the Discord account with ?id=. Nothing was read.");
  const account = await owned(deps, session.value.userId, id.data);
  if (account.isErr()) return account.error;
  if (params.get("frame") === "1") {
    const shot = await deps.screenshot(account.value);
    if (shot.isErr()) return RequestGuard.errorResponse(503, shot.error.message);
    if (shot.value === null) return RequestGuard.errorResponse(404, "The account's Discord client is closed, so there is nothing to show.");
    return new Response(new Blob([new Uint8Array(shot.value)], { type: "image/jpeg" }), { headers: { ...NO_STORE, "content-type": "image/jpeg" } });
  }
  const prompts = await deps.prompts(account.value);
  if (prompts.isErr()) return RequestGuard.errorResponse(503, prompts.error.message);
  return Response.json({ open: prompts.value !== null, prompts: prompts.value ?? [] }, { headers: NO_STORE });
};

/** POST { accountId, input }: one click, text or key to the owner's open Discord client. */
const post = async (deps: ClientViewDeps, request: Request): Promise<Response> => {
  const session = await deps.signedIn(request);
  if (session.isErr()) return RequestGuard.errorResponse(session.error.status, session.error.message);
  const body = await Result.tryPromise({ try: async (): Promise<unknown> => request.json(), catch: () => null });
  const parsed = postSchema.safeParse(body.isOk() ? body.value : null);
  if (!parsed.success) return RequestGuard.errorResponse(400, "Send an accountId and one click, text or key. Nothing was sent to the Discord client.");
  const account = await owned(deps, session.value.userId, parsed.data.accountId);
  if (account.isErr()) return account.error;
  const sent = await deps.input(account.value, parsed.data.input);
  if (sent.isErr()) return RequestGuard.errorResponse(503, sent.error.message);
  return sent.value
    ? Response.json({ sent: true }, { headers: NO_STORE })
    : RequestGuard.errorResponse(409, "The account's Discord client has closed. Nothing was sent; run the agent's action again if it did not finish.");
};

export const ClientViewEndpoint = { get, post } as const;
