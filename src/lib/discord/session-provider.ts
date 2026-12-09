import type { Result } from "better-result";
import type { DiscordApiError } from "./rest";

/** The account's gateway session, as an interaction names it. */
export type GatewaySession = { readonly sessionId: string };

/**
 * Gateway sessions for tools: the account's Discord client's own. An action
 * runs with the client's session; `online` shows the account online for an
 * agent's write ("show me online"), and `stop` ends that at once.
 */
export type SessionProvider = {
  readonly withSession: <T>(
    accountId: string,
    online: boolean,
    action: (session: GatewaySession) => Promise<Result<T, DiscordApiError>>,
  ) => Promise<Result<T, DiscordApiError>>;
  readonly stop: (accountId: string) => void;
};
