import { Result } from "better-result";
import { z } from "zod";
import { DiscordApiSchema as Api } from "./api-schema";
import type { DiscordMemory } from "./memory";
import { DiscordRest, type DiscordApiError } from "./rest";

/**
 * A guild's Web Presence settings (Server Settings > Community > Web Presence),
 * read and written through `/guilds/{id}/discoverable-content`, the endpoint the
 * Discord web client's settings page uses. Its body holds one entry per feature:
 * `{ enabled, channels: [{ channel_id, eligible, included }] }`. The client
 * PATCHes only what changed: `enabled` when toggled, and `channels` entries
 * `{ channel_id, included }` for eligible channels whose inclusion changed.
 */
const featureSchema = z.object({
  enabled: z.boolean(),
  channels: z.array(z.object({ channel_id: Api.id, eligible: z.boolean(), included: z.boolean() })),
});
const contentSchema = z.object({ channel_summaries: featureSchema, channel_messages: featureSchema });
type Feature = z.infer<typeof featureSchema>;
type Content = z.infer<typeof contentSchema>;

/** Input and output use camelCase names; Discord's keys are snake_case. */
const FEATURES = [
  { name: "channelSummaries", key: "channel_summaries", title: "Channel Summaries on the web" },
  { name: "channelMessages", key: "channel_messages", title: "Channel Messages on the web" },
] as const;
type FeatureName = (typeof FEATURES)[number]["name"];
type FeatureKey = (typeof FEATURES)[number]["key"];

export type WebPresenceFeatureChange = {
  readonly enabled?: boolean;
  readonly includeChannelIds?: readonly string[];
  readonly excludeChannelIds?: readonly string[];
};
export type WebPresenceChange = Partial<Record<FeatureName, WebPresenceFeatureChange>>;
type Patch = Partial<Record<FeatureKey, { enabled?: boolean; channels?: { channel_id: string; included: boolean }[] }>>;

type ChannelNames = ReadonlyMap<string, string | null>;
const named = (names: ChannelNames) => (id: string) => ({ id, name: names.get(id) ?? null });

const serializeFeature = (feature: Feature, names: ChannelNames) => {
  const name = named(names);
  const eligible = feature.channels.filter((channel) => channel.eligible);
  return {
    enabled: feature.enabled,
    /** Eligible channels whose content may appear on the web while the feature is enabled. */
    includedChannels: eligible.filter((channel) => channel.included).map((channel) => name(channel.channel_id)),
    /** Eligible channels an admin left out. */
    excludedChannels: eligible.filter((channel) => !channel.included).map((channel) => name(channel.channel_id)),
    /** Channels Discord will not publish, for example private or NSFW channels. */
    ineligibleChannels: feature.channels.filter((channel) => !channel.eligible).map((channel) => name(channel.channel_id)),
  };
};
const serialize = (guildId: string, content: Content, names: ChannelNames) => ({
  guildId,
  channelSummaries: serializeFeature(content.channel_summaries, names),
  channelMessages: serializeFeature(content.channel_messages, names),
});
export type GuildWebPresence = ReturnType<typeof serialize>;

/** Replaces the generic 403/404 hints with what they mean for this endpoint. */
const explain = (guildId: string, error: DiscordApiError, changed: boolean): DiscordApiError => {
  const state = changed
    ? "A write may have reached Discord; read the settings again before retrying."
    : "Nothing was changed.";
  if (error.status === 403)
    return DiscordRest.error(
      error.operation,
      403,
      `Discord refused access to the Web Presence settings of guild ${guildId} (HTTP 403). The account has Manage Server, which is all the Discord client checks before showing these settings, but Discord's help says only the owner and Administrator members can change them, and the server enforces its own rule. ${state}`,
    );
  if (error.status === 404)
    return DiscordRest.error(
      error.operation,
      404,
      `Discord has no Web Presence settings for guild ${guildId} (HTTP 404). The guild is Discoverable and the account has Manage Server, so Discord has most likely not rolled the Web Presence settings out to this guild yet. ${state}`,
    );
  return error;
};

const fetchContent = async (rest: DiscordRest, guildId: string) => {
  const content = await rest.request(
    "read guild Web Presence",
    `/guilds/${guildId}/discoverable-content`,
    contentSchema,
  );
  return content.isErr() ? Result.err(explain(guildId, content.error, false)) : content;
};
/** Channel names from the client's memory; the settings page shows them without a request. */
const channelNames = async (memory: DiscordMemory, guildId: string) => {
  const channels = await memory.guildChannels("name Web Presence channels", guildId);
  if (channels.isErr()) return channels;
  return Result.ok(new Map(channels.value.map((channel) => [channel.id, channel.name ?? null])));
};

/** Current settings with channel names, plus the raw content a change is planned against. */
const read = async (rest: DiscordRest, memory: DiscordMemory, guildId: string) => {
  const content = await fetchContent(rest, guildId);
  if (content.isErr()) return content;
  const names = await channelNames(memory, guildId);
  if (names.isErr()) return names;
  return Result.ok({ content: content.value, names: names.value });
};
const get = async (rest: DiscordRest, memory: DiscordMemory, guildId: string) => {
  const current = await read(rest, memory, guildId);
  return current.isErr() ? current : Result.ok(serialize(guildId, current.value.content, current.value.names));
};

const failure = (message: string) => DiscordRest.error("plan guild Web Presence change", null, message);

/**
 * Validates a requested change against the current settings and builds the
 * minimal PATCH body, as the client does. Channels must be listed for the
 * feature and eligible; Discord decides eligibility.
 */
const plan = (guildId: string, content: Content, names: ChannelNames, change: WebPresenceChange) => {
  const name = named(names);
  const patch: Patch = {};
  const changes = [];
  for (const { name: feature, key, title } of FEATURES) {
    const requested = change[feature];
    if (requested === undefined) continue;
    const current = content[key];
    const include = new Set(requested.includeChannelIds ?? []);
    const exclude = new Set(requested.excludeChannelIds ?? []);
    const byId = new Map(current.channels.map((channel) => [channel.channel_id, channel]));
    for (const id of [...include, ...exclude]) {
      if (include.has(id) && exclude.has(id))
        return Result.err(failure(`Channel ${id} is in both includeChannelIds and excludeChannelIds for ${feature}. Nothing was changed.`));
      const channel = byId.get(id);
      if (channel === undefined)
        return Result.err(
          failure(
            `Channel ${id} is not in guild ${guildId}'s ${title} channel list. Call discord_get_guild_web_presence to see its channels. Nothing was changed.`,
          ),
        );
      if (!channel.eligible)
        return Result.err(
          failure(
            `Channel ${id} is not eligible for ${title}; Discord only publishes public text, announcement and forum channels. Nothing was changed.`,
          ),
        );
    }
    const channels = current.channels
      .filter((channel) => (include.has(channel.channel_id) && !channel.included) || (exclude.has(channel.channel_id) && channel.included))
      .map((channel) => ({ channel_id: channel.channel_id, included: include.has(channel.channel_id) }));
    const enabled = requested.enabled !== undefined && requested.enabled !== current.enabled ? requested.enabled : undefined;
    if (enabled === undefined && channels.length === 0) continue;
    patch[key] = { ...(enabled === undefined ? {} : { enabled }), ...(channels.length ? { channels } : {}) };
    changes.push({
      feature,
      title,
      enabled: enabled === undefined ? null : { from: current.enabled, to: enabled },
      include: channels.filter((channel) => channel.included).map((channel) => name(channel.channel_id)),
      exclude: channels.filter((channel) => !channel.included).map((channel) => name(channel.channel_id)),
    });
  }
  return Result.ok({ patch, changes });
};
/** PATCHes the planned body and returns Discord's resulting settings. */
const apply = async (rest: DiscordRest, guildId: string, patch: Patch, names: ChannelNames) => {
  const updated = await rest.request(
    "update guild Web Presence",
    `/guilds/${guildId}/discoverable-content`,
    contentSchema,
    { method: "PATCH", body: patch },
  );
  return updated.isErr()
    ? Result.err(explain(guildId, updated.error, true))
    : Result.ok(serialize(guildId, updated.value, names));
};

/** Feature-level state with channel counts, for audits that skip channel names. */
const counts = (content: Content) => {
  const count = (feature: Feature) => ({
    enabled: feature.enabled,
    includedChannelCount: feature.channels.filter((channel) => channel.eligible && channel.included).length,
    eligibleChannelCount: feature.channels.filter((channel) => channel.eligible).length,
  });
  return { channelSummaries: count(content.channel_summaries), channelMessages: count(content.channel_messages) };
};

export const DiscordGuildWebPresence = { fetchContent, read, get, plan, apply, counts, serialize } as const;
