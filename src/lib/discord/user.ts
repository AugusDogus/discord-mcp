import { z } from "zod";

/** The logged-in Discord account as discord-mcp stores and shows it. */
export type DiscordUser = {
  readonly id: string;
  readonly username: string;
  readonly globalName: string | null;
  /** "0" for accounts on the new username system. */
  readonly discriminator: string;
  /** Avatar hash, or null for Discord's default avatar. */
  readonly avatar: string | null;
};

const snowflake = z.string().regex(/^\d{1,20}$/);

/** GET /users/@me (only the fields discord-mcp keeps). */
const ApiSchema = z.object({
  id: snowflake,
  username: z.string().min(1),
  global_name: z.string().nullable().optional(),
  discriminator: z.string().default("0"),
  avatar: z.string().nullable().optional(),
});

/** The stored JSON form (DataBox `profile_enc`). */
const StoredSchema = z.object({
  id: snowflake,
  username: z.string(),
  globalName: z.string().nullable(),
  discriminator: z.string(),
  avatar: z.string().nullable(),
});

const fromApi = (value: unknown): DiscordUser | null => {
  const parsed = ApiSchema.safeParse(value);
  if (!parsed.success) return null;
  const { id, username, global_name, discriminator, avatar } = parsed.data;
  return { id, username, globalName: global_name ?? null, discriminator, avatar: avatar ?? null };
};

const CDN = "https://cdn.discordapp.com";

/** The avatar image URL, or the default avatar Discord shows for this account. */
const avatarUrl = (user: DiscordUser, size = 128): string => {
  if (user.avatar !== null) {
    const extension = user.avatar.startsWith("a_") ? "gif" : "png";
    return `${CDN}/avatars/${user.id}/${encodeURIComponent(user.avatar)}.${extension}?size=${size}`;
  }
  const legacy = Number.parseInt(user.discriminator, 10);
  const index = Number.isFinite(legacy) && legacy !== 0 ? legacy % 5 : Number((BigInt(user.id) >> 22n) % 6n);
  return `${CDN}/embed/avatars/${index}.png`;
};

/** The name Discord shows: display name, else username. */
const displayName = (user: DiscordUser): string => user.globalName ?? user.username;

/** `@username`, or `username#1234` for legacy accounts. */
const handle = (user: DiscordUser): string =>
  user.discriminator === "0" || user.discriminator === "" ? `@${user.username}` : `${user.username}#${user.discriminator}`;

/**
 * The account a user token belongs to, from the token alone: its first part
 * is the user ID in base64. The name stays the ID until the account's Discord
 * client reports the real profile.
 */
const fromToken = (token: string): DiscordUser | null => {
  const first = token.split(".")[0] ?? "";
  const decoded = Buffer.from(first.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  return snowflake.safeParse(decoded).success && first !== ""
    ? { id: decoded, username: decoded, globalName: null, discriminator: "0", avatar: null }
    : null;
};

export const DiscordUser = {
  fromApi,
  fromToken,
  ApiSchema,
  StoredSchema,
  avatarUrl,
  displayName,
  handle,
} as const;
