import { expect, test } from "bun:test";
import { Result } from "better-result";
import { RequestRejectedError } from "@/lib/http/request-guard";
import type { ClientInput } from "./client-session";
import { ClientViewEndpoint, type ClientViewDeps } from "./view-endpoint";

const deps = (overrides: Partial<ClientViewDeps> = {}) => {
  const inputs: { accountId: string; event: ClientInput }[] = [];
  const value: ClientViewDeps = {
    session: async () => Result.ok({ userId: "user-1" }),
    signedIn: async () => Result.ok({ userId: "user-1" }),
    owns: async ({ userId, accountId }) => Result.ok(userId === "user-1" && accountId === "account-1"),
    prompts: async () => Result.ok(["captcha"]),
    screenshot: async () => Result.ok(new Uint8Array([0xff, 0xd8, 0xff])),
    input: async (accountId, event) => {
      inputs.push({ accountId, event });
      return Result.ok(true);
    },
    ...overrides,
  };
  return { value, inputs };
};
const get = (query: string) => new Request(`https://app.test/api/discord/client?${query}`);
const post = (body: unknown) =>
  new Request("https://app.test/api/discord/client", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("the owner sees the prompts and a JPEG of their open client", async () => {
  const { value } = deps();
  const status = await ClientViewEndpoint.get(value, get("id=account-1"));
  expect(await status.json()).toEqual({ open: true, prompts: ["captcha"] });
  const frame = await ClientViewEndpoint.get(value, get("id=account-1&frame=1"));
  expect(frame.headers.get("content-type")).toBe("image/jpeg");
  expect(frame.headers.get("cache-control")).toBe("no-store");
  expect(new Uint8Array(await frame.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
});

test("another user's account, a closed client and a missing id are refused without touching the client", async () => {
  let reached = 0;
  const { value } = deps({
    prompts: async () => {
      reached++;
      return Result.ok(null);
    },
    screenshot: async () => {
      reached++;
      return Result.ok(null);
    },
  });
  expect((await ClientViewEndpoint.get(value, get("id=account-2"))).status).toBe(404);
  expect((await ClientViewEndpoint.get(value, get(""))).status).toBe(400);
  expect(reached).toBe(0);
  expect(await (await ClientViewEndpoint.get(value, get("id=account-1"))).json()).toEqual({ open: false, prompts: [] });
  expect((await ClientViewEndpoint.get(value, get("id=account-1&frame=1"))).status).toBe(404);
});

test("input is validated, reaches only the owner's open client, and needs a same-origin request", async () => {
  const { value, inputs } = deps();
  expect((await ClientViewEndpoint.post(value, post({ accountId: "account-1", input: { kind: "click", x: 5, y: 6 } }))).status).toBe(200);
  expect((await ClientViewEndpoint.post(value, post({ accountId: "account-1", input: { kind: "key", key: "Delete" } }))).status).toBe(400);
  expect((await ClientViewEndpoint.post(value, post({ accountId: "account-2", input: { kind: "text", text: "1" } }))).status).toBe(404);
  expect(inputs).toEqual([{ accountId: "account-1", event: { kind: "click", x: 5, y: 6 } }]);
  const crossOrigin = deps({ signedIn: async () => Result.err(new RequestRejectedError({ status: 403, message: "Cross-origin request refused." })) });
  expect((await ClientViewEndpoint.post(crossOrigin.value, post({ accountId: "account-1", input: { kind: "text", text: "1" } }))).status).toBe(403);
  expect(crossOrigin.inputs).toEqual([]);
  const closed = deps({ input: async () => Result.ok(false) });
  expect((await ClientViewEndpoint.post(closed.value, post({ accountId: "account-1", input: { kind: "key", key: "Enter" } }))).status).toBe(409);
});
