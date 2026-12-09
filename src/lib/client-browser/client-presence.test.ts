import { expect, test } from "bun:test";
import { Result } from "better-result";
import { ClientPresence } from "./client-presence";
import { ClientBrowserError } from "./launcher";

const harness = (sessionId: string | null = "client-session-1") => {
  const calls: { tool: string; args: unknown }[] = [];
  const ifOpen: { accountId: string; tool: string; args: unknown }[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const presence = ClientPresence.create({
    onlineMs: 180_000,
    callIfOpen: async (accountId, tool, args) => {
      ifOpen.push({ accountId, tool, args });
      return Result.ok(null);
    },
    setTimer: (run) => {
      const id = ++nextTimer;
      timers.set(id, run);
      return { cancel: () => void timers.delete(id) };
    },
  });
  const client = {
    call: async (tool: string, args?: unknown) => {
      calls.push({ tool, args });
      if (tool === "session") return Result.ok({ sessionId });
      if (tool === "presence") return Result.ok({ online: true });
      return Result.err(new ClientBrowserError({ reason: "bridge", message: "unexpected" }));
    },
  };
  return { presence, client, calls, ifOpen, timers };
};

test("an interaction uses the client's own gateway session and leaves it invisible", async () => {
  const h = harness();
  const provider = h.presence.provider(h.client);
  const result = await provider.withSession("account-1", "unused-token", false, async (session) => Result.ok(session.sessionId));
  expect(result.unwrap()).toBe("client-session-1");
  expect(h.calls.map((call) => call.tool)).toEqual(["session"]);
  expect(h.timers.size).toBe(0);
});

test("a write with 'show me online' shows the client online, then returns it to invisible after the online window", async () => {
  const h = harness();
  const provider = h.presence.provider(h.client);
  await provider.withSession("account-1", "unused-token", true, async () => Result.ok("sent"));
  await provider.withSession("account-1", "unused-token", true, async () => Result.ok("sent again"));
  expect(h.calls.filter((call) => call.tool === "presence")).toEqual([
    { tool: "presence", args: { online: true } },
    { tool: "presence", args: { online: true } },
  ]);
  expect(h.timers.size).toBe(1);
  [...h.timers.values()][0]?.();
  expect(h.ifOpen).toEqual([{ accountId: "account-1", tool: "presence", args: { online: false } }]);
});

test("stop returns an open client to invisible at once and cancels its online window", async () => {
  const h = harness();
  await h.presence.provider(h.client).withSession("account-1", "unused-token", true, async () => Result.ok(null));
  h.presence.stop("account-1");
  expect(h.timers.size).toBe(0);
  expect(h.ifOpen).toEqual([{ accountId: "account-1", tool: "presence", args: { online: false } }]);
});

test("a client without a gateway session sends nothing", async () => {
  const h = harness(null);
  let ran = false;
  const result = await h.presence.provider(h.client).withSession("account-1", "unused-token", false, async () => {
    ran = true;
    return Result.ok(null);
  });
  expect(ran).toBe(false);
  expect(result.isErr() && result.error.message).toContain("Nothing was sent");
});
