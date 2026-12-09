import { Result } from "better-result";
import { z } from "zod";
import { DiscordService, type DiscordClient } from "../service";
import { DiscordRest } from "../rest";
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
/** A recorded multipart request: its `payload_json` and each file part. */
export type MultipartCall = {
  /** The request's explicit content-type header; fetch sets the multipart boundary when absent. */
  readonly contentType: string | null;
  readonly payload: unknown;
  readonly files: { readonly field: string; readonly filename: string; readonly bytes: Uint8Array }[];
};
const multipart = async (form: FormData, headers: Headers): Promise<MultipartCall> => {
  const payload = form.get("payload_json");
  const files: MultipartCall["files"] = [];
  for (const field of form.keys()) {
    const value = form.get(field);
    if (field !== "payload_json" && value instanceof File)
      files.push({ field, filename: value.name, bytes: new Uint8Array(await value.arrayBuffer()) });
  }
  return { contentType: headers.get("content-type"), payload: payload instanceof Blob ? JSON.parse(await payload.text()) : null, files };
};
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

/**
 * A DiscordService over a fake REST transport and a fake Discord client.
 * REST requests and the client's native sends (recorded as `client:<tool>`
 * calls) take their answers, in order, from `responses`.
 */
export const serviceHarness = (responses: unknown[] = [], online = false, answers: ClientAnswers = {}) => {
  const calls: { path: string; method: string; body: unknown }[] = [];
  /** Arguments the fake client received, by tool, in order. */
  const clientCalls: { tool: string; args: unknown }[] = [];
  /** Request headers, in the same order as `calls`. */
  const headers: Headers[] = [];
  const multiparts: MultipartCall[] = [];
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
  const rest = DiscordRest.create("test-token-not-real", {
    rejected: async () => Result.ok(null),
    fetch: async (url, init) => {
      calls.push({
        path: url.replace("https://discord.com/api/v9", ""),
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      headers.push(new Headers(init.headers));
      if (init.body instanceof FormData) multiparts.push(await multipart(init.body, new Headers(init.headers)));
      const response = responses.shift();
      return response instanceof Response
        ? response
        : response === null
          ? new Response(null, { status: 204 })
          : Response.json(response ?? {});
    },
  });
  const merged: ClientAnswers = { ...defaultAnswers, ...answers };
  const client: DiscordClient = {
    call: async (tool, args) => {
      clientCalls.push({ tool, args });
      if (tool === "send") {
        calls.push({ path: "client:send", method: "POST", body: args });
        const response = responses.shift();
        return Result.ok(
          response instanceof Response
            ? { kind: "response", status: response.status, body: response.status === 204 ? null : await response.json().catch(() => null) }
            : { kind: "response", status: 200, body: response ?? {} },
        );
      }
      if (!(tool in merged)) return Result.err({ message: `The fake client has no answer for "${tool}".` });
      const answer = merged[tool];
      return Result.ok(typeof answer === "function" ? answer(args) : answer);
    },
  };
  const service = DiscordService.create({
    rest,
    // The portal's page and the app's page share one fake REST transport here.
    portalRest: rest,
    sessions,
    credentials: {
      token: "test-token-not-real",
      record: { id: "test-account", userId: "123", user, status: "active", presenceOnWrite: online, lastVerifiedAt: null },
    },
    rejected: async () => Result.ok(null),
    client,
  });
  return { service, rest, sessions, calls, clientCalls, headers, multiparts, statuses };
};
