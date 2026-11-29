import { expect, test } from "bun:test";
import { Result } from "better-result";
import { AttachmentUploads } from "./attachment-uploads";

const owner = { userId: "123", accountId: "test-account" };
const other = { userId: "123", accountId: "other-account" };
const harness = (overrides: Partial<Parameters<typeof AttachmentUploads.create>[0]> = {}) => {
  let now = 0;
  const store = AttachmentUploads.create({
    now: () => now,
    ttlMs: 60_000,
    maxBytes: 16,
    maxPerOwner: 2,
    maxHeldBytes: 24,
    ...overrides,
  });
  return { store, advance: (ms: number) => (now += ms) };
};
const body = (value: string) => async () => Result.ok(new Uint8Array(Buffer.from(value)));

test("an upload receives its file once with its token, then only its owner can send and release it", async () => {
  const { store } = harness();
  const created = store.begin(owner, "clip.mp4").unwrap();
  expect(created).toMatchObject({ filename: "clip.mp4", maxBytes: 16, expiresAt: "1970-01-01T00:01:00.000Z" });
  expect(created.uploadId).toMatch(/^up_[A-Za-z0-9_-]{22}$/);
  expect(store.file(owner, created.uploadId).isErr()).toBe(true);

  const wrong = await store.receive(created.uploadId, "not-the-token", body("video"));
  expect(wrong.isErr() && wrong.error.status).toBe(403);
  expect((await store.receive(created.uploadId, created.token, body("video"))).unwrap()).toMatchObject({ size: 5 });
  const again = await store.receive(created.uploadId, created.token, body("other"));
  expect(again.isErr() && again.error.status).toBe(409);

  const foreign = store.file(other, created.uploadId);
  expect(foreign.isErr() && foreign.error.status).toBe(404);
  expect(store.file(owner, created.uploadId).unwrap()).toEqual({
    filename: "clip.mp4",
    bytes: new Uint8Array(Buffer.from("video")),
  });
  store.release(other, [created.uploadId]);
  expect(store.file(owner, created.uploadId).isOk()).toBe(true);
  store.release(owner, [created.uploadId]);
  expect(store.file(owner, created.uploadId).isErr()).toBe(true);
});
test("uploads expire, are capped per account, and are bounded by the bytes the process holds", async () => {
  const { store, advance } = harness();
  const first = store.begin(owner, "a.bin").unwrap();
  store.begin(owner, "b.bin").unwrap();
  const capped = store.begin(owner, "c.bin");
  expect(capped.isErr() && capped.error.status).toBe(409);
  expect(store.begin(other, "d.bin").isOk()).toBe(true);
  advance(60_000);
  const expired = await store.receive(first.uploadId, first.token, body("x"));
  expect(expired.isErr() && expired.error.status).toBe(404);

  const a = store.begin(owner, "a.bin").unwrap();
  const b = store.begin(owner, "b.bin").unwrap();
  expect((await store.receive(a.uploadId, a.token, body("0123456789abcdef"))).isOk()).toBe(true);
  const full = await store.receive(b.uploadId, b.token, body("0123456789"));
  expect(full.isErr() && full.error.status).toBe(503);
  const empty = await store.receive(b.uploadId, b.token, body(""));
  expect(empty.isErr() && empty.error.status).toBe(400);
  // A failed receive leaves the upload ready for a retry.
  expect((await store.receive(b.uploadId, b.token, body("12345678"))).isOk()).toBe(true);
});
test("readBody refuses bodies over the limit by length header or while streaming", async () => {
  const put = (bytes: number, headers: Record<string, string> = {}) =>
    new Request("https://discord-mcp.test/api/uploads/x", { method: "PUT", body: new Uint8Array(bytes), headers });
  expect((await AttachmentUploads.readBody(put(8), 8)).unwrap().byteLength).toBe(8);
  const declared = await AttachmentUploads.readBody(put(4, { "content-length": "9" }), 8);
  expect(declared.isErr() && declared.error.status).toBe(413);
  const streamed = new Request("https://discord-mcp.test/api/uploads/x", {
    method: "PUT",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(6));
        controller.enqueue(new Uint8Array(6));
        controller.close();
      },
    }),
  });
  const large = await AttachmentUploads.readBody(streamed, 8);
  expect(large.isErr() && large.error.message).toContain("Discord allows 10 MiB per file without Nitro");
  const none = await AttachmentUploads.readBody(new Request("https://discord-mcp.test/", { method: "PUT" }), 8);
  expect(none.isErr() && none.error.status).toBe(411);
});
