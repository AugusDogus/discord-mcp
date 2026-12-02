import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { Cdp } from "./cdp";

/** A fake browser end of `--remote-debugging-pipe`: NUL-framed JSON both ways. */
const pipe = () => {
  const toBrowser = new PassThrough();
  const fromBrowser = new PassThrough();
  const received: { id: number; method: string; params: unknown; sessionId?: string }[] = [];
  let buffered = "";
  toBrowser.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    let end;
    while ((end = buffered.indexOf("\0")) !== -1) {
      received.push(JSON.parse(buffered.slice(0, end)));
      buffered = buffered.slice(end + 1);
    }
  });
  const reply = (message: unknown) => fromBrowser.write(`${JSON.stringify(message)}\0`);
  return { cdp: Cdp.create(toBrowser, fromBrowser), received, reply, fromBrowser };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("sends NUL-framed commands and resolves each by id, including split and joined frames", async () => {
  const { cdp, received, fromBrowser } = pipe();
  const first = cdp.send("Browser.getVersion", {});
  const second = cdp.send("Runtime.evaluate", { expression: "1" }, "session-1");
  await tick();
  expect(received).toEqual([
    { id: 1, method: "Browser.getVersion", params: {} },
    { id: 2, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "session-1" },
  ]);
  const frames = `${JSON.stringify({ id: 2, result: { value: 1 } })}\0${JSON.stringify({ id: 1, result: { product: "Chrome/142" } })}\0`;
  fromBrowser.write(frames.slice(0, 10));
  fromBrowser.write(frames.slice(10));
  expect((await first).unwrap()).toEqual({ product: "Chrome/142" });
  expect((await second).unwrap()).toEqual({ value: 1 });
});
test("protocol errors become values, and events are ignored", async () => {
  const { cdp, reply } = pipe();
  const pending = cdp.send("Target.attachToTarget", { targetId: "x" });
  await tick();
  reply({ method: "Target.attachedToTarget", params: {} });
  reply({ id: 1, error: { code: -32000, message: "No target with given id found" } });
  const result = await pending;
  expect(result.isErr() && result.error.message).toContain("Target.attachToTarget");
  expect(result.isErr() && result.error.message).toContain("No target with given id found");
});
test("a closed pipe fails pending and later commands instead of hanging", async () => {
  const { cdp, fromBrowser } = pipe();
  const pending = cdp.send("Browser.getVersion", {});
  fromBrowser.end();
  await tick();
  expect((await pending).isErr()).toBe(true);
  const later = await cdp.send("Browser.getVersion", {});
  expect(later.isErr() && later.error.message).toContain("closed");
});
test("a command without a reply times out", async () => {
  const toBrowser = new PassThrough();
  const cdp = Cdp.create(toBrowser, new PassThrough(), 5);
  const result = await cdp.send("Browser.getVersion", {});
  expect(result.isErr() && result.error.message).toContain("did not answer");
});
test("events reach listeners for their method until unsubscribed, without settling commands", async () => {
  const { cdp, reply } = pipe();
  const seen: unknown[] = [];
  const off = cdp.on("Fetch.requestPaused", (params, sessionId) => seen.push({ params, sessionId }));
  const pending = cdp.send("Fetch.enable", {});
  await tick();
  reply({ method: "Fetch.requestPaused", params: { requestId: "r1" }, sessionId: "session-1" });
  reply({ method: "Page.loadEventFired", params: {} });
  reply({ id: 1, result: {} });
  expect((await pending).isOk()).toBe(true);
  off();
  reply({ method: "Fetch.requestPaused", params: { requestId: "r2" } });
  await tick();
  expect(seen).toEqual([{ params: { requestId: "r1" }, sessionId: "session-1" }]);
});
