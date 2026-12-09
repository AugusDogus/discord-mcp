import { expect, test } from "bun:test";
import { Result } from "better-result";
import { z } from "zod";
import { DiscordRest, type DiscordFetch, type RestOptions, type RestOutcome } from "./rest";

const make = (fetch: DiscordFetch) =>
  DiscordRest.create("test-token-not-real", { fetch, rejected: async () => Result.ok(undefined) });
test("REST reads use a token without opening a gateway; writes preserve JSON and forbid redirects", async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const rest = make(async (url, init) => {
    requests.push({ url, init });
    return Response.json({ id: "123" });
  });
  expect((await rest.request("read account", "/users/@me", z.object({ id: z.string() }))).unwrap()).toEqual({
    id: "123",
  });
  await rest.request("send", "/channels/123/messages", z.unknown(), { method: "POST", body: { content: "test" } });
  expect(requests[0]?.url).toBe("https://discord.com/api/v9/users/@me");
  expect(new Headers(requests[0]?.init.headers).get("authorization")).toBe("test-token-not-real");
  expect(requests[1]?.init).toMatchObject({ method: "POST", body: '{"content":"test"}', redirect: "error" });
});
test("401 marks the account rejected and blocks subsequent requests", async () => {
  let marked = 0;
  let fetched = 0;
  const rest = DiscordRest.create("test-token-not-real", {
    fetch: async () => {
      fetched++;
      return new Response("test-token-not-real", { status: 401 });
    },
    rejected: async () => {
      marked++;
      return Result.ok(undefined);
    },
  });
  const result = await rest.request("read", "/users/@me", z.unknown());
  expect(result.isErr()).toBe(true);
  expect(JSON.stringify(result)).not.toContain("test-token-not-real");
  await rest.request("read again", "/users/@me", z.unknown());
  expect(marked).toBe(1);
  expect(fetched).toBe(1);
});
test("rate limits, network errors, bad JSON and schema failures are explicit, with no automatic write retries", async () => {
  for (const fetch of [
    async () => new Response("test-token-not-real", { status: 429 }),
    async () => {
      throw new Error("test-token-not-real");
    },
    async () => new Response("invalid"),
    async () => Response.json({ id: 123 }),
  ]) {
    let calls = 0;
    const rest = make(async () => {
      calls++;
      return fetch();
    });
    const result = await rest.request("send", "/channels/123/messages", z.object({ id: z.string() }), {
      method: "POST",
    });
    expect(result.isErr()).toBe(true);
    expect(JSON.stringify(result)).not.toContain("test-token-not-real");
    expect(calls).toBe(1);
  }
});
test("204 is a successful empty response; rejection persistence errors are propagated", async () => {
  expect(
    (
      await make(async () => new Response(null, { status: 204 })).request("delete", "/test", z.null(), {
        method: "DELETE",
      })
    ).unwrap(),
  ).toBeNull();
  const rest = DiscordRest.create("test-token-not-real", {
    fetch: async () => new Response(null, { status: 401 }),
    rejected: async () => Result.err({ message: "Database unavailable; retry later." }),
  });
  expect((await rest.request("read", "/test", z.unknown())).match({ ok: () => "", err: (e) => e.message })).toContain(
    "Database unavailable",
  );
});
test("a 413 names Discord's upload limits", async () => {
  const rest = make(async () => new Response(null, { status: 413 }));
  const result = await rest.request("send message", "/channels/123/messages", z.unknown(), { method: "POST" });
  expect(result.isErr() && result.error.message).toContain("Discord allows 10 MiB per file without Nitro");
});
test("a two-factor challenge (401, code 60003) names the ticket and methods without rejecting the login", async () => {
  let marked = 0;
  const requests: RequestInit[] = [];
  const rest = DiscordRest.create("test-token-not-real", {
    fetch: async (_, init) => {
      requests.push(init);
      return requests.length === 1
        ? Response.json(
            {
              message: "Two factor is required for this operation",
              code: 60003,
              mfa: { ticket: "test-ticket", methods: [{ type: "totp", backup_codes_allowed: true }, { type: "sms" }] },
            },
            { status: 401 },
          )
        : Response.json({ secret: "ok" });
    },
    rejected: async () => {
      marked++;
      return Result.ok(undefined);
    },
  });
  const challenged = await rest.request("reset secret", "/applications/1/reset", z.unknown(), { method: "POST" });
  expect(challenged.isErr()).toBe(true);
  if (challenged.isErr()) {
    expect(challenged.error.mfa).toEqual({ ticket: "test-ticket", methods: ["totp", "sms"] });
    expect(challenged.error.message).toContain("test-ticket");
    expect(challenged.error.message).toContain("Nothing was changed");
  }
  expect(marked).toBe(0);
  const retried = await rest.request("reset secret", "/applications/1/reset", z.unknown(), {
    method: "POST",
    headers: { "x-discord-mfa-authorization": "test-jwt" },
  });
  expect(retried.isOk()).toBe(true);
  expect(new Headers(requests[1]?.headers).get("x-discord-mfa-authorization")).toBe("test-jwt");
});

test("over a transport (the Discord client's own HTTP module), requests pass through unchanged and answers are read like fetch's", async () => {
  const sent: { path: string; options: RestOptions }[] = [];
  const answers: RestOutcome[] = [
    { kind: "response", status: 200, body: { id: "123" } },
    { kind: "response", status: 403, body: { message: "Missing Access" } },
    { kind: "response", status: 204, body: null },
    { kind: "unreachable" },
  ];
  const rest = DiscordRest.over(async (path, options) => {
    sent.push({ path, options });
    return answers.shift() ?? { kind: "unreachable" };
  }, { rejected: async () => Result.ok(undefined) });
  const query = new URLSearchParams({ limit: "5" });
  expect((await rest.request("read", "/users/@me", z.object({ id: z.string() }), { query })).unwrap()).toEqual({ id: "123" });
  const denied = await rest.request("send", "/channels/1/messages", z.unknown(), { method: "POST", body: { content: "hi" } });
  expect(denied.isErr() && denied.error.status).toBe(403);
  expect((await rest.request("delete", "/channels/1/messages/2", z.null(), { method: "DELETE" })).unwrap()).toBeNull();
  const unreachable = await rest.request("send", "/channels/1/messages", z.unknown(), { method: "POST", body: {} });
  expect(unreachable.isErr() && unreachable.error.message).toContain("did not respond");
  expect(sent.map(({ path, options }) => [path, options.method ?? "GET"])).toEqual([
    ["/users/@me", "GET"],
    ["/channels/1/messages", "POST"],
    ["/channels/1/messages/2", "DELETE"],
    ["/channels/1/messages", "POST"],
  ]);
  expect(sent[0]?.options.query?.toString()).toBe("limit=5");
});

test("a captcha or two-factor prompt the client opened is reported as pending verification, without rejecting the login", async () => {
  let marked = 0;
  const outcomes: RestOutcome[] = [{ kind: "verification", verification: "captcha" }, { kind: "verification", verification: "mfa" }, { kind: "response", status: 200, body: {} }];
  const rest = DiscordRest.over(async () => outcomes.shift() ?? { kind: "unreachable" }, {
    rejected: async () => {
      marked++;
      return Result.ok(undefined);
    },
  });
  const captcha = await rest.request("join guild", "/invites/abc", z.unknown(), { method: "POST", body: {} });
  expect(captcha.isErr() && captcha.error.verification).toBe("captcha");
  expect(captcha.isErr() && captcha.error.message).toContain("captcha");
  expect(captcha.isErr() && captcha.error.message).toContain("dashboard");
  const mfa = await rest.request("reset bot token", "/applications/1/bot/reset", z.unknown(), { method: "POST" });
  expect(mfa.isErr() && mfa.error.verification).toBe("mfa");
  expect(mfa.isErr() && mfa.error.message).toContain("two-factor");
  expect(marked).toBe(0);
  expect((await rest.request("read", "/users/@me", z.unknown())).isOk()).toBe(true);
});
