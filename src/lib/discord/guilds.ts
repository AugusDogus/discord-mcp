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
  const standing = access(guild, userId);
  return {
    id: guild.id,
    name: guild.name,
    icon: guild.icon ?? null,
    features,
    ...standing,
    discoverable: web !== null,
    /**
     * The Discord client shows the Web Presence settings (inside Server Settings'
     * Discovery landing page) only to members with Manage Server in a
     * Discoverable guild, and fetches them only then.
     */
    canChangeWebPresence: web !== null && standing.manageGuild,
    webPresence: web,
  };
};
export type GuildSummary = ReturnType<typeof summarize>;

/**
 * Looks the guild up in the account's own guild list and refuses, without any
 * further request, when the client would not show its Web Presence settings:
 * the account is not in it, it is not Discoverable, or it lacks Manage Server.
 */
const webPresenceTarget = async (rest: DiscordRest, guildId: string, userId: string, operation: string) => {
  const guilds = await list(rest);
  if (guilds.isErr()) return guilds;
  const found = guilds.value.find((guild) => guild.id === guildId);
  const refuse = (reason: string) =>
    Result.err(DiscordRest.error(operation, null, `${reason} Discord's client would not show its Web Presence settings, so no Web Presence request was sent. Nothing was changed.`));
  if (found === undefined) return refuse(`This account is not a member of guild ${guildId}; check the ID with discord_list_guilds.`);
  const guild = summarize(found, userId);
  if (!guild.discoverable)
    return refuse(`Guild ${guild.name} (${guildId}) is not Discoverable, so Channel Summaries and Channel Messages on the web do not apply to it.`);
  if (!guild.canChangeWebPresence)
    return refuse(`This account lacks the Manage Server permission in ${guild.name} (${guildId}).`);
  return Result.ok(guild);
};

export const DiscordGuilds = { list, access, webFeatures, summarize, webPresenceTarget } as const;
