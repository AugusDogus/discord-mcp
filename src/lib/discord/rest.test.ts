import { expect, test } from "bun:test";
import { Result } from "better-result";
import { z } from "zod";
import { DiscordRest, type RestOptions, type RestOutcome } from "./rest";
import { fakeRest, Unreachable } from "./testing/fake-service";

test("401 marks the account rejected and blocks subsequent requests, without echoing the body", async () => {
  let marked = 0;
  let sent = 0;
  const rest = fakeRest(
    () => {
      sent++;
      return new Response("test-token-not-real", { status: 401 });
    },
    async () => {
      marked++;
      return Result.ok(undefined);
    },
  );
  const result = await rest.request("read", "/users/@me", z.unknown());
  expect(result.isErr()).toBe(true);
  expect(JSON.stringify(result)).not.toContain("test-token-not-real");
  await rest.request("read again", "/users/@me", z.unknown());
  expect(marked).toBe(1);
  expect(sent).toBe(1);
});
test("rate limits, no response, unreadable bodies and schema failures are explicit, with no automatic write retries", async () => {
  for (const answer of [
    () => new Response("test-token-not-real", { status: 429 }),
    () => new Unreachable(),
    () => new Response("invalid"),
    () => ({ id: 123 }),
  ]) {
    let calls = 0;
    const rest = fakeRest(() => {
      calls++;
      return answer();
    });
    const result = await rest.request("send", "/channels/123/messages", z.object({ id: z.string() }), { method: "POST" });
    expect(result.isErr()).toBe(true);
    expect(JSON.stringify(result)).not.toContain("test-token-not-real");
    expect(calls).toBe(1);
  }
});
test("204 is a successful empty response; rejection persistence errors are propagated", async () => {
  expect((await fakeRest(() => null).request("delete", "/test", z.null(), { method: "DELETE" })).unwrap()).toBeNull();
  const rest = fakeRest(
    () => new Response(null, { status: 401 }),
    async () => Result.err({ message: "Database unavailable; retry later." }),
  );
  expect((await rest.request("read", "/test", z.unknown())).match({ ok: () => "", err: (e) => e.message })).toContain("Database unavailable");
});
test("a 413 names Discord's upload limits", async () => {
  const result = await fakeRest(() => new Response(null, { status: 413 })).request("send message", "/channels/123/messages", z.unknown(), { method: "POST" });
  expect(result.isErr() && result.error.message).toContain("Discord allows 10 MiB per file without Nitro");
});
test("a two-factor challenge that reaches the server does not sign the account out, and says to answer it in the client", async () => {
  let marked = 0;
  const rest = fakeRest(
    () =>
      Response.json(
        { message: "Two factor is required for this operation", code: 60003, mfa: { ticket: "test-ticket", methods: [{ type: "totp" }] } },
        { status: 401 },
      ),
    async () => {
      marked++;
      return Result.ok(undefined);
    },
  );
  const challenged = await rest.request("reset secret", "/applications/1/reset", z.unknown(), { method: "POST" });
  expect(challenged.isErr() && challenged.error.message).toContain("dashboard");
  expect(challenged.isErr() && challenged.error.message).toContain("Nothing was changed");
  expect(marked).toBe(0);
});
test("an invalid path is refused before anything is sent", async () => {
  let sent = 0;
  const rest = fakeRest(() => {
    sent++;
    return {};
  });
  for (const path of ["users/@me", "/users?x=1", "/users#x"]) expect((await rest.request("read", path, z.unknown())).isErr()).toBe(true);
  expect(sent).toBe(0);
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
