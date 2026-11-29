import { Result, TaggedError } from "better-result";
import { z } from "zod";

/**
 * A file sent with a message. Agents reach this server over the network, so
 * the bytes arrive either uploaded beforehand (see attachment-uploads.ts) or
 * inline as base64 in the tool call; never as a path on the agent's disk.
 */
export type DiscordAttachment = { readonly filename: string; readonly bytes: Uint8Array<ArrayBuffer> };

/** One requested attachment: a finished upload, or inline base64 bytes. */
export type AttachmentInput = { readonly uploadId: string } | { readonly filename: string; readonly data: string };

export class AttachmentError extends TaggedError("AttachmentError")<{ message: string }> {}

const MiB = 1024 * 1024;
/** Discord accepts at most 10 attachments per message. */
const MAX_PER_MESSAGE = 10;
/** Inline base64 travels inside the MCP request, so it stays small. */
const MAX_INLINE_BYTES = 10 * MiB;
/** Largest base64 text that can decode to MAX_INLINE_BYTES, plus room for a data: URL prefix. */
const MAX_INLINE_TEXT = Math.ceil(MAX_INLINE_BYTES / 3) * 4 + 100;
/** Largest single upload this server holds in memory. */
const MAX_UPLOAD_BYTES = 50 * MiB;
const DISCORD_LIMITS =
  "Discord allows 10 MiB per file without Nitro, 50 MiB with Nitro Basic and 500 MiB with Nitro; files in a boosted server may be up to 50 MiB (level 2) or 100 MiB (level 3).";

/** Discord shows this name and picks the preview (video, image) from its extension. */
const filename = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^/\\\p{Cc}]+$/u, "must be a plain file name without slashes or control characters")
  .refine((value) => value !== "." && value !== "..", "must be a plain file name");

const mib = (bytes: number) => `${(bytes / MiB).toFixed(1)} MiB`;

/** Standard or URL-safe base64, optionally as a `data:<type>;base64,` URL. */
const decodeBase64 = (name: string, data: string): Result<Uint8Array<ArrayBuffer>, AttachmentError> => {
  const text = data.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (text.length === 0 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text) || text.length % 4 === 1)
    return Result.err(
      new AttachmentError({
        message: `Attachment ${name} is not valid base64. Send the file's bytes as standard or URL-safe base64. Nothing was sent.`,
      }),
    );
  return Result.ok(new Uint8Array(Buffer.from(text, "base64")));
};

/**
 * Turns requested attachments into files, in order. `upload` looks up a
 * finished upload owned by this connection. Inline files may total at most
 * MAX_INLINE_BYTES.
 */
const resolve = (
  inputs: readonly AttachmentInput[],
  upload: (id: string) => Result<DiscordAttachment, { readonly message: string }>,
): Result<DiscordAttachment[], AttachmentError> => {
  if (inputs.length > MAX_PER_MESSAGE)
    return Result.err(
      new AttachmentError({
        message: `A message can carry at most ${MAX_PER_MESSAGE} attachments; ${inputs.length} were given. Nothing was sent.`,
      }),
    );
  const files: DiscordAttachment[] = [];
  let inlineBytes = 0;
  for (const input of inputs) {
    if ("uploadId" in input) {
      const found = upload(input.uploadId);
      if (found.isErr()) return Result.err(new AttachmentError({ message: found.error.message }));
      files.push(found.value);
      continue;
    }
    const decoded = decodeBase64(input.filename, input.data);
    if (decoded.isErr()) return decoded;
    inlineBytes += decoded.value.byteLength;
    if (inlineBytes > MAX_INLINE_BYTES)
      return Result.err(
        new AttachmentError({
          message: `Inline attachments exceed the ${mib(MAX_INLINE_BYTES)} inline limit. Upload larger files with discord_create_attachment_upload (up to ${mib(MAX_UPLOAD_BYTES)} each) and pass their uploadId instead. Nothing was sent.`,
        }),
      );
    files.push({ filename: input.filename, bytes: decoded.value });
  }
  return Result.ok(files);
};

export const DiscordAttachment = {
  MAX_PER_MESSAGE,
  MAX_INLINE_BYTES,
  MAX_INLINE_TEXT,
  MAX_UPLOAD_BYTES,
  DISCORD_LIMITS,
  filename,
  mib,
  resolve,
} as const;
