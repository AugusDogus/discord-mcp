import { expect, test } from "bun:test";
import { Result } from "better-result";
import { ClientTransport } from "./client-transport";
import { ClientBrowserError } from "./launcher";

const recording = (answers: Result<unknown, ClientBrowserError>[]) => {
  const calls: { tool: string; args: unknown }[] = [];
  const transport = ClientTransport.create({
    call: async (tool, args) => {
      calls.push({ tool, args });
      return answers.shift() ?? Result.err(new ClientBrowserError({ reason: "bridge", message: "no answer" }));
    },
  });
  return { transport, calls };
};

test("each request goes to the client's request tool with its query, body, headers and files as base64", async () => {
  const { transport, calls } = recording([Result.ok({ kind: "response", status: 200, body: { id: "1" } })]);
  const outcome = await transport("/channels/1/messages", {
    method: "POST",
    query: new URLSearchParams([["a", "1"], ["a", "2"]]),
    body: { content: "hi" },
    headers: { "x-test": "yes" },
    files: [{ filename: "a.txt", bytes: new TextEncoder().encode("hello") }],
  });
  expect(outcome).toEqual({ kind: "response", status: 200, body: { id: "1" } });
  expect(calls).toEqual([
    {
      tool: "request",
      args: {
        method: "POST",
        path: "/channels/1/messages",
        query: "a=1&a=2",
        body: { content: "hi" },
        headers: { "x-test": "yes" },
        context: null,
        files: [{ filename: "a.txt", base64: "aGVsbG8=" }],
      },
    },
  ]);
});

test("defaults are explicit, verification passes through, and a client failure carries its own message", async () => {
  const { transport, calls } = recording([
    Result.ok({ kind: "verification", verification: "captcha" }),
    Result.ok({ kind: "something-else" }),
    Result.err(new ClientBrowserError({ reason: "launch", message: "no browser" })),
  ]);
  expect(await transport("/invites/abc", { method: "POST", body: {} })).toEqual({ kind: "verification", verification: "captcha" });
  const unexpected = await transport("/users/@me", {});
  expect(unexpected.kind === "client" && unexpected.message).toContain("unexpected answer");
  expect(await transport("/users/@me", {})).toEqual({ kind: "client", message: "no browser" });
  expect(calls[1]?.args).toEqual({ method: "GET", path: "/users/@me", query: null, body: null, headers: null, context: null, files: [] });
});
