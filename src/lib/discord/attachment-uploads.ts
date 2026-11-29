import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Result, TaggedError } from "better-result";
import type { DiscordAccountKey } from "./account-store";
import { DiscordAttachment } from "./attachment";

/**
 * Files agents upload before sending them with discord_send_message. An agent
 * reaches this server through MCP (often via a gateway such as Executor) and
 * shares no filesystem with it, so it first creates an upload, PUTs the bytes
 * to its one-time URL with the upload token, then sends the upload ID.
 *
 * Uploads live only in this process's memory, are bound to the Discord
 * account of the connection that created them, expire after `ttlMs`, and are
 * removed once a message carrying them is sent. Nothing is written to disk.
 */

export class AttachmentUploadError extends TaggedError("AttachmentUploadError")<{
  status: 400 | 403 | 404 | 409 | 411 | 413 | 503;
  message: string;
}> {}

type Slot =
  | { readonly kind: "waiting" }
  | { readonly kind: "receiving" }
  | { readonly kind: "ready"; readonly bytes: Uint8Array<ArrayBuffer> };
type Upload = {
  readonly id: string;
  readonly owner: DiscordAccountKey;
  readonly filename: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
  slot: Slot;
};

export type AttachmentUploadsDeps = {
  readonly now: () => number;
  readonly ttlMs: number;
  readonly maxBytes: number;
  /** Uploads one Discord account may hold at once, received or not. */
  readonly maxPerOwner: number;
  /** Received bytes the whole process may hold at once. */
  readonly maxHeldBytes: number;
};

export type CreatedUpload = {
  readonly uploadId: string;
  readonly token: string;
  readonly filename: string;
  readonly maxBytes: number;
  readonly expiresAt: string;
};

const ID_PATTERN = /^up_[A-Za-z0-9_-]{22}$/;
const hash = (token: string) => createHash("sha256").update(token).digest();
const sameOwner = (a: DiscordAccountKey, b: DiscordAccountKey) => a.userId === b.userId && a.accountId === b.accountId;
const fail = (status: AttachmentUploadError["status"], message: string) =>
  Result.err(new AttachmentUploadError({ status, message }));

const create = (deps: AttachmentUploadsDeps) => {
  const uploads = new Map<string, Upload>();
  const minutes = Math.round(deps.ttlMs / 60_000);
  const sweep = () => {
    const now = deps.now();
    for (const [id, upload] of uploads) if (upload.expiresAt <= now) uploads.delete(id);
  };
  const held = () => {
    let total = 0;
    for (const upload of uploads.values()) if (upload.slot.kind === "ready") total += upload.slot.bytes.byteLength;
    return total;
  };
  const missing = (id: string) =>
    fail(
      404,
      `Upload ${id} was not found. Uploads expire ${minutes} minutes after creation and are removed once sent. Create a new one with discord_create_attachment_upload. Nothing was sent.`,
    );

  /** Reserves an upload slot for the account; the caller PUTs the bytes with the returned token. */
  const begin = (owner: DiscordAccountKey, filename: string): Result<CreatedUpload, AttachmentUploadError> => {
    sweep();
    const live = [...uploads.values()].filter((upload) => sameOwner(upload.owner, owner)).length;
    if (live >= deps.maxPerOwner)
      return fail(
        409,
        `This account already has ${live} pending uploads, the most it may hold. Send them with discord_send_message or wait up to ${minutes} minutes for them to expire. No upload was created.`,
      );
    const id = `up_${randomBytes(16).toString("base64url")}`;
    const token = randomBytes(32).toString("base64url");
    const expiresAt = deps.now() + deps.ttlMs;
    uploads.set(id, { id, owner, filename, tokenHash: hash(token), expiresAt, slot: { kind: "waiting" } });
    return Result.ok({ uploadId: id, token, filename, maxBytes: deps.maxBytes, expiresAt: new Date(expiresAt).toISOString() });
  };

  /**
   * Stores the file for an upload. `read` receives the byte limit and returns
   * the body; it runs only after the token is checked.
   */
  const receive = async (
    id: string,
    token: string,
    read: (maxBytes: number) => Promise<Result<Uint8Array<ArrayBuffer>, AttachmentUploadError>>,
  ) => {
    sweep();
    const upload = ID_PATTERN.test(id) ? uploads.get(id) : undefined;
    if (upload === undefined) return missing(id);
    if (!timingSafeEqual(hash(token), upload.tokenHash))
      return fail(403, "The x-upload-token header does not match this upload. Use the token returned with the upload URL.");
    if (upload.slot.kind === "ready")
      return fail(409, `Upload ${id} already has its file. Send it, or create a new upload for a different file.`);
    if (upload.slot.kind === "receiving")
      return fail(409, `Upload ${id} is already receiving a file. Wait for that request to finish.`);
    upload.slot = { kind: "receiving" };
    const body = await read(deps.maxBytes);
    if (uploads.get(id) !== upload) return missing(id);
    if (body.isErr()) {
      upload.slot = { kind: "waiting" };
      return body;
    }
    if (body.value.byteLength === 0) {
      upload.slot = { kind: "waiting" };
      return fail(400, "The uploaded file is empty. PUT the file's bytes as the request body.");
    }
    if (held() + body.value.byteLength > deps.maxHeldBytes) {
      upload.slot = { kind: "waiting" };
      return fail(
        503,
        "discord-mcp is holding too many uploaded files right now. Send or let pending uploads expire, then retry this upload.",
      );
    }
    upload.slot = { kind: "ready", bytes: body.value };
    return Result.ok({
      uploadId: id,
      filename: upload.filename,
      size: body.value.byteLength,
      expiresAt: new Date(upload.expiresAt).toISOString(),
    });
  };

  /** The received file of an upload this account created. */
  const file = (owner: DiscordAccountKey, id: string) => {
    sweep();
    const upload = uploads.get(id);
    if (upload === undefined || !sameOwner(upload.owner, owner)) return missing(id);
    if (upload.slot.kind !== "ready")
      return fail(
        409,
        `Upload ${id} has no file yet. PUT the file to its uploadUrl with the x-upload-token header, then send again. Nothing was sent.`,
      );
    return Result.ok({ filename: upload.filename, bytes: upload.slot.bytes });
  };

  /** Removes uploads after a message carrying them was sent. */
  const release = (owner: DiscordAccountKey, ids: readonly string[]) => {
    for (const id of ids) {
      const upload = uploads.get(id);
      if (upload !== undefined && sameOwner(upload.owner, owner)) uploads.delete(id);
    }
  };

  return { begin, receive, file, release } as const;
};

/** Reads a request body up to `maxBytes`, refusing larger bodies without buffering them. */
const readBody = async (
  request: Request,
  maxBytes: number,
): Promise<Result<Uint8Array<ArrayBuffer>, AttachmentUploadError>> => {
  const tooLarge = () =>
    fail(
      413,
      `The file is larger than discord-mcp's ${DiscordAttachment.mib(maxBytes)} upload limit. ${DiscordAttachment.DISCORD_LIMITS}`,
    );
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();
  if (request.body === null) return fail(411, "The request has no body. PUT the file's bytes as the request body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const chunk = await Result.tryPromise({
      try: () => reader.read(),
      catch: () =>
        new AttachmentUploadError({ status: 400, message: "The upload was interrupted before it finished. Retry it." }),
    });
    if (chunk.isErr()) return chunk;
    if (chunk.value.done) break;
    size += chunk.value.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return tooLarge();
    }
    chunks.push(chunk.value.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return Result.ok(bytes);
};

export type AttachmentUploads = ReturnType<typeof create>;
export const AttachmentUploads = {
  create,
  readBody,
  defaults: {
    ttlMs: 15 * 60_000,
    maxBytes: DiscordAttachment.MAX_UPLOAD_BYTES,
    maxPerOwner: 10,
    maxHeldBytes: 200 * 1024 * 1024,
  },
} as const;
