import { Result } from "better-result";
import { z } from "zod";
import { DiscordApiSchema as Api } from "./api-schema";
import { DiscordRest, type DiscordApiError } from "./rest";

/**
 * Forum and media channels (types 15 and 16): channels whose messages live in
 * posts, each a thread with a title and optional tags. The client lists posts
 * with its thread search, which covers active and archived posts.
 */

type Channel = z.infer<typeof Api.channel>;
export type ForumTag = { readonly id: string; readonly name: string; readonly emoji: string | null; readonly moderated: boolean };
export type Forum = {
  readonly id: string;
  readonly guildId: string;
  readonly name: string | null;
  readonly kind: "forum" | "media";
  /** The forum's REQUIRE_TAG flag: every post needs at least one tag. */
  readonly requiresTag: boolean;
  readonly availableTags: readonly ForumTag[];
  readonly defaultAutoArchiveMinutes: number;
};
export type ForumPostQuery = {
  /** Only active (false) or only archived (true) posts; undefined lists both. */
  readonly archived?: boolean;
  readonly tagIds: readonly string[];
  readonly sortBy: "last_activity" | "created";
  readonly sortOrder: "asc" | "desc";
  readonly limit: number;
  readonly offset: number;
};
export type UploadedFile = { readonly filename: string; readonly uploadedFilename: string };

const FORUM = 15;
const MEDIA = 16;
const PINNED = 1 << 1;
const REQUIRE_TAG = 1 << 4;
/** Discord allows up to 5 tags on one post. */
const MAX_TAGS = 5;
const DISCORD_EPOCH = 1_420_070_400_000n;

/** When Discord made a snowflake. */
const snowflakeTime = (id: string) => new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH)).toISOString();

const tagOf = (tag: NonNullable<Channel["available_tags"]>[number]): ForumTag => ({
  id: tag.id,
  name: tag.name,
  emoji: tag.emoji_id ? `${tag.emoji_name ?? ""}:${tag.emoji_id}` : (tag.emoji_name ?? null),
  moderated: tag.moderated ?? false,
});

const channelKinds: Readonly<Record<number, string>> = {
  0: "text",
  1: "DM",
  2: "voice",
  3: "group DM",
  4: "category",
  5: "announcement",
  10: "announcement thread",
  11: "thread",
  12: "private thread",
  13: "stage",
};

/** The channel as a forum, or an error naming what it is instead. */
const fromChannel = (operation: string, channel: Channel): Result<Forum, DiscordApiError> => {
  if ((channel.type !== FORUM && channel.type !== MEDIA) || channel.guild_id === undefined) {
    const kind = channelKinds[channel.type] ?? `type ${channel.type}`;
    const hint = [10, 11, 12].includes(channel.type)
      ? " It is already a post or thread: read it with discord_fetch_messages."
      : " Find the server's forums (type 15) with discord_list_guild_channels.";
    return Result.err(DiscordRest.error(operation, null, `Channel ${channel.id} is a ${kind} channel, not a forum.${hint} Nothing was changed.`));
  }
  return Result.ok({
    id: channel.id,
    guildId: channel.guild_id,
    name: channel.name ?? null,
    kind: channel.type === FORUM ? "forum" : "media",
    requiresTag: ((channel.flags ?? 0) & REQUIRE_TAG) !== 0,
    availableTags: (channel.available_tags ?? []).map(tagOf),
    defaultAutoArchiveMinutes: channel.default_auto_archive_duration ?? 4320,
  });
};

const tagList = (forum: Forum) =>
  forum.availableTags.length === 0
    ? "This forum has no tags."
    : `Available tags: ${forum.availableTags.map((tag) => `${tag.name} (${tag.id}${tag.moderated ? ", moderators only" : ""})`).join(", ")}.`;

/** Checks requested tags against the forum's, before anything is uploaded or posted. */
const checkTags = (forum: Forum, tagIds: readonly string[]): Result<string[], DiscordApiError> => {
  const unique = [...new Set(tagIds)];
  const fail = (message: string) => Result.err(DiscordRest.error("create forum post", null, `${message} ${tagList(forum)} Nothing was posted.`));
  if (unique.length > MAX_TAGS) return fail(`A post can have at most ${MAX_TAGS} tags; ${unique.length} were given.`);
  const unknown = unique.filter((id) => !forum.availableTags.some((tag) => tag.id === id));
  if (unknown.length > 0) return fail(`Tag ${unknown.join(", ")} is not one of this forum's tags.`);
  if (forum.requiresTag && unique.length === 0) return fail("This forum requires at least one tag on every post; pass tagIds.");
  return Result.ok(unique);
};

/** The thread search query for a page of posts, newest activity first by default. */
const searchQuery = (query: ForumPostQuery) => {
  const params = new URLSearchParams();
  if (query.archived !== undefined) params.set("archived", String(query.archived));
  params.set("sort_by", query.sortBy === "created" ? "creation_time" : "last_message_time");
  params.set("sort_order", query.sortOrder);
  params.set("limit", String(query.limit));
  params.set("offset", String(query.offset));
  for (const id of query.tagIds) params.append("tag", id);
  if (query.tagIds.length > 0) params.set("tag_setting", "match_some");
  return params;
};

/** Discord answers 202 with `retry_after` while it is still indexing a forum's posts. */
const searchResponse = z.union([
  z.object({
    threads: z.array(Api.channel),
    has_more: z.boolean().optional(),
    total_results: z.number().int().optional(),
    first_messages: z.array(Api.message).optional(),
  }),
  z.object({ retry_after: z.number() }),
]);

const postOf = (forum: Forum, thread: Channel, first: z.infer<typeof Api.message> | undefined) => {
  const stamp = thread.thread_metadata?.create_timestamp;
  // Discord writes "+00:00" with microseconds; report every time as ISO in UTC.
  const createdAt = stamp ? new Date(stamp).toISOString() : snowflakeTime(thread.id);
  return {
    threadId: thread.id,
    title: thread.name ?? "",
    url: `https://discord.com/channels/${forum.guildId}/${thread.id}`,
    author: first
      ? { id: first.author.id, username: first.author.username, globalName: first.author.global_name ?? null }
      : thread.owner_id
        ? { id: thread.owner_id, username: null, globalName: null }
        : null,
    createdAt,
    lastActivityAt: thread.last_message_id ? snowflakeTime(thread.last_message_id) : createdAt,
    messageCount: thread.message_count ?? null,
    appliedTags: (thread.applied_tags ?? []).map((id) => {
      const tag = forum.availableTags.find((item) => item.id === id);
      return { id, name: tag?.name ?? null };
    }),
    archived: thread.thread_metadata?.archived ?? false,
    locked: thread.thread_metadata?.locked ?? false,
    pinned: ((thread.flags ?? 0) & PINNED) !== 0,
  };
};

/** A page of posts, or an error while Discord indexes the forum. */
const page = (
  forum: Forum,
  response: z.infer<typeof searchResponse>,
  offset: number,
): Result<ReturnType<typeof pageOf>, DiscordApiError> =>
  "retry_after" in response
    ? Result.err(
        DiscordRest.error(
          "list forum posts",
          202,
          `Discord is still indexing this forum's posts. Retry in ${Math.ceil(response.retry_after)} seconds. Nothing was changed.`,
        ),
      )
    : Result.ok(pageOf(forum, response, offset));
const pageOf = (forum: Forum, response: Exclude<z.infer<typeof searchResponse>, { retry_after: number }>, offset: number) => {
  const firsts = new Map((response.first_messages ?? []).map((message) => [message.channel_id, message]));
  const hasMore = response.has_more ?? false;
  return {
    forum: { id: forum.id, guildId: forum.guildId, name: forum.name, kind: forum.kind, requiresTag: forum.requiresTag, availableTags: forum.availableTags },
    total: response.total_results ?? null,
    hasMore,
    nextOffset: hasMore ? offset + response.threads.length : null,
    posts: response.threads.map((thread) => postOf(forum, thread, firsts.get(thread.id))),
  };
};

/** The body of the client's forum post request: the thread and its opening message. */
const createBody = (
  forum: Forum,
  input: { title: string; content: string; tagIds: readonly string[]; allowedMentions: unknown },
  uploaded: readonly UploadedFile[],
) => ({
  name: input.title,
  auto_archive_duration: forum.defaultAutoArchiveMinutes,
  applied_tags: input.tagIds,
  message: {
    content: input.content,
    ...(input.allowedMentions === null ? {} : { allowed_mentions: input.allowedMentions }),
    ...(uploaded.length > 0
      ? { attachments: uploaded.map((file, index) => ({ id: String(index), filename: file.filename, uploaded_filename: file.uploadedFilename })) }
      : {}),
  },
});

/** The created post: Discord returns the thread, with its opening message when it includes one. */
const created = (forum: Forum) =>
  Api.channel.extend({ message: Api.message.optional() }).transform((thread) => ({
    threadId: thread.id,
    title: thread.name ?? "",
    url: `https://discord.com/channels/${forum.guildId}/${thread.id}`,
    appliedTags: (thread.applied_tags ?? []).map((id) => ({ id, name: forum.availableTags.find((tag) => tag.id === id)?.name ?? null })),
    message: thread.message ? Api.serializeMessage({ ...thread.message, guild_id: thread.message.guild_id ?? forum.guildId }) : null,
  }));

const uploadedFiles = z.array(z.object({ filename: z.string(), uploadedFilename: z.string().min(1) }));

export const DiscordForum = { fromChannel, checkTags, searchQuery, searchResponse, page, createBody, created, uploadedFiles, snowflakeTime } as const;
