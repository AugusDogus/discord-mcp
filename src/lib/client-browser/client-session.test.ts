import { expect, test } from "bun:test";
import { Result } from "better-result";
import { CdpError } from "./cdp";
import { ClientSession } from "./client-session";
import type { ClientBrowser } from "./launcher";

const token = "test-token-not-real";
const account = { key: "account-1", token, userId: "123" };
const answer = (value: unknown) => JSON.stringify({ ok: true, value });

/** A fake browser whose bridge answers `ready` after `readyAfter` polls. */
const harness = (options: { readyAfter?: number; userId?: string; tools?: Record<string, string> } = {}) => {
  const calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  let launched = 0;
  let closed = 0;
  let readyPolls = 0;
  let clock = 0;
  const browser = (): ClientBrowser => {
    let exited = false;
    return {
      hasExited: () => exited,
      close: async () => {
        exited = true;
        closed++;
        return Result.ok(undefined);
      },
      cdp: {
        closed: () => exited,
        send: async (method, params, sessionId) => {
          calls.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
          switch (method) {
            case "Target.createTarget":
              return Result.ok({ targetId: "target-1" });
            case "Target.attachToTarget":
              return Result.ok({ sessionId: "session-1" });
            case "Browser.getVersion":
              return Result.ok({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/142.0.0.0 Safari/537.36" });
            case "Page.addScriptToEvaluateOnNewDocument":
              return Result.ok({ identifier: "boot-1" });
            case "Runtime.evaluate": {
              const expression = String(params.expression);
              if (expression.includes('call("ready")')) {
                readyPolls++;
                return Result.ok({ result: { value: readyPolls > (options.readyAfter ?? 0) ? answer({ userId: options.userId ?? "123" }) : null } });
              }
              const tool = Object.entries(options.tools ?? {}).find(([name]) => expression.includes(`call("${name}")`));
              return tool ? Result.ok({ result: { value: tool[1] } }) : Result.err(new CdpError({ method, message: "unexpected" }));
            }
            default:
              return Result.ok({});
          }
        },
      },
    };
  };
  const session = ClientSession.create({
    launch: async () => {
      launched++;
      return Result.ok(browser());
    },
    idleMs: 20,
    readyTimeoutMs: 1_000,
    pollMs: 100,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { session, calls, counts: () => ({ launched, closed, readyPolls }) };
};

test("the first call starts the client logged in from the token, waits for READY, then removes the login script", async () => {
  const h = harness({ readyAfter: 2, tools: { listGuilds: answer([{ id: "1", name: "Test" }]) } });
  expect((await h.session.call(account, "listGuilds")).unwrap()).toEqual([{ id: "1", name: "Test" }]);
  expect(h.calls.map((call) => call.method)).toEqual([
    "Target.createTarget",
    "Target.attachToTarget",
    "Browser.getVersion",
    "Emulation.setUserAgentOverride",
    "Page.enable",
    "Page.addScriptToEvaluateOnNewDocument",
    "Page.navigate",
    "Runtime.evaluate",
    "Runtime.evaluate",
    "Runtime.evaluate",
    "Page.removeScriptToEvaluateOnNewDocument",
    "Runtime.evaluate",
  ]);
  const boot = h.calls.find((call) => call.method === "Page.addScriptToEvaluateOnNewDocument");
  expect(boot?.params).toMatchObject({ worldName: "discord-mcp-boot" });
  expect(String(boot?.params.source)).toContain(JSON.stringify(JSON.stringify(token)));
  expect(h.calls.find((call) => call.method === "Page.navigate")?.params).toEqual({ url: "https://discord.com/app" });
  expect(h.calls.find((call) => call.method === "Emulation.setUserAgentOverride")?.params).toEqual({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Safari/537.36",
  });
  expect(h.calls.filter((call) => call.method === "Runtime.evaluate").every((call) => call.sessionId === "session-1")).toBe(true);
});
test("later calls reuse the running client, and it closes after the idle timeout", async () => {
  const h = harness({ tools: { listGuilds: answer([]) } });
  await h.session.call(account, "listGuilds");
  await h.session.call(account, "listGuilds");
  expect(h.counts()).toMatchObject({ launched: 1, closed: 0 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(h.counts().closed).toBe(1);
  expect(h.session.open(account.key)).toBe(false);
  await h.session.call(account, "listGuilds");
  expect(h.counts().launched).toBe(2);
  await h.session.close(account.key);
});
test("a client logged in as another account is closed before any tool runs", async () => {
  const h = harness({ userId: "999", tools: { listGuilds: answer([]) } });
  const result = await h.session.call(account, "listGuilds");
  expect(result.isErr() && result.error.reason).toBe("account");
  expect(h.counts().closed).toBe(1);
  expect(h.calls.some((call) => String(call.params.expression).includes('call("listGuilds")'))).toBe(false);
});
test("a client that never becomes ready times out, closes, and never echoes the token", async () => {
  const h = harness({ readyAfter: 1_000 });
  const result = await h.session.call(account, "listGuilds");
  expect(result.isErr() && result.error.reason).toBe("login");
  expect(result.isErr() && result.error.message).not.toContain(token);
  expect(h.counts()).toMatchObject({ closed: 1, readyPolls: 11 });
});
test("bridge errors are returned as values and keep the client open", async () => {
  const h = harness({ tools: { broken: JSON.stringify({ ok: false, error: "The discord-mcp client tool failed." }) } });
  const result = await h.session.call(account, "broken");
  expect(result.isErr() && result.error.message).toBe("The discord-mcp client tool failed.");
  expect(h.session.open(account.key)).toBe(true);
  await h.session.close(account.key);
});
