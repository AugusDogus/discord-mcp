import { Result, TaggedError } from "better-result";
import { z } from "zod";
import { DiscordAttachment } from "./attachment";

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

export type DiscordRestDeps = {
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
/** A two-factor challenge that reached discord-mcp instead of the client's own prompt; the login is still valid. */
const mfaMessage = (operation: string) =>
  `Discord requires two-factor verification to ${operation}, and it did not show its prompt in your Discord client. Nothing was changed. Try again: the client then asks for the code, which you enter on the discord-mcp dashboard.`;

const error = (operation: string, status: number | null, message: string) =>
  new DiscordApiError({ operation, status, message });

const verificationMessage = (operation: string, verification: Verification) =>
  `Discord asked for ${verification === "captcha" ? "a captcha" : "two-factor verification"} before it would ${operation}, and your Discord client is showing it now. Open the discord-mcp dashboard and complete it there; the client then finishes the action by itself. Check the result in Discord before retrying, or it may happen twice.`;

/** Reads each request's outcome the same way whichever transport carried it. */
const over = (transport: RestTransport, deps: DiscordRestDeps) => {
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
      if (mfa !== null) return Result.err(new DiscordApiError({ operation, status, message: mfaMessage(operation), mfa }));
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

export type DiscordRest = ReturnType<typeof over>;
export const DiscordRest = { over, error, outcomeSchema } as const;
