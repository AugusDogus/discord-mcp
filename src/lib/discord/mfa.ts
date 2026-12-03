import { Result } from "better-result";
import { z } from "zod";
import { DiscordRest, type DiscordApiError } from "./rest";

/**
 * Discord's two-factor step for sensitive actions (resetting secrets, some
 * guild changes). The first call fails with a ticket (see rest.ts); the
 * agent retries with that ticket and a code, which is exchanged at
 * `/mfa/finish` for a short-lived token sent on the retried request.
 */
export type MfaInput = {
  readonly ticket: string;
  readonly type: "totp" | "sms" | "backup" | "password";
  readonly code: string;
};

const input = z
  .strictObject({
    ticket: z.string().min(1).describe("Ticket from the error that asked for two-factor verification"),
    type: z.enum(["totp", "sms", "backup", "password"]).describe("A method the error listed"),
    code: z.string().min(1).describe("The authenticator, texted or backup code (or the password for type password)"),
  })
  .describe("Only after a call failed asking for two-factor verification: its ticket and a fresh code");

type Headers = Readonly<Record<string, string>>;

/** Runs `action` with no extra headers, or with the token from verifying `mfa`. */
const elevated = async <T>(
  rest: DiscordRest,
  mfa: MfaInput | undefined,
  action: (headers: Headers) => Promise<Result<T, DiscordApiError>>,
): Promise<Result<T, DiscordApiError>> => {
  if (mfa === undefined) return action({});
  const verified = await rest.request("verify the two-factor code", "/mfa/finish", z.object({ token: z.string().min(1) }), {
    method: "POST",
    body: { ticket: mfa.ticket, mfa_type: mfa.type, data: mfa.code },
  });
  if (verified.isErr())
    return Result.err(
      verified.error.status === 400 || verified.error.status === 401
        ? DiscordRest.error(
            "verify the two-factor code",
            verified.error.status,
            "Discord did not accept the two-factor code or ticket. Nothing was changed. Codes last about 30 seconds and tickets a few minutes: call the tool again without mfa for a new ticket, then retry with a fresh code.",
          )
        : verified.error,
    );
  return action({ "x-discord-mfa-authorization": verified.value.token });
};

/** Texts a code for `ticket` to the account's phone; returns the redacted number. */
const sendSms = (rest: DiscordRest, ticket: string) =>
  rest.request("text a two-factor code", "/auth/mfa/sms/send", z.object({ phone: z.string() }), {
    method: "POST",
    body: { ticket },
  });

export const DiscordMfa = { input, elevated, sendSms } as const;
