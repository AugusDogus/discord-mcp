import { Result } from "better-result";
import * as z from "zod/v4";
import { DiscordAttachment } from "@/lib/discord/attachment";
import { DiscordImage } from "@/lib/discord/image";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { OAuthContext } from "@/lib/oauth/context";
import type { DiscordMcpContext } from "./context";
import { ToolRunner } from "./tool-runner";

/** Files agents upload with discord_create_attachment_upload, shared by tools that take files or images. */
const store = (ctx: DiscordMcpContext) => ctx.uploads?.store ?? DiscordRuntime.uploads();
const origin = (ctx: DiscordMcpContext) => ctx.uploads?.origin ?? OAuthContext.originFromEnv().origin;

const uploadId = z
  .string()
  .regex(/^up_[A-Za-z0-9_-]{22}$/)
  .describe("ID from discord_create_attachment_upload, after its file was PUT to the upload URL");

/** A file to attach: uploaded beforehand, or inline base64. */
const attachment = z.union([
  z.strictObject({ uploadId }),
  z.strictObject({
    filename: DiscordAttachment.filename.describe("Name shown in Discord; its extension selects the preview, e.g. clip.mp4"),
    data: z
      .string()
      .min(1)
      .max(DiscordAttachment.MAX_INLINE_TEXT)
      .describe(
        `The file's bytes as standard or URL-safe base64. Inline files may total ${DiscordAttachment.mib(DiscordAttachment.MAX_INLINE_BYTES)} per message`,
      ),
  }),
]);
type AttachmentInput = z.infer<typeof attachment>;

/** The files for attachment inputs, from this connection's uploads or inline data. */
const files = (ctx: DiscordMcpContext, inputs: readonly AttachmentInput[]) => {
  const owner = ToolRunner.accountOf(ctx);
  return DiscordAttachment.resolve(inputs, (id) => store(ctx).file(owner, id));
};
/** Removes uploads once Discord accepted the message or post that carried them. */
const release = (ctx: DiscordMcpContext, inputs: readonly AttachmentInput[]) =>
  store(ctx).release(
    ToolRunner.accountOf(ctx),
    inputs.flatMap((item) => ("uploadId" in item ? [item.uploadId] : [])),
  );

/** A PNG, JPEG, GIF or WebP image: uploaded beforehand, or inline base64. `null` removes the image. */
const image = z
  .union([
    z.strictObject({ uploadId }),
    z.strictObject({
      data: z
        .string()
        .min(1)
        .max(DiscordAttachment.MAX_INLINE_TEXT)
        .describe("The image's bytes as standard or URL-safe base64, or a data: URL"),
    }),
  ])
  .nullable();
type ImageInput = z.infer<typeof image>;

/**
 * Turns an image input into the `data:` URL Discord takes. `undefined` stays
 * undefined (no change) and `null` stays null (remove).
 */
const imageData = (
  ctx: DiscordMcpContext,
  field: string,
  input: ImageInput | undefined,
): Result<string | null | undefined, { readonly message: string }> => {
  if (input === undefined || input === null) return Result.ok(input);
  const owner = ToolRunner.accountOf(ctx);
  const files = DiscordAttachment.resolve(["uploadId" in input ? input : { filename: field, data: input.data }], (id) =>
    store(ctx).file(owner, id),
  );
  if (files.isErr()) return files;
  const [file] = files.value;
  return file === undefined ? Result.ok(undefined) : DiscordImage.dataUrl(file.bytes, field);
};

/** Upload IDs used by image inputs, to release once Discord accepted them. */
const uploadIds = (inputs: readonly (ImageInput | undefined)[]) =>
  inputs.flatMap((input) => (input !== undefined && input !== null && "uploadId" in input ? [input.uploadId] : []));

export const ToolUploads = { store, origin, uploadId, attachment, files, release, image, imageData, uploadIds } as const;
