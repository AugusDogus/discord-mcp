import { expect, test } from "bun:test";
import { Result } from "better-result";
import { CdpError } from "./cdp";
import { ClientSession } from "./client-session";
import type { CdpListener } from "./cdp";
import type { ClientBrowser } from "./launcher";

const token = "test-token-not-real";
const account = { key: "account-1", token, userId: "123" };
const answer = (value: unknown) => JSON.stringify({ ok: true, value });

/** A fake browser whose bridge answers `ready` after `readyAfter` polls. */
const harness = (options: { readyAfter?: number; userId?: string; invisible?: boolean; tools?: Record<string, string>; portal?: Record<string, string> } = {}) => {
  const calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  const listeners = new Map<string, CdpListener>();
  const forgotten: string[] = [];
  const idles: number[] = [];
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
        on: (method, listener) => {
          listeners.set(method, listener);
          return () => void listeners.delete(method);
        },
        send: async (method, params, sessionId) => {
          calls.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
          switch (method) {
            case "Target.createTarget":
              return Result.ok({ targetId: String(params.url).includes("/developers/") ? "target-2" : "target-1" });
            case "Target.attachToTarget":
              return Result.ok({ sessionId: params.targetId === "target-2" ? "session-2" : "session-1" });
            case "Browser.getVersion":
              return Result.ok({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/142.0.0.0 Safari/537.36" });
            case "Page.addScriptToEvaluateOnNewDocument":
              return Result.ok({ identifier: "boot-1" });
            case "Page.captureScreenshot":
              return Result.ok({ data: Buffer.from("jpeg-bytes").toString("base64") });
            case "Runtime.evaluate": {
              const expression = String(params.expression);
              if (sessionId === "session-2") {
                if (expression.includes("rspackChunkdiscord_developers")) return Result.ok({ result: { value: { ready: true, loggedIn: true } } });
                const tool = Object.entries(options.portal ?? {}).find(([name]) => expression.includes(`call("${name}",`));
                return tool ? Result.ok({ result: { value: tool[1] } }) : Result.err(new CdpError({ method, message: "unexpected" }));
              }
              if (expression.includes('call("ready",')) {
                readyPolls++;
                const ready = answer({ userId: options.userId ?? "123", invisible: options.invisible ?? true });
                return Result.ok({ result: { value: readyPolls > (options.readyAfter ?? 0) ? ready : null } });
              }
              const tool = Object.entries(options.tools ?? {}).find(([name]) => expression.includes(`call("${name}",`));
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
    launcher: {
      launch: async () => {
        launched++;
        return Result.ok(browser());
      },
      forget: async (key) => {
        forgotten.push(key);
        return Result.ok(undefined);
      },
    },
    idleMs: () => {
      const idle = 20 + idles.length * 10;
      idles.push(idle);
      return idle;
    },
    readyTimeoutMs: 1_000,
    pollMs: 100,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { session, calls, listeners, forgotten, idles, counts: () => ({ launched, closed, readyPolls }) };
};

test("the first call starts the client logged in from the token, waits for READY, then removes the login script", async () => {
  const h = harness({ readyAfter: 2, tools: { listGuilds: answer([{ id: "1", name: "Test" }]) } });
  expect((await h.session.call(account, "listGuilds")).unwrap()).toEqual([{ id: "1", name: "Test" }]);
  expect(h.calls.map((call) => call.method)).toEqual([
    "Target.createTarget",
    "Target.attachToTarget",
    "Fetch.enable",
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
test("later calls reuse the running client, and it closes after an idle time drawn for each session", async () => {
  const h = harness({ tools: { listGuilds: answer([]) } });
  await h.session.call(account, "listGuilds");
  await h.session.call(account, "listGuilds");
  expect(h.counts()).toMatchObject({ launched: 1, closed: 0 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(h.counts().closed).toBe(1);
  expect(h.session.open(account.key)).toBe(false);
  await h.session.call(account, "listGuilds");
  expect(h.counts().launched).toBe(2);
  expect(h.idles).toEqual([20, 30]);
  await h.session.close(account.key);
  expect(h.forgotten).toEqual([]);
});
test("Discord's fast-connect script is blocked on the client's page so the client identifies itself", async () => {
  const h = harness({ tools: { listGuilds: answer([]) } });
  await h.session.call(account, "listGuilds");
  expect(h.calls.find((call) => call.method === "Fetch.enable")).toEqual({
    method: "Fetch.enable",
    params: { patterns: [{ urlPattern: "*/assets/fast-connect.*", requestStage: "Request" }] },
    sessionId: "session-1",
  });
  const paused = h.listeners.get("Fetch.requestPaused");
  paused?.({ requestId: "request-1" }, "other-session");
  paused?.({ requestId: "request-2" }, "session-1");
  expect(h.calls.filter((call) => call.method === "Fetch.failRequest")).toEqual([
    { method: "Fetch.failRequest", params: { requestId: "request-2", errorReason: "BlockedByClient" }, sessionId: "session-1" },
  ]);
  await h.session.close(account.key);
});
test("a client that connected without staying invisible is closed before any tool runs", async () => {
  const h = harness({ invisible: false, tools: { listGuilds: answer([]) } });
  const result = await h.session.call(account, "listGuilds");
  expect(result.isErr() && result.error.reason).toBe("presence");
  expect(h.counts().closed).toBe(1);
  expect(h.calls.some((call) => String(call.params.expression).includes('call("listGuilds",'))).toBe(false);
});
test("forget closes the client and deletes the account's profile", async () => {
  const h = harness({ tools: { listGuilds: answer([]) } });
  await h.session.call(account, "listGuilds");
  expect((await h.session.forget(account.key)).isOk()).toBe(true);
  expect(h.counts().closed).toBe(1);
  expect(h.forgotten).toEqual([account.key]);
  expect(h.session.open(account.key)).toBe(false);
});
test("the login script sets the stored token unless the kept profile already holds it", () => {
  const script = ClientSession.bootScript(token, "https://discord.com");
  const run = (stored: string | null) => {
    const writes: string[] = [];
    const localStorage = { getItem: () => stored, setItem: (_key: string, value: string) => void writes.push(value) };
    new Function("location", "localStorage", script)({ origin: "https://discord.com" }, localStorage);
    return writes;
  };
  expect(run(null)).toEqual([JSON.stringify(token)]);
  expect(run(JSON.stringify("an-older-token"))).toEqual([JSON.stringify(token)]);
  expect(run(JSON.stringify(token))).toEqual([]);
});
test("a client logged in as another account is closed before any tool runs", async () => {
  const h = harness({ userId: "999", tools: { listGuilds: answer([]) } });
  const result = await h.session.call(account, "listGuilds");
  expect(result.isErr() && result.error.reason).toBe("account");
  expect(h.counts().closed).toBe(1);
  expect(h.calls.some((call) => String(call.params.expression).includes('call("listGuilds",'))).toBe(false);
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
test("arguments reach the bridge as JSON, and an answer that asks to stay open holds the client past its idle time", async () => {
  const h = harness({ tools: { request: JSON.stringify({ ok: true, value: { kind: "verification", verification: "captcha" }, holdMs: 120 }) } });
  const args = { method: "POST", path: "/invites/abc", body: { note: "it's \"quoted\"" } };
  expect((await h.session.call(account, "request", args)).unwrap()).toEqual({ kind: "verification", verification: "captcha" });
  const sent = h.calls.filter((call) => call.method === "Runtime.evaluate").at(-1);
  expect(String(sent?.params.expression)).toContain(`call("request", ${JSON.stringify(args)})`);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(h.session.open(account.key)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(h.session.open(account.key)).toBe(false);
});
test("callIfOpen reaches an open client but never starts one", async () => {
  const h = harness({ tools: { presence: answer({ online: false }), listGuilds: answer([]) } });
  expect((await h.session.callIfOpen(account.key, "presence", { online: false })).unwrap()).toBeNull();
  expect(h.counts().launched).toBe(0);
  await h.session.call(account, "listGuilds");
  expect((await h.session.callIfOpen(account.key, "presence", { online: false })).unwrap()).toEqual({ online: false });
  expect(h.counts().launched).toBe(1);
  await h.session.close(account.key);
});
test("the view of an open client is a JPEG screenshot, and input reaches its page; a closed client is never started for it", async () => {
  const h = harness({ tools: { listGuilds: answer([]) } });
  expect((await h.session.screenshot(account.key)).unwrap()).toBeNull();
  expect((await h.session.input(account.key, { kind: "click", x: 10, y: 20 })).unwrap()).toBe(false);
  expect(h.counts().launched).toBe(0);
  await h.session.call(account, "listGuilds");
  const shot = (await h.session.screenshot(account.key)).unwrap();
  expect(shot).toEqual(new Uint8Array(Buffer.from("jpeg-bytes")));
  expect((await h.session.input(account.key, { kind: "click", x: 10, y: 20 })).unwrap()).toBe(true);
  expect((await h.session.input(account.key, { kind: "text", text: "123456" })).unwrap()).toBe(true);
  expect((await h.session.input(account.key, { kind: "key", key: "Enter" })).unwrap()).toBe(true);
  const sent = h.calls.filter((call) => ["Page.captureScreenshot", "Input.dispatchMouseEvent", "Input.insertText", "Input.dispatchKeyEvent"].includes(call.method));
  expect(sent).toEqual([
    { method: "Page.captureScreenshot", params: { format: "jpeg", quality: 70 }, sessionId: "session-1" },
    { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 10, y: 20 }, sessionId: "session-1" },
    { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 }, sessionId: "session-1" },
    { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 10, y: 20, button: "left", clickCount: 1 }, sessionId: "session-1" },
    { method: "Input.insertText", params: { text: "123456" }, sessionId: "session-1" },
    { method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId: "session-1" },
    { method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId: "session-1" },
  ]);
  await h.session.close(account.key);
});
test("portal tools open the developer portal once in the same browser and run there; a prompt there moves the view to it", async () => {
  const h = harness({
    tools: { listGuilds: answer([]) },
    portal: { request: JSON.stringify({ ok: true, value: { kind: "verification", verification: "captcha" }, holdMs: 120 }) },
  });
  const args = { method: "GET", path: "/applications" };
  expect((await h.session.call(account, "request", args, "portal")).unwrap()).toEqual({ kind: "verification", verification: "captcha" });
  expect((await h.session.call(account, "request", args, "portal")).isOk()).toBe(true);
  expect(h.calls.filter((call) => call.method === "Target.createTarget").map((call) => call.params.url)).toEqual([
    "about:blank",
    "https://discord.com/developers/applications",
  ]);
  await h.session.screenshot(account.key);
  expect(h.calls.filter((call) => call.method === "Page.captureScreenshot").map((call) => call.sessionId)).toEqual(["session-2"]);
  expect((await h.session.portalIfOpen(account.key, "request", args)).unwrap()).toEqual({ kind: "verification", verification: "captcha" });
  await h.session.close(account.key);
});
