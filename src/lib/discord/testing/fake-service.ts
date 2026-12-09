import { Result } from "better-result";
import { z } from "zod";
import { DiscordService, type DiscordClient } from "../service";
import { DiscordRest, type RestOptions, type RestOutcome, type Verification } from "../rest";
import { ClientPresence } from "@/lib/client-browser/client-presence";

const user = { id: "123", username: "test", globalName: null, discriminator: "0", avatar: null };
export const message = {
  id: "456",
  channel_id: "789",
  content: "test",
  author: { id: "123", username: "test" },
  timestamp: "2026-11-14T12:00:00.000Z",
};
/** A queued answer meaning the Discord client opened a captcha or two-factor prompt for the request. */
export class ClientPrompt {
  constructor(readonly verification: Verification) {}
}
/** What the fake Discord client answers from its memory, by bridge tool; a function receives the call's arguments. */
export type ClientAnswers = Partial<Record<string, unknown | ((args: unknown) => unknown)>>;
const defaultAnswers: ClientAnswers = {
  listGuilds: [],
  privateChannels: [],
  guildChannels: [],
  channel: (args: unknown) => ({ id: z.object({ channelId: z.string() }).parse(args).channelId, type: 0 }),
  guild: null,
  user: null,
  dmWith: null,
  session: { sessionId: "test-session" },
};

/** A queued answer meaning the request never reached Discord. */
export class Unreachable {}
/** How a queued answer reaches the service: a Response as its status and JSON, null as 204, a ClientPrompt as a prompt, anything else as 200 JSON. */
const outcomeOf = async (answer: unknown): Promise<RestOutcome> => {
  if (answer instanceof Unreachable) return { kind: "unreachable" };
  if (answer instanceof ClientPrompt) return { kind: "verification", verification: answer.verification };
  if (answer === null) return { kind: "response", status: 204, body: null };
  if (answer instanceof Response) {
    const text = await answer.text();
    const body = Result.try(() => (text === "" ? null : JSON.parse(text)));
    if (body.isOk()) return { kind: "response", status: answer.status, body: body.value };
    return answer.ok ? { kind: "unreadable", status: answer.status } : { kind: "response", status: answer.status, body: null };
  }
  return { kind: "response", status: 200, body: answer ?? {} };
};

/**
 * A DiscordService over a fake transport and a fake Discord client.
 * Requests and the client's native sends (recorded as `client:send`) take
 * their answers, in order, from `responses`.
 */
export const serviceHarness = (responses: unknown[] = [], online = false, answers: ClientAnswers = {}) => {
  const calls: { path: string; method: string; body: unknown }[] = [];
  /** Arguments the fake client received, by tool, in order. */
  const clientCalls: { tool: string; args: unknown }[] = [];
  /** The client's presence changes, in order: "online" for a write with "show me online", "invisible" when that ends. */
  const statuses: ("online" | "invisible")[] = [];
  const rest = DiscordRest.over(
    async (path, options) => {
      calls.push({ path: `${path}${options.query?.size ? `?${options.query}` : ""}`, method: options.method ?? "GET", body: options.body ?? null });
      return outcomeOf(responses.shift());
    },
    { rejected: async () => Result.ok(null) },
  );
  const merged: ClientAnswers = { ...defaultAnswers, ...answers };
  const presenceArgs = z.object({ online: z.boolean() });
  const client: DiscordClient = {
    call: async (tool, args) => {
      clientCalls.push({ tool, args });
      if (tool === "presence") {
        const { online } = presenceArgs.parse(args);
        statuses.push(online ? "online" : "invisible");
        return Result.ok({ online });
      }
      if (tool === "send") {
        calls.push({ path: "client:send", method: "POST", body: args });
        return Result.ok(await outcomeOf(responses.shift()));
      }
      if (!(tool in merged)) return Result.err({ message: `The fake client has no answer for "${tool}".` });
      const answer = merged[tool];
      return Result.ok(typeof answer === "function" ? answer(args) : answer);
    },
  };
  const sessions = ClientPresence.create({
    onlineMs: 180_000,
    callIfOpen: (_, tool, args) => client.call(tool, args),
    setTimer: () => ({ cancel: () => undefined }),
  }).provider(client);
  const service = DiscordService.create({
    rest,
    // The portal's page and the app's page share one fake transport here.
    portalRest: rest,
    sessions,
    credentials: {
      token: "test-token-not-real",
      record: { id: "test-account", userId: "123", user, status: "active", presenceOnWrite: online, lastVerifiedAt: null },
    },
    rejected: async () => Result.ok(null),
    client,
  });
  return { service, rest, sessions, calls, clientCalls, statuses };
};

/** A REST client whose answers come from `respond`, by request; answers are read as in `serviceHarness`. */
export const fakeRest = (
  respond: (path: string, options: RestOptions) => unknown,
  rejected: () => Promise<Result<unknown, { readonly message: string }>> = async () => Result.ok(null),
) => DiscordRest.over(async (path, options) => outcomeOf(await respond(path, options)), { rejected });
