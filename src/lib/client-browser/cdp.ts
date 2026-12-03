import type { Readable, Writable } from "node:stream";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

/**
 * A Chrome DevTools Protocol client over `--remote-debugging-pipe`: Chromium
 * reads commands on fd 3 and writes replies and events on fd 4, each message
 * JSON terminated by NUL. Only the parent process holds these pipes, so no
 * port is exposed. Events are dropped unless a listener for that method is
 * registered with `on`; callers otherwise poll instead of enabling domains.
 */
export class CdpError extends TaggedError("CdpError")<{ method: string; message: string }> {}

const replySchema = z.union([
  z.object({ id: z.number().int(), result: z.unknown() }),
  z.object({ id: z.number().int(), error: z.object({ message: z.string() }) }),
]);
const eventSchema = z.object({ method: z.string(), params: z.record(z.string(), z.unknown()).default({}), sessionId: z.string().optional() });
export type CdpListener = (params: Record<string, unknown>, sessionId: string | undefined) => void;
type Pending = { readonly method: string; readonly settle: (value: Result<unknown, CdpError>) => void; readonly timer: ReturnType<typeof setTimeout> };

const create = (toBrowser: Writable, fromBrowser: Readable, timeoutMs = 30_000) => {
  const pending = new Map<number, Pending>();
  const listeners = new Map<string, Set<CdpListener>>();
  let nextId = 1;
  let closed = false;
  let buffered = "";
  const close = () => {
    closed = true;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.settle(Result.err(new CdpError({ method: entry.method, message: `The browser closed before answering ${entry.method}.` })));
    }
  };
  fromBrowser.on("data", (chunk: Buffer | string) => {
    buffered += chunk.toString();
    let end;
    while ((end = buffered.indexOf("\0")) !== -1) {
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      const message = Result.try((): unknown => JSON.parse(frame));
      if (message.isErr()) continue;
      const event = eventSchema.safeParse(message.value);
      if (event.success) {
        for (const listener of listeners.get(event.data.method) ?? []) listener(event.data.params, event.data.sessionId);
        continue;
      }
      const parsed = replySchema.safeParse(message.value);
      if (!parsed.success) continue;
      const reply = parsed.data;
      const entry = pending.get(reply.id);
      if (entry === undefined) continue;
      clearTimeout(entry.timer);
      pending.delete(reply.id);
      entry.settle(
        "error" in reply
          ? Result.err(new CdpError({ method: entry.method, message: `The browser refused ${entry.method}: ${reply.error.message}` }))
          : Result.ok(reply.result),
      );
    }
  });
  fromBrowser.once("end", close);
  fromBrowser.once("close", close);
  fromBrowser.once("error", close);

  const send = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<Result<unknown, CdpError>> => {
    if (closed) return Promise.resolve(Result.err(new CdpError({ method, message: `The browser connection is closed; ${method} was not sent.` })));
    const id = nextId++;
    return new Promise((settle) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        settle(Result.err(new CdpError({ method, message: `The browser did not answer ${method} within ${timeoutMs} ms.` })));
      }, timeoutMs);
      pending.set(id, { method, settle, timer });
      toBrowser.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    });
  };
  /** Calls `listener` for each `method` event until the returned function is called. */
  const on = (method: string, listener: CdpListener) => {
    const registered = listeners.get(method) ?? new Set<CdpListener>();
    registered.add(listener);
    listeners.set(method, registered);
    return () => void registered.delete(listener);
  };
  return { send, on, closed: () => closed } as const;
};

export type Cdp = ReturnType<typeof create>;
export const Cdp = { create } as const;
