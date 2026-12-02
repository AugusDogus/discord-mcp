import { Result } from "better-result";
import { z } from "zod";
import { DiscordApiSchema } from "./api-schema";
import { DiscordRest } from "./rest";

export type DiscordGuild = z.infer<typeof DiscordApiSchema.guild>;

const list = async (rest: DiscordRest) => {
  const guilds: DiscordGuild[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ limit: "200" });
    if (after) query.set("after", after);
    const page = await rest.request("list guilds", "/users/@me/guilds", z.array(DiscordApiSchema.guild), { query });
    if (page.isErr()) return Result.err(page.error);
    if (page.value.some((guild) => seen.has(guild.id)))
      return Result.err(DiscordRest.error("list guilds", null, "Discord repeated a guild page. Try again later."));
    for (const guild of page.value) {
      seen.add(guild.id);
      guilds.push(guild);
    }
    if (page.value.length < 200) return Result.ok(guilds);
    after = page.value.at(-1)?.id;
  }
};

const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;

/**
 * The account's effective standing in a guild. Owners hold every permission and
 * Administrator implies Manage Server, so `administrator` and `manageGuild` are
 * effective, not raw bits. `permissions` is Discord's decimal bitfield, or null
 * when Discord omitted it.
 */
export type GuildAccess = {
  readonly permissions: string | null;
  readonly owner: boolean;
  readonly administrator: boolean;
  readonly manageGuild: boolean;
  /** Discord lets only the owner and Administrator members change Web Presence. */
  readonly canChangeWebPresence: boolean;
};
const access = (guild: DiscordGuild, userId: string): GuildAccess => {
  const bits = guild.permissions === undefined ? 0n : BigInt(guild.permissions);
  const owner = guild.owner === true || guild.owner_id === userId;
  const administrator = owner || (bits & ADMINISTRATOR) !== 0n;
  return {
    permissions: guild.permissions ?? null,
    owner,
    administrator,
    manageGuild: administrator || (bits & MANAGE_GUILD) !== 0n,
    canChangeWebPresence: administrator,
  };
};

/**
 * Guild-level Web Presence state as the Discord client derives it for every
 * member: a feature is on unless the guild carries its `SWP_*_DISABLED` feature.
 * Null when the guild is not Discoverable, since neither feature applies then.
 */
const webFeatures = (features: readonly string[]) =>
  features.includes("DISCOVERABLE")
    ? {
        channelSummariesEnabled: !features.includes("SWP_CHANNEL_SUMMARIES_DISABLED"),
        channelMessagesEnabled: !features.includes("SWP_CHANNEL_MESSAGES_DISABLED"),
      }
    : null;

const summarize = (guild: DiscordGuild, userId: string) => {
  const features = guild.features ?? [];
  const web = webFeatures(features);
  return {
    id: guild.id,
    name: guild.name,
    icon: guild.icon ?? null,
    features,
    ...access(guild, userId),
    discoverable: web !== null,
    webPresence: web,
  };
};
export type GuildSummary = ReturnType<typeof summarize>;

export const DiscordGuilds = { list, access, webFeatures, summarize } as const;
