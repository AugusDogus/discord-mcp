import type { Result } from "better-result";
import type { z } from "zod";
import type { DiscordApiSchema } from "./api-schema";
import type { DiscordApiError } from "./rest";

/** One guild folder as the client keeps it; single guilds outside a folder have no id. */
export type MemoryFolder = { readonly id: string | null; readonly name: string | null; readonly color: number | null; readonly guildIds: readonly string[] };
/** The parts of the account's preloaded user settings the tools use, from the client's memory. */
export type SettingsSnapshot = {
  readonly dataVersion: number;
  readonly folders: readonly MemoryFolder[];
  /** `privacy.swp_message_promotion_opted_out`, or null when never set. */
  readonly swpOptedOut: boolean | null;
};

/**
 * What the Discord client already holds in memory, which its UI reads without
 * a request: the account's guilds, a guild's channels and roles, and its
 * settings. Tools read these instead of asking Discord for them.
 */
export type DiscordMemory = {
  readonly guilds: (operation: string) => Promise<Result<z.infer<typeof DiscordApiSchema.guild>[], DiscordApiError>>;
  readonly guildChannels: (operation: string, guildId: string) => Promise<Result<z.infer<typeof DiscordApiSchema.channel>[], DiscordApiError>>;
  /** A guild's roles in the API's shape. */
  readonly roles: (operation: string, guildId: string) => Promise<Result<unknown[], DiscordApiError>>;
  readonly settings: (operation: string) => Promise<Result<SettingsSnapshot, DiscordApiError>>;
};
