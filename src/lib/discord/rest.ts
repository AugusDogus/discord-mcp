import { Result, TaggedError } from "better-result";
import { z } from "zod";
import { DiscordAttachment } from "./attachment";
import { DiscordWebClient } from "./web-client";

/** Discord asked for two-factor verification before this action; nothing was changed. */
export type MfaChallenge = { readonly ticket: string; readonly methods: readonly string[] };

/** A captcha or two-factor prompt Discord's own client opened for a request; the user answers it there. */
export type Verification = "captcha" | "mfa";

export class DiscordApiError extends TaggedError("DiscordApiError")<{
  operation: string;
  status: number | null;
  message: string;
  mfa?: MfaChallenge;
  verification?: Verification;
}> {}

export type DiscordFetch = (url: string, init: RequestInit) => Promise<Response>;
export type DiscordRestDeps = {
  readonly fetch: DiscordFetch;
  readonly rejected: () => Promise<Result<unknown, { readonly message: string }>>;
};
export type RestOptions = {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly body?: unknown;
  readonly query?: URLSearchParams;
  /** Sent as multipart `files[n]` parts beside `payload_json`; the body must name them in `attachments`. */
  readonly files?: readonly DiscordAttachment[];
  /** Extra request headers, such as the two-factor `x-discord-mfa-authorization` token. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Analytics context Discord's client sends (as X-Context-Properties) with some actions; only the client transport sends it. */
  readonly context?: Readonly<Record<string, unknown>>;
};

/**
 * How a request ended, as a transport reports it: a response (its JSON body,
 * null when empty), a 2xx response whose body was unreadable, no response, or
 * (from Discord's own client) a captcha or two-factor prompt it opened, or the
 * client failing to run it.
 */
export type RestOutcome =
  | { readonly kind: "response"; readonly status: number; readonly body: unknown }
  | { readonly kind: "unreadable"; readonly status: number }
  | { readonly kind: "unreachable" }
  | { readonly kind: "verification"; readonly verification: Verification }
  /** Discord's client could not run the request; its message says why. */
  | { readonly kind: "client"; readonly message: string };
const outcomeSchema: z.ZodType<RestOutcome> = z.union([
  z.object({ kind: z.literal("response"), status: z.number().int(), body: z.unknown() }),
  z.object({ kind: z.literal("unreadable"), status: z.number().int() }),
  z.object({ kind: z.literal("unreachable") }),
  z.object({ kind: z.literal("verification"), verification: z.enum(["captcha", "mfa"]) }),
  z.object({ kind: z.literal("client"), message: z.string() }),
]);
/** Sends one request. `path` is validated and relative to Discord's API base. */
export type RestTransport = (path: string, options: RestOptions) => Promise<RestOutcome>;

/** Discord's two-factor challenge body (HTTP 401, code 60003). Only these fields are read. */
const mfaChallenge = z.object({
  code: z.literal(60003),
  mfa: z.object({ ticket: z.string().min(1), methods: z.array(z.object({ type: z.string() })) }),
});
const readMfaChallenge = (body: unknown): MfaChallenge | null => {
  const parsed = mfaChallenge.safeParse(body);
  return parsed.success
    ? { ticket: parsed.data.mfa.ticket, methods: parsed.data.mfa.methods.map((method) => method.type) }
    : null;
};
const mfaMessage = (operation: string, { ticket, methods }: MfaChallenge) =>
  `Discord requires two-factor verification to ${operation}. Nothing was changed. Retry the same call within a few minutes with mfa: { ticket: "${ticket}", type, code }, where type is one of: ${methods.join(", ")}. For "sms", first call discord_send_mfa_sms with this ticket to text a code to the account's phone; "totp" takes the authenticator app's current code. Codes expire quickly, so use a fresh one.`;

/** JSON, or multipart when files are attached (fetch then sets the boundary header itself). */
const encode = (options: RestOptions): { body?: BodyInit; json: boolean } => {
  if (!options.files?.length)
    return options.body === undefined ? { json: true } : { body: JSON.stringify(options.body), json: true };
  const form = new FormData();
  form.append("payload_json", new Blob([JSON.stringify(options.body ?? {})], { type: "application/json" }));
  options.files.forEach((file, index) => form.append(`files[${index}]`, new Blob([file.bytes]), file.filename));
  return { body: form, json: false };
};

const error = (operation: string, status: number | null, message: string) =>
  new DiscordApiError({ operation, status, message });

const verificationMessage = (operation: string, verification: Verification) =>
  `Discord asked for ${verification === "captcha" ? "a captcha" : "two-factor verification"} before it would ${operation}, and your Discord client is showing it now. Open the discord-mcp dashboard and complete it there; the client then finishes the action by itself. Check the result in Discord before retrying, or it may happen twice.`;

/** The REST transport for a stored token: Bun's fetch with web-client headers. */
const fetchTransport =
  (token: string, deps: Pick<DiscordRestDeps, "fetch">): RestTransport =>
  async (path, options) => {
    const { body, json: isJson } = encode(options);
    const response = await Result.tryPromise(() =>
      deps.fetch(`${DiscordWebClient.apiBase}${path}${options.query?.size ? `?${options.query}` : ""}`, {
        method: options.method ?? "GET",
        headers: {
          ...DiscordWebClient.authorizedHeaders(token),
          ...(isJson ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
        ...(body === undefined ? {} : { body }),
        // Uploads of tens of MiB need longer than a JSON request.
        signal: AbortSignal.timeout(options.files?.length ? 180_000 : 20_000),
        redirect: "error",
      }),
    );
    if (response.isErr()) return { kind: "unreachable" };
    const { status, ok } = response.value;
    if (status === 204) return { kind: "response", status, body: null };
    const json = await Result.tryPromise(async (): Promise<unknown> => response.value.json());
    if (json.isOk()) return { kind: "response", status, body: json.value };
    return ok ? { kind: "unreadable", status } : { kind: "response", status, body: null };
  };

/** Reads each request's outcome the same way whichever transport carried it. */
const over = (transport: RestTransport, deps: Pick<DiscordRestDeps, "rejected">) => {
  let rejected = false;
  /** Reads a request's or client action's outcome; `send` runs only while the login is not rejected. */
  const run = async <T>(
    operation: string,
    schema: z.ZodType<T>,
    send: () => Promise<RestOutcome>,
  ): Promise<Result<T, DiscordApiError>> => {
    if (rejected)
      return Result.err(error(operation, 401, "Discord rejected this login. Log in again from the dashboard."));
    const outcome = await send();
    switch (outcome.kind) {
      case "unreachable":
        return Result.err(
          error(
            operation,
            null,
            `Could not ${operation}: Discord did not respond. A write may have reached Discord; check the target before retrying.`,
          ),
        );
      case "verification":
        return Result.err(
          new DiscordApiError({ operation, status: null, message: verificationMessage(operation, outcome.verification), verification: outcome.verification }),
        );
      case "client":
        return Result.err(error(operation, null, `Could not ${operation}: ${outcome.message}`));
      case "unreadable":
        return Result.err(
          error(
            operation,
            outcome.status,
            `Discord accepted the request to ${operation}, but its response was unreadable. Check Discord before retrying a write.`,
          ),
        );
      case "response":
        break;
    }
    const { status, body } = outcome;
    if (status === 401) {
      // A two-factor challenge is also a 401, but the login is still valid.
      const mfa = readMfaChallenge(body);
      if (mfa !== null) return Result.err(new DiscordApiError({ operation, status, message: mfaMessage(operation, mfa), mfa }));
      rejected = true;
      const marked = await deps.rejected();
      return Result.err(
        error(
          operation,
          status,
          marked.isErr()
            ? `Discord rejected the login, and its status could not be saved. ${marked.error.message}`
            : "Discord rejected the login. Log in again from the discord-mcp dashboard; no further requests will be sent with this login.",
        ),
      );
    }
    if (status < 200 || status > 299) {
      const hint =
        status === 413
          ? `Discord refused the request as too large, so nothing was sent. ${DiscordAttachment.DISCORD_LIMITS}`
          : status === 429
            ? "Discord rate limited the request. Wait before retrying."
            : status === 403
              ? "Discord denied access. Check the account's channel permissions or complete any verification in Discord."
              : status === 404
                ? "The Discord target was not found. Check its ID and the account's access."
                : "Check the target in Discord before retrying; a write may already have reached it.";
      // Never echo Discord's body, headers or a transport exception: they can contain credentials.
      return Result.err(error(operation, status, `Could not ${operation}: Discord returned HTTP ${status}. ${hint}`));
    }
    const parsed = schema.safeParse(body);
    return parsed.success
      ? Result.ok(parsed.data)
      : Result.err(
          error(
            operation,
            status,
            `Discord accepted the request to ${operation}, but returned an unexpected response. Check Discord before retrying a write.`,
          ),
        );
  };
  const request = <T>(operation: string, path: string, schema: z.ZodType<T>, options: RestOptions = {}): Promise<Result<T, DiscordApiError>> =>
    !path.startsWith("/") || path.includes("?") || path.includes("#")
      ? Promise.resolve(Result.err(error(operation, null, "The Discord request path is invalid. Nothing was sent.")))
      : run(operation, schema, () => transport(path, options));
  return { request, run } as const;
};

const create = (token: string, deps: DiscordRestDeps) => over(fetchTransport(token, deps), deps);

export type DiscordRest = ReturnType<typeof create>;
export const DiscordRest = { create, over, error, outcomeSchema } as const;
