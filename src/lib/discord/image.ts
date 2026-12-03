import { Result, TaggedError } from "better-result";

/**
 * Images for app icons and bot avatars or banners. Discord takes them as
 * `data:` URLs; the type is read from the file's own bytes, not its name.
 */
export class ImageError extends TaggedError("ImageError")<{ message: string }> {}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  signature.every((value, index) => bytes[offset + index] === value);

const contentType = (bytes: Uint8Array): string | null => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
};

const dataUrl = (bytes: Uint8Array, field: string): Result<string, ImageError> => {
  const type = contentType(bytes);
  return type === null
    ? Result.err(new ImageError({ message: `The ${field} is not a PNG, JPEG, GIF or WebP image. Nothing was changed.` }))
    : Result.ok(`data:${type};base64,${Buffer.from(bytes).toString("base64")}`);
};

export const DiscordImage = { contentType, dataUrl } as const;
