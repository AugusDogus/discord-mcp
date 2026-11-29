import { expect, test } from "bun:test";
import { Result } from "better-result";
import { DiscordAttachment, type AttachmentInput } from "./attachment";

const noUploads = (id: string) => Result.err({ message: `no upload ${id}` });
const bytes = (value: string) => new Uint8Array(Buffer.from(value));

test("inline attachments decode standard, URL-safe and data: URL base64 in order", () => {
  const resolved = DiscordAttachment.resolve(
    [
      { filename: "a.txt", data: Buffer.from("hello").toString("base64") },
      { filename: "b.bin", data: Buffer.from([0xfb, 0xff]).toString("base64url") },
      { filename: "c.txt", data: `data:text/plain;base64,${Buffer.from("hi").toString("base64")}` },
    ],
    noUploads,
  );
  expect(resolved.unwrap()).toEqual([
    { filename: "a.txt", bytes: bytes("hello") },
    { filename: "b.bin", bytes: new Uint8Array([0xfb, 0xff]) },
    { filename: "c.txt", bytes: bytes("hi") },
  ]);
});
test("uploads resolve through the lookup and its errors are reported", () => {
  const file = { filename: "clip.mp4", bytes: bytes("video") };
  expect(DiscordAttachment.resolve([{ uploadId: "up_1" }], () => Result.ok(file)).unwrap()).toEqual([file]);
  const missing = DiscordAttachment.resolve([{ uploadId: "up_2" }], noUploads);
  expect(missing.isErr() && missing.error.message).toBe("no upload up_2");
});
test("invalid base64, too many attachments and oversized inline data are refused", () => {
  const invalid = DiscordAttachment.resolve([{ filename: "a.txt", data: "not base64!" }], noUploads);
  expect(invalid.isErr() && invalid.error.message).toContain("not valid base64");
  const eleven: AttachmentInput[] = Array.from({ length: 11 }, () => ({ filename: "a.txt", data: "aGk=" }));
  const many = DiscordAttachment.resolve(eleven, noUploads);
  expect(many.isErr() && many.error.message).toContain("at most 10 attachments");
  const half = Buffer.alloc(DiscordAttachment.MAX_INLINE_BYTES / 2 + 1).toString("base64");
  const large = DiscordAttachment.resolve(
    [
      { filename: "a.bin", data: half },
      { filename: "b.bin", data: half },
    ],
    noUploads,
  );
  expect(large.isErr() && large.error.message).toContain("discord_create_attachment_upload");
});
test("file names must be plain names", () => {
  for (const name of ["clip.mp4", "my video (1).webm", "résumé.pdf"])
    expect(DiscordAttachment.filename.safeParse(name).success).toBe(true);
  for (const name of ["", "../etc/passwd", "a/b.txt", "a\\b.txt", "a\nb", "..", "x".repeat(201)])
    expect(DiscordAttachment.filename.safeParse(name).success).toBe(false);
});
