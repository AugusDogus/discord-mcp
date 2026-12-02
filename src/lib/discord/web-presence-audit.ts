import { Result } from "better-result";
import { DiscordGuildWebPresence } from "./guild-web-presence";
import { DiscordGuilds, type GuildSummary } from "./guilds";
import type { DiscordRest } from "./rest";
import { DiscordUserWebPresence } from "./user-web-presence";

type Counts = ReturnType<typeof DiscordGuildWebPresence.counts>;
type FeatureFlags = NonNullable<GuildSummary["webPresence"]>;

/**
 * Where an audited guild's Web Presence state came from:
 * - `not_discoverable`: neither feature applies.
 * - `settings`: the admin settings endpoint, with included channel counts.
 * - `guild_features`: the guild's `SWP_*_DISABLED` features, readable by any member.
 * - `settings_unreadable`: the account may administer the guild, but the settings
 *   read failed; the guild features are reported instead, with the error.
 */
export type AuditedWebPresence =
  | { readonly source: "not_discoverable" }
  | ({ readonly source: "settings" } & Counts)
  | ({ readonly source: "guild_features" } & FeatureFlags)
  | ({ readonly source: "settings_unreadable"; readonly error: string } & FeatureFlags);

type AuditedGuild = Pick<GuildSummary, "id" | "name" | "discoverable" | "owner" | "administrator" | "canChangeWebPresence"> & {
  readonly webPresence: AuditedWebPresence;
};

const enabled = (state: AuditedWebPresence, feature: "channelSummaries" | "channelMessages") => {
  switch (state.source) {
    case "not_discoverable":
      return false;
    case "settings":
      return state[feature].enabled;
    case "guild_features":
    case "settings_unreadable":
      return feature === "channelSummaries" ? state.channelSummariesEnabled : state.channelMessagesEnabled;
  }
};

/**
 * Read-only: lists guilds, reads the member setting, and reads admin settings
 * only for Discoverable guilds the account can administer, one request each.
 * Per-guild failures are reported in place so one guild cannot hide the rest.
 */
const run = async (rest: DiscordRest, userId: string) => {
  const guilds = await DiscordGuilds.list(rest);
  if (guilds.isErr()) return guilds;
  const member = await DiscordUserWebPresence.get(rest);
  // A rejected login fails every later request; report it once instead of per guild.
  if (member.isErr() && member.error.status === 401) return member;
  const audited: AuditedGuild[] = [];
  for (const guild of guilds.value.map((item) => DiscordGuilds.summarize(item, userId))) {
    let webPresence: AuditedWebPresence;
    if (guild.webPresence === null) webPresence = { source: "not_discoverable" };
    else if (!guild.canChangeWebPresence) webPresence = { source: "guild_features", ...guild.webPresence };
    else {
      const content = await DiscordGuildWebPresence.fetchContent(rest, guild.id);
      if (content.isErr() && content.error.status === 401) return content;
      webPresence = content.isErr()
        ? { source: "settings_unreadable", error: content.error.message, ...guild.webPresence }
        : { source: "settings", ...DiscordGuildWebPresence.counts(content.value) };
    }
    audited.push({
      id: guild.id,
      name: guild.name,
      discoverable: guild.discoverable,
      owner: guild.owner,
      administrator: guild.administrator,
      canChangeWebPresence: guild.canChangeWebPresence,
      webPresence,
    });
  }
  const on = (feature: "channelSummaries" | "channelMessages") =>
    audited
      .filter((guild) => enabled(guild.webPresence, feature))
      .map((guild) => ({ id: guild.id, name: guild.name, canChangeWebPresence: guild.canChangeWebPresence }));
  return Result.ok({
    summary: {
      guildCount: audited.length,
      discoverableCount: audited.filter((guild) => guild.discoverable).length,
      administrableDiscoverableCount: audited.filter((guild) => guild.discoverable && guild.canChangeWebPresence).length,
      channelMessagesOn: on("channelMessages"),
      channelSummariesOn: on("channelSummaries"),
    },
    memberSetting: member.isErr() ? { source: "unreadable" as const, error: member.error.message } : member.value,
    guilds: audited,
  });
};

export const DiscordWebPresenceAudit = { run } as const;
