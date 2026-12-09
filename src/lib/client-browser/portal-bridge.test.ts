import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { PortalBridge } from "./portal-bridge";

type Options = { url: string; query?: unknown; body?: unknown; interceptResponse?: (response: unknown) => boolean };
const KEY = Symbol.for("discord-mcp.portal");

/** A fake portal page: an rspack chunk array whose runtime exposes an HTTP module, as the real bundle's does. */
const token = { loggedIn: true };
const fakePortal = (behaviour: (method: string, options: Options) => Promise<unknown>) => {
  const sent: { method: string; options: Options }[] = [];
  const method = (name: string) => (options: Options) => {
    sent.push({ method: name, options });
    return behaviour(name, options);
  };
  const http = { get: method("get"), post: method("post"), put: method("put"), patch: method("patch"), del: method("del") };
  const modules: Record<string, () => void> = {
    "1": function unrelated() {},
    "620632": function httpModule() {
      // The real module's source mentions both of these.
      return ["oldFormErrors", "interceptResponse"];
    },
    "247775": function tokenModule() {
      return ["encryptAndStoreTokens"];
    },
  };
  const auth = { getToken: () => (token.loggedIn ? "test-token-not-real" : null), encryptAndStoreTokens: () => undefined };
  const load = Object.assign((id: string) => (id === "620632" ? { Bo: http } : id === "247775" ? auth : {}), { m: modules });
  const chunks: unknown[] = [];
  chunks.push = (...entries: unknown[]) => {
    for (const entry of entries) {
      const runtime = z.tuple([z.unknown(), z.unknown(), z.custom<(load: unknown) => void>((value) => typeof value === "function")]).safeParse(entry);
      if (runtime.success) runtime.data[2](load);
    }
    return chunks.length;
  };
  Reflect.set(globalThis, "rspackChunkdiscord_developers", chunks);
  return { sent };
};
const run = async (expression: string): Promise<unknown> => (0, eval)(expression);
const parsed = async (tool: string, args: unknown) => JSON.parse(z.string().parse(await run(PortalBridge.callExpression(tool, args))));

afterEach(() => {
  token.loggedIn = true;
  Reflect.deleteProperty(globalThis, KEY);
  Reflect.deleteProperty(globalThis, "rspackChunkdiscord_developers");
});

test("installs from the portal's own chunk runtime and sends requests through its HTTP module", async () => {
  const portal = fakePortal(async () => ({ status: 200, body: { id: "123", name: "App" } }));
  expect(await run(PortalBridge.install)).toEqual({ ready: true, loggedIn: true });
  expect(await run(PortalBridge.install)).toEqual({ ready: true, loggedIn: true });
  const answer = await parsed("request", { method: "PATCH", path: "/applications/123", query: "a=1&a=2", body: { name: "App" }, headers: null });
  expect(answer).toEqual({ ok: true, value: { kind: "response", status: 200, body: { id: "123", name: "App" } } });
  expect(portal.sent).toHaveLength(1);
  expect(portal.sent[0]).toMatchObject({ method: "patch", options: { url: "/applications/123", query: { a: ["1", "2"] }, body: { name: "App" } } });
});

test("a captcha the portal asks for answers early with a hold, and stays listed until the request finishes", async () => {
  let finish: (value: unknown) => void = () => {};
  fakePortal((_, options) => {
    options.interceptResponse?.({ statusCode: 400, body: { captcha_key: ["captcha-required"] } });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  await run(PortalBridge.install);
  const answer = await parsed("request", { method: "POST", path: "/applications", query: null, body: { name: "New" }, headers: null });
  expect(answer).toEqual({ ok: true, value: { kind: "verification", verification: "captcha" }, holdMs: 900_000 });
  expect(await parsed("prompts", null)).toEqual({ ok: true, value: { open: ["captcha"] } });
  finish({ status: 201, body: {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await parsed("prompts", null)).toEqual({ ok: true, value: { open: [] } });
});

test("errors become answers, and a page without the portal's runtime is not ready", async () => {
  fakePortal(async () => Promise.reject({ status: 403, body: { message: "Missing Access" } }));
  await run(PortalBridge.install);
  expect(await parsed("request", { method: "GET", path: "/applications/1", query: null, body: null, headers: null })).toEqual({
    ok: true,
    value: { kind: "response", status: 403, body: { message: "Missing Access" } },
  });
  expect((await parsed("request", { method: "GET", path: "applications" })).ok).toBe(false);
  Reflect.deleteProperty(globalThis, KEY);
  Reflect.deleteProperty(globalThis, "rspackChunkdiscord_developers");
  expect(await run(PortalBridge.install)).toEqual({ ready: false, loggedIn: false });
  expect(await run(PortalBridge.callExpression("prompts", null))).toBeNull();
});

test("logged in means the portal's own token store has a token, which is never returned", async () => {
  fakePortal(async () => ({ status: 200, body: {} }));
  token.loggedIn = false;
  expect(await run(PortalBridge.install)).toEqual({ ready: true, loggedIn: false });
  token.loggedIn = true;
  expect(await run(PortalBridge.install)).toEqual({ ready: true, loggedIn: true });
});
