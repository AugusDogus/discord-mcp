import { Result } from "better-result";
import { z } from "zod";
import { DiscordService, type DiscordClient } from "../service";
import { DiscordRest, type RestOutcome, type Verification } from "../rest";
import { DiscordPresence } from "../presence";
import type { GatewayStatus } from "../gateway";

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

/** How a queued answer reaches the service: a Response as its status and JSON, null as 204, a ClientPrompt as a prompt, anything else as 200 JSON. */
const outcomeOf = async (answer: unknown): Promise<RestOutcome> => {
  if (answer instanceof ClientPrompt) return { kind: "verification", verification: answer.verification };
  if (answer === null) return { kind: "response", status: 204, body: null };
  if (answer instanceof Response) return { kind: "response", status: answer.status, body: await answer.json().catch(() => null) };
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
  const statuses: GatewayStatus[] = [];
  const sessions = DiscordPresence.create({
    now: () => 0,
    idleMs: 120_000,
    onlineMs: 180_000,
    connect: async (_, status) => {
      statuses.push(status);
      return Result.ok({ sessionId: "test-session", alive: () => true, setStatus: () => {}, close: () => {} });
    },
  });
  const rest = DiscordRest.over(
    async (path, options) => {
      calls.push({ path: `${path}${options.query?.size ? `?${options.query}` : ""}`, method: options.method ?? "GET", body: options.body ?? null });
      return outcomeOf(responses.shift());
    },
    { rejected: async () => Result.ok(null) },
  );
  const merged: ClientAnswers = { ...defaultAnswers, ...answers };
  const client: DiscordClient = {
    call: async (tool, args) => {
      clientCalls.push({ tool, args });
      if (tool === "send") {
        calls.push({ path: "client:send", method: "POST", body: args });
        return Result.ok(await outcomeOf(responses.shift()));
      }
      if (!(tool in merged)) return Result.err({ message: `The fake client has no answer for "${tool}".` });
      const answer = merged[tool];
      return Result.ok(typeof answer === "function" ? answer(args) : answer);
    },
  };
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
