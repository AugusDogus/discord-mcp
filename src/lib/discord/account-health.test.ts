import { expect, test } from "bun:test";
import { Result } from "better-result";
import { DiscordAccountHealth, type AccountHealthDeps } from "./account-health";
import { z } from "zod";
import { DiscordRest } from "./rest";

const viaRest = (fetch: (url: string, init: RequestInit) => Promise<Response>) => () =>
  DiscordRest.create("test-token-not-real", { fetch, rejected: async () => Result.ok(null) }).request("check the Discord login", "/users/@me", z.unknown());

const user = { id: "123", username: "test", globalName: null, discriminator: "0", avatar: null };
const key = { userId: "123", accountId: "test-account" };
test("account health caches /users/@me for a minute and refreshes an expired profile", async () => {
  let now = 1_000;
  let fetched = 0;
  let verified = 0;
  const deps: AccountHealthDeps = {
    now: () => now,
    credentials: async (): ReturnType<AccountHealthDeps["credentials"]> =>
      Result.ok({
        token: "test-token-not-real",
        record: { id: "test-account", userId: "123", status: "active" as const, presenceOnWrite: false, user, lastVerifiedAt: new Date(0) },
      }),
    currentUser: viaRest(async () => {
      fetched++;
      return Response.json(user);
    }),
    verified: async () => {
      verified++;
      return Result.ok(null);
    },
  };
  expect((await DiscordAccountHealth.check(deps, key)).unwrap()).toMatchObject({
    kind: "connected",
    health: "verified",
  });
  expect(fetched).toBe(0);
  now = 60_000;
  expect((await DiscordAccountHealth.check(deps, key)).unwrap()).toMatchObject({
    kind: "connected",
    health: "verified",
  });
  expect(fetched).toBe(1);
  expect(verified).toBe(1);
  const rejected = {
    ...deps,
    currentUser: viaRest(async () => new Response(null, { status: 401 })),
  };
  expect((await DiscordAccountHealth.check(rejected, key)).unwrap()).toMatchObject({ kind: "login", account: { id: "test-account", status: "rejected" } });
  const offline = {
    ...deps,
    currentUser: viaRest(async () => {
      throw new Error("offline");
    }),
  };
  expect((await DiscordAccountHealth.check(offline, key)).unwrap()).toMatchObject({
    kind: "connected",
    health: "unknown",
  });
});

test("with the Discord client closed, health is not checked rather than calling Discord", async () => {
  const deps: AccountHealthDeps = {
    now: () => 120_000,
    credentials: async (): ReturnType<AccountHealthDeps["credentials"]> =>
      Result.ok({
        token: "test-token-not-real",
        record: { id: "test-account", userId: "123", status: "active" as const, presenceOnWrite: false, user, lastVerifiedAt: new Date(0) },
      }),
    currentUser: async () => null,
    verified: async () => Result.ok(null),
  };
  const health = (await DiscordAccountHealth.check(deps, key)).unwrap();
  expect(health).toMatchObject({ kind: "connected", health: "unknown" });
  expect(health.kind === "connected" && health.message).toContain("next");
});
