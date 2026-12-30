import { Result } from "better-result";
import { z } from "zod";
import type { DiscordCredentials } from "./account-store";
import { DiscordApiSchema as Api } from "./api-schema";
import { DiscordApplications, type ApplicationUpdate, type Authorization, type BotUpdate } from "./applications";
import { DiscordAttachment } from "./attachment";
import { DiscordForum, type ForumPostQuery } from "./forum";
import { DiscordGuildLayout, type GuildFolderInput } from "./guild-layout";
import { DiscordGuildWebPresence, type WebPresenceChange } from "./guild-web-presence";
import { DiscordGuilds } from "./guilds";
import { DiscordInteractions } from "./interactions";
import type { DiscordMemory } from "./memory";
import type { MfaInput } from "./mfa";
import { DiscordPoll, type PollInput } from "./poll";
import type { SessionProvider } from "./session-provider";
import { DiscordRest, type DiscordApiError } from "./rest";
import { DiscordRoles, type RoleUpdate } from "./roles";

/** Where to search: one channel or DM, or a whole guild. */
export type SearchScope = { readonly kind: "channel"; readonly channelId: string } | { readonly kind: "guild"; readonly guildId: string };
import { DiscordUserWebPresence } from "./user-web-presence";
import { DiscordWebPresenceAudit } from "./web-presence-audit";

export type MessageSearch = {
  content?: string;
  authorIds?: string[];
  mentionIds?: string[];
  has?: string[];
  maxId?: string;
  minId?: string;
  pinned?: boolean;
  includeNsfw?: boolean;
  offset?: number;
  limit?: number;
  sortOrder?: "asc" | "desc";
};
export type CreatePoll = PollInput & { readonly content?: string };
export type CreateForumPost = {
  readonly title: string;
  readonly content?: string;
  readonly tagIds?: readonly string[];
  readonly attachments?: readonly DiscordAttachment[];
};
export type SendMessage = {
  content?: string;
  replyToMessageId?: string;
  allowMentions?: boolean;
  silent?: boolean;
  attachments?: readonly DiscordAttachment[];
};
export type DiscordServiceDeps = {
  /** Requests through the main Discord web app. */
  readonly rest: DiscordRest;
  /** Requests through the developer portal's page, for application tools. */
  readonly portalRest: DiscordRest;
  readonly sessions: SessionProvider;
  readonly credentials: DiscordCredentials;
  readonly rejected: () => Promise<Result<unknown, { readonly message: string }>>;
  /** The account's Discord web client: reads come from its memory, and its own actions send messages. */
  readonly client: DiscordClient;
};
export type DiscordClient = { readonly call: (tool: string, args?: unknown) => Promise<Result<unknown, { readonly message: string }>> };

/** The client's page size for message history, which tools also use. */
const MESSAGE_PAGE = 50;
const MENTION = /<@[!&]?\d+>|@everyone|@here/;
/** Silent messages: Discord's SUPPRESS_NOTIFICATIONS flag. */
const SUPPRESS_NOTIFICATIONS = 4096;
const byNewest = (a: { id: string }, b: { id: string }) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0);

const create = ({ rest, portalRest, sessions, credentials, rejected, client }: DiscordServiceDeps) => {
  const { record } = credentials;
  const fail = (operation: string, message: string) => Result.err(DiscordRest.error(operation, null, message));
  /** Reads from the Discord client's own memory; no request is sent. */
  const read = async <T>(operation: string, tool: string, args: unknown, schema: z.ZodType<T>): Promise<Result<T, DiscordApiError>> => {
    const answer = await client.call(tool, args);
    if (answer.isErr()) return fail(operation, answer.error.message);
    const parsed = schema.safeParse(answer.value);
    return parsed.success
      ? Result.ok(parsed.data)
      : fail(operation, `The Discord client returned an unexpected shape for "${operation}". The discord-mcp bridge may need updating for this Discord version.`);
  };
  /** Runs one of the Discord client's own actions and reads its outcome like a request's. */
  const act = <T>(operation: string, tool: string, args: unknown, schema: z.ZodType<T>) =>
    rest.run(operation, schema, async () => {
      const answer = await client.call(tool, args);
      if (answer.isErr()) return { kind: "client", message: answer.error.message };
      const parsed = DiscordRest.outcomeSchema.safeParse(answer.value);
      return parsed.success
        ? parsed.data
        : { kind: "client", message: "The Discord client gave an unexpected answer, so the result is unknown. Check Discord before retrying." };
    });
  /** A known value, or `missing` as the error when the client has none. */
  const known = <T>(operation: string, found: Result<T | null, DiscordApiError>, missing: string): Result<T, DiscordApiError> =>
    found.isErr() ? Result.err(found.error) : found.value === null ? Result.err(DiscordRest.error(operation, null, missing)) : Result.ok(found.value);
  const settingsSchema = z.object({
    dataVersion: z.number().int(),
    folders: z.array(z.object({ id: z.string().nullable(), name: z.string().nullable(), color: z.number().nullable(), guildIds: z.array(z.string()) })),
    swpOptedOut: z.boolean().nullable(),
  });
  const notInGuild = "The account is not in that guild. Check the guild ID with discord_list_guilds.";
  const memory: DiscordMemory = {
    guilds: (operation) => read(operation, "listGuilds", null, z.array(Api.guild)),
    guildChannels: async (operation, guildId) => known(operation, await read(operation, "guildChannels", { guildId }, z.array(Api.channel).nullable()), notInGuild),
    roles: async (operation, guildId) => known(operation, await read(operation, "guildRoles", { guildId }, z.array(z.unknown()).nullable()), notInGuild),
    settings: (operation) => read(operation, "settings", null, settingsSchema),
  };
  const channelOf = async (operation: string, channelId: string) =>
    known(
      operation,
      await read(operation, "channel", { channelId }, Api.channel.nullable()),
      "The Discord client does not know this channel. Check its ID and that the account can see it. Nothing was sent.",
    );
  const forumOf = async (operation: string, channelId: string) => {
    const channel = await channelOf(operation, channelId);
    return channel.isErr() ? channel : DiscordForum.fromChannel(operation, channel.value);
  };
  /** One message, fetched the way the client fetches one: the page of one around it. */
  const messageById = async <T extends { id: string }>(operation: string, channelId: string, messageId: string, schema: z.ZodType<T>) => {
    const page = await rest.request(operation, `/channels/${channelId}/messages`, z.array(schema), {
      query: new URLSearchParams({ limit: "1", around: messageId }),
    });
    if (page.isErr()) return page;
    const found = page.value.find((item) => item.id === messageId);
    return found === undefined
      ? Result.err(DiscordRest.error(operation, 404, `Could not ${operation}: the message was not found. Check its ID and the account's access.`))
      : Result.ok(found);
  };
  /** Allowed mentions as the client sends them, except that an agent's message pings no one unless asked. */
  const mentionsFor = (content: string, allowMentions: boolean, reply: boolean) =>
    allowMentions ? null : MENTION.test(content) ? { parse: [], replied_user: false } : reply ? { parse: ["users", "roles", "everyone"], replied_user: false } : null;
  const confirmed = (value: boolean, operation: string) =>
    value
      ? null
      : fail(operation, `Set confirm to true after reviewing the target and consequences. Nothing was changed.`);
  const write = async <T>(action: () => Promise<Result<T, DiscordApiError>>): Promise<Result<T, DiscordApiError>> => {
    if (!record.presenceOnWrite) return action();
    const result = await sessions.withSession(record.id, true, action);
    if (result.isErr() && result.error.status === 401) {
      const marked = await rejected();
      if (marked.isErr())
        return Result.err(DiscordRest.error("mark rejected Discord login", 401, marked.error.message));
    }
    return result;
  };
  const ownMessage = async (channelId: string, messageId: string) => {
    const message = await messageById("read own message", channelId, messageId, Api.message);
    if (message.isErr()) return message;
    return message.value.author.id === record.user.id
      ? message
      : fail("change own message", "This message belongs to another account. Nothing was changed.");
  };
  /** Every voter for one answer, 100 per request. */
  const pollVoters = async (channelId: string, messageId: string, answerId: number) => {
    const voters: { id: string; username: string; globalName: string | null }[] = [];
    for (;;) {
      // The client's query: limit, after, and the vote reaction type.
      const query = new URLSearchParams({ limit: "100" });
      const last = voters.at(-1);
      if (last) query.set("after", last.id);
      query.set("type", "2");
      const page = await rest.request(
        "list poll voters",
        `/channels/${channelId}/polls/${messageId}/answers/${answerId}`,
        z.object({ users: z.array(Api.user) }),
        { query },
      );
      if (page.isErr()) return page;
      voters.push(
        ...page.value.users.map((user) => ({ id: user.id, username: user.username, globalName: user.global_name ?? null })),
      );
      if (page.value.users.length < 100) return Result.ok(voters);
    }
  };
  const applications = DiscordApplications.create(portalRest, rest, write);
  /** From the client's own stores, with its own permission computation. */
  const guildList = () => memory.guilds("list guilds");
  const listGuilds = async (options: { onlyAdministrable?: boolean } = {}) => {
    const guilds = await guildList();
    if (guilds.isErr()) return guilds;
    const summaries = guilds.value.map((guild) => DiscordGuilds.summarize(guild, record.user.id));
    return Result.ok(options.onlyAdministrable ? summaries.filter((guild) => guild.administrator) : summaries);
  };
  const interactions = DiscordInteractions.create(
    rest,
    sessions,
    { accountId: record.id, online: record.presenceOnWrite },
    rejected,
    {
      channel: (operation: string, channelId: string) => channelOf(operation, channelId),
      message: (operation: string, channelId: string, messageId: string) => messageById(operation, channelId, messageId, Api.message),
    },
  );
  return {
    getAccount: async () =>
      Result.ok({
        ready: true,
        user: record.user,
        lastVerifiedAt: record.lastVerifiedAt,
        presenceOnWrite: record.presenceOnWrite,
      }),
    listGuilds,
    listGuildChannels: (guildId: string) => memory.guildChannels("list guild channels", guildId),
    listPrivateChannels: () => read("list DMs", "privateChannels", null, z.array(Api.channel)),
    openDm: async (userId: string) => {
      // The client reuses a DM it already has instead of asking Discord again.
      const existing = await read("open DM", "dmWith", { userId }, Api.channel.nullable());
      if (existing.isErr()) return existing;
      if (existing.value !== null) return Result.ok(existing.value);
      return write(() =>
        rest.request("open DM", "/users/@me/channels", Api.channel, { method: "POST", body: { recipients: [userId] } }),
      );
    },
    getUser: async (userId: string) => {
      const user = await read("get user", "user", { userId }, Api.user.nullable());
      if (user.isErr()) return user;
      return user.value === null ? Result.err(DiscordRest.error("get user", 404, "Could not get user: Discord has no user with that ID.")) : Result.ok(user.value);
    },
    /** Pages of 50 like the client's history loads; returns the `limit` messages nearest the cursor, newest first. */
    fetchMessages: async (channelId: string, limit: number, before?: string, after?: string) => {
      const collected = new Map<string, z.infer<typeof Api.serializedMessage>>();
      let cursor = after ?? before;
      for (let pages = 0; collected.size < limit && pages < Math.ceil(limit / MESSAGE_PAGE) + 1; pages++) {
        const query = new URLSearchParams();
        if (cursor !== undefined) query.set(after !== undefined ? "after" : "before", cursor);
        query.set("limit", String(MESSAGE_PAGE));
        const page = await rest.request("fetch messages", `/channels/${channelId}/messages`, z.array(Api.serializedMessage), { query });
        if (page.isErr()) return page;
        for (const item of page.value) collected.set(item.id, item);
        if (page.value.length < MESSAGE_PAGE) break;
        const sorted = [...page.value].sort(byNewest);
        cursor = after !== undefined ? sorted[0]?.id : sorted.at(-1)?.id;
      }
      const newestFirst = [...collected.values()].sort(byNewest);
      if (newestFirst.length === 0 && before === undefined && after === undefined) {
        // A forum has no messages of its own; they live in its posts.
        const channel = await read("fetch messages", "channel", { channelId }, Api.channel.nullable());
        if (channel.isOk() && (channel.value?.type === 15 || channel.value?.type === 16))
          return fail(
            "fetch messages",
            `Channel ${channelId} is a forum, so its messages are in its posts. List them with discord_list_forum_posts, then fetch a post's messages with its threadId as channelId.`,
          );
      }
      return Result.ok(after !== undefined ? newestFirst.slice(-limit) : newestFirst.slice(0, limit));
    },
    fetchMessage: (channelId: string, messageId: string) => messageById("fetch message", channelId, messageId, Api.serializedMessage),
    searchMessages: async (scope: SearchScope, input: MessageSearch) => {
      let path: string;
      /** Search results omit guild_id, so messages take the guild searched. */
      let guildId: string | undefined;
      const query = new URLSearchParams();
      if (scope.kind === "guild") {
        guildId = scope.guildId;
        path = `/guilds/${scope.guildId}/messages/search`;
      } else {
        const channel = await channelOf("search messages", scope.channelId);
        if (channel.isErr()) return channel;
        query.set("channel_id", scope.channelId);
        guildId = channel.value.guild_id;
        path = guildId ? `/guilds/${guildId}/messages/search` : `/channels/${scope.channelId}/messages/search`;
      }
      for (const [name, value] of Object.entries({
        include_nsfw: String(input.includeNsfw ?? false),
        offset: String(input.offset ?? 0),
        limit: String(input.limit ?? 25),
        sort_by: "timestamp",
        sort_order: input.sortOrder ?? "desc",
      }))
        query.set(name, value);
      if (input.content !== undefined) query.set("content", input.content);
      if (input.maxId !== undefined) query.set("max_id", input.maxId);
      if (input.minId !== undefined) query.set("min_id", input.minId);
      if (input.pinned !== undefined) query.set("pinned", String(input.pinned));
      for (const id of input.authorIds ?? []) query.append("author_id", id);
      for (const id of input.mentionIds ?? []) query.append("mentions", id);
      for (const value of input.has ?? []) query.append("has", value);
      const result = await rest.request(
        "search messages",
        path,
        z.object({ total_results: z.number(), messages: z.array(z.array(Api.message)) }),
        { query },
      );
      if (result.isErr()) return result;
      const matches = result.value.messages.flat();
      return Result.ok({
        total: result.value.total_results,
        messages: [...new Map(matches.map((item) => [item.id, Api.serializeMessage({ ...item, guild_id: item.guild_id ?? guildId })])).values()],
      });
    },
    sendMessage: (channelId: string, input: SendMessage) => {
      const files = input.attachments ?? [];
      const content = input.content?.trim() ? (input.content ?? "") : "";
      if (content === "" && files.length === 0)
        return Promise.resolve(
          fail("send message", "A message needs text content or at least one attachment. Nothing was sent."),
        );
      return write(() =>
        act("send message", "send", {
          channelId,
          content,
          replyToMessageId: input.replyToMessageId ?? null,
          allowedMentions: mentionsFor(content, input.allowMentions ?? false, input.replyToMessageId !== undefined),
          flags: input.silent ? SUPPRESS_NOTIFICATIONS : 0,
          poll: null,
          files: files.map((file) => ({ filename: file.filename, base64: Buffer.from(file.bytes).toString("base64") })),
        }, Api.serializedMessage),
      );
    },
    createPoll: async (channelId: string, input: CreatePoll) => {
      const content = input.content?.trim() ? (input.content ?? "") : "";
      const sent = await write(() =>
        act("create poll", "send", {
          channelId,
          content,
          replyToMessageId: null,
          allowedMentions: mentionsFor(content, false, false),
          flags: 0,
          poll: DiscordPoll.request(input),
          files: [],
        }, Api.serializedMessage),
      );
      if (sent.isErr() || sent.value.poll !== null) return sent;
      return fail(
        "create poll",
        `Discord saved message ${sent.value.id} without a poll. Check it in Discord (${sent.value.url}) and delete it before retrying.`,
      );
    },
    getPollResults: async (channelId: string, messageId: string, includeVoters: boolean) => {
      const found = await messageById("read poll", channelId, messageId, Api.serializedMessage);
      if (found.isErr()) return found;
      const { poll, url } = found.value;
      if (poll === null) return fail("read poll results", "This message has no poll. Check the message ID.");
      const answers = [];
      for (const answer of poll.answers) {
        if (!includeVoters) {
          answers.push({ ...answer, voters: null });
          continue;
        }
        const voters = await pollVoters(channelId, messageId, answer.answerId);
        if (voters.isErr()) return voters;
        answers.push({ ...answer, voters: voters.value });
      }
      return Result.ok({ messageId, url, ...poll, answers });
    },
    endPoll: async (channelId: string, messageId: string, confirm: boolean) => {
      const denied = confirmed(confirm, "end poll");
      if (denied) return denied;
      const own = await ownMessage(channelId, messageId);
      if (own.isErr()) return own;
      if (own.value.poll === undefined) return fail("end poll", "This message has no poll. Nothing was changed.");
      return write(() =>
        rest.request("end poll", `/channels/${channelId}/polls/${messageId}/expire`, Api.serializedMessage, {
          method: "POST",
        }),
      );
    },
    editOwnMessage: async (channelId: string, messageId: string, content: string) => {
      const own = await ownMessage(channelId, messageId);
      if (own.isErr()) return own;
      return write(() =>
        rest.request("edit own message", `/channels/${channelId}/messages/${messageId}`, Api.serializedMessage, {
          method: "PATCH",
          body: { content },
        }),
      );
    },
    deleteOwnMessage: async (channelId: string, messageId: string, confirm: boolean) => {
      const denied = confirmed(confirm, "delete own message");
      if (denied) return denied;
      const own = await ownMessage(channelId, messageId);
      if (own.isErr()) return own;
      return write(() =>
        rest.request(
          "delete own message",
          `/channels/${channelId}/messages/${messageId}`,
          z.null().transform(() => ({ deleted: true, channelId, messageId })),
          { method: "DELETE" },
        ),
      );
    },
    addReaction: (channelId: string, messageId: string, emoji: string) =>
      write(() =>
        rest.request(
          "add reaction",
          `/channels/${channelId}/messages/${messageId}/reactions/${emoji}/@me`,
          z.null().transform(() => ({ reacted: true, channelId, messageId, emoji })),
          { method: "PUT", query: new URLSearchParams({ location: "Message", type: "0" }) },
        ),
      ),
    removeOwnReaction: (channelId: string, messageId: string, emoji: string) =>
      write(() =>
        rest.request(
          "remove own reaction",
          `/channels/${channelId}/messages/${messageId}/reactions/${emoji}/0/@me`,
          z.null().transform(() => ({ removed: true, channelId, messageId, emoji })),
          { method: "DELETE", query: new URLSearchParams({ location: "Message", burst: "false" }) },
        ),
      ),
    createThread: async (channelId: string, messageId: string, name: string) => {
      const channel = await channelOf("create thread", channelId);
      if (channel.isErr()) return channel;
      return write(() =>
        rest.request("create thread", `/channels/${channelId}/messages/${messageId}/threads`, Api.channel, {
          method: "POST",
          body: {
            name,
            // An announcement channel's threads are announcement threads; others are public.
            type: channel.value.type === 5 ? 10 : 11,
            auto_archive_duration: channel.value.default_auto_archive_duration ?? 4320,
            location: "Message",
          },
        }),
      );
    },
    updateThread: async (threadId: string, options: { name?: string; archived?: boolean; locked?: boolean }) => {
      const thread = await channelOf("update thread", threadId);
      if (thread.isErr()) return thread;
      if (![10, 11, 12].includes(thread.value.type))
        return fail("update thread", "The channel is not a thread. Nothing was changed.");
      return write(() =>
        rest.request("update thread", `/channels/${threadId}`, Api.channel, { method: "PATCH", body: options }),
      );
    },
    listForumPosts: async (channelId: string, query: ForumPostQuery) => {
      const forum = await forumOf("list forum posts", channelId);
      if (forum.isErr()) return forum;
      const unknown = query.tagIds.filter((id) => !forum.value.availableTags.some((tag) => tag.id === id));
      if (unknown.length > 0)
        return fail("list forum posts", `Tag ${unknown.join(", ")} is not one of this forum's tags. Each post's appliedTags and the forum's availableTags list the valid IDs.`);
      const found = await rest.request("list forum posts", `/channels/${channelId}/threads/search`, DiscordForum.searchResponse, {
        query: DiscordForum.searchQuery(query),
      });
      return found.isErr() ? found : DiscordForum.page(forum.value, found.value, query.offset);
    },
    createForumPost: async (channelId: string, input: CreateForumPost) => {
      const forum = await forumOf("create forum post", channelId);
      if (forum.isErr()) return forum;
      const files = input.attachments ?? [];
      const content = input.content?.trim() ? (input.content ?? "") : "";
      if (content === "" && files.length === 0)
        return fail("create forum post", "A post's opening message needs text or at least one attachment. Nothing was posted.");
      const tagIds = DiscordForum.checkTags(forum.value, input.tagIds ?? []);
      if (tagIds.isErr()) return tagIds;
      return write(async () => {
        // The client uploads attachments to Discord's storage first, then names them in the post.
        const uploaded = files.length === 0
          ? Result.ok([])
          : await read(
              "upload forum post attachments",
              "uploadFiles",
              { channelId, files: files.map((file) => ({ filename: file.filename, base64: Buffer.from(file.bytes).toString("base64") })) },
              DiscordForum.uploadedFiles,
            );
        if (uploaded.isErr())
          return fail("create forum post", `${uploaded.error.message} Nothing was posted. ${DiscordAttachment.DISCORD_LIMITS}`);
        return rest.request("create forum post", `/channels/${channelId}/threads`, DiscordForum.created(forum.value), {
          method: "POST",
          body: DiscordForum.createBody(
            forum.value,
            { title: input.title, content, tagIds: tagIds.value, allowedMentions: mentionsFor(content, false, false) },
            uploaded.value,
          ),
        });
      });
    },
    invokeSlashCommand: interactions.slash,
    clickButton: interactions.click,
    selectMenu: (channelId: string, messageId: string, customId: string, values: string[]) =>
      interactions.select(channelId, messageId, customId, values),
    joinGuild: (invite: string, confirm: boolean) => {
      const denied = confirmed(confirm, "join guild");
      if (denied) return Promise.resolve(denied);
      const code = invite
        .trim()
        .match(/^(?:https:\/\/(?:discord\.gg\/|discord\.com\/invite\/))?([A-Za-z0-9_-]+)\/?$/)?.[1];
      if (!code)
        return Promise.resolve(
          fail("join guild", "Use a Discord invite code or a discord.gg invite URL. Nothing was sent."),
        );
      return write(async () => {
        // The client resolves an invite before accepting it, and accepts with its gateway session.
        const invite = await rest.request(
          "resolve invite",
          `/invites/${code}`,
          z.object({ guild: Api.guild.optional(), channel: Api.channel.optional() }),
          { query: new URLSearchParams({ inputValue: code, with_counts: "true", with_expiration: "true", with_permissions: "true" }) },
        );
        if (invite.isErr()) return invite;
        const session = await read("join guild", "session", null, z.object({ sessionId: z.string().nullable() }));
        if (session.isErr()) return session;
        if (session.value.sessionId === null)
          return fail("join guild", "The Discord client is not connected to Discord right now. Nothing was sent; try again in a moment.");
        return rest.request(
          "join guild",
          `/invites/${code}`,
          z.object({ guild: Api.guild.optional(), channel: Api.channel.optional() }),
          {
            method: "POST",
            body: { session_id: session.value.sessionId },
            context: {
              location: "Join Guild",
              location_guild_id: invite.value.guild?.id,
              location_channel_id: invite.value.channel?.id,
              location_channel_type: invite.value.channel?.type,
            },
          },
        );
      });
    },
    leaveGuild: async (guildId: string, confirm: boolean) => {
      const denied = confirmed(confirm, "leave guild");
      if (denied) return denied;
      const guild = known("leave guild", await read("leave guild", "guild", { guildId }, Api.guild.nullable()), "The account is not in that guild. Nothing was changed.");
      if (guild.isErr()) return guild;
      if (guild.value.owner_id === record.user.id || guild.value.owner)
        return fail(
          "leave guild",
          "You own this guild. Transfer ownership in Discord before leaving. Nothing was changed.",
        );
      return write(() =>
        rest.request(
          "leave guild",
          `/users/@me/guilds/${guildId}`,
          z.null().transform(() => ({ left: true, guildId, name: guild.value.name })),
          { method: "DELETE", body: { lurking: false } },
        ),
      );
    },
    createApplication: async (name: string, confirm: boolean) => {
      const denied = confirmed(confirm, "create application");
      if (denied) return denied;
      return applications.create(name);
    },
    listGuildRoles: (guildId: string) => DiscordRoles.list(memory, guildId),
    updateGuildRole: async (guildId: string, roleId: string, change: RoleUpdate, confirm: boolean, mfa?: MfaInput) => {
      const denied = confirmed(confirm, "update guild role");
      if (denied) return denied;
      return DiscordRoles.update(rest, memory, write, guildId, roleId, change, mfa);
    },
    listApplications: applications.list,
    getApplication: applications.get,
    updateApplication: (applicationId: string, change: ApplicationUpdate, mfa?: MfaInput) =>
      applications.update(applicationId, change, mfa),
    updateApplicationBot: (applicationId: string, change: BotUpdate, mfa?: MfaInput) =>
      applications.updateBot(applicationId, change, mfa),
    resetApplicationSecret: async (applicationId: string, confirm: boolean, mfa?: MfaInput) => {
      const denied = confirmed(confirm, "reset client secret");
      if (denied) return denied;
      return applications.resetSecret(applicationId, mfa);
    },
    resetApplicationBotToken: async (applicationId: string, confirm: boolean, mfa?: MfaInput) => {
      const denied = confirmed(confirm, "reset bot token");
      if (denied) return denied;
      return applications.resetBotToken(applicationId, mfa);
    },
    authorizeApplication: async (request: Authorization, confirm: boolean, mfa?: MfaInput) => {
      const denied = confirmed(confirm, "authorize application");
      if (denied) return denied;
      return applications.authorize(request, mfa);
    },
    getGuildWebPresence: async (guildId: string) => {
      const target = await DiscordGuilds.webPresenceTarget(memory, guildId, record.user.id, "read guild Web Presence");
      return target.isErr() ? target : DiscordGuildWebPresence.get(rest, memory, guildId);
    },
    /** Without confirm, reads the settings and describes the change; only confirm sends the PATCH. */
    setGuildWebPresence: async (guildId: string, change: WebPresenceChange, confirm: boolean) => {
      const target = await DiscordGuilds.webPresenceTarget(memory, guildId, record.user.id, "update guild Web Presence");
      if (target.isErr()) return target;
      const current = await DiscordGuildWebPresence.read(rest, memory, guildId);
      if (current.isErr()) return current;
      const { content, names } = current.value;
      const planned = DiscordGuildWebPresence.plan(guildId, content, names, change);
      if (planned.isErr()) return planned;
      const { patch, changes } = planned.value;
      if (changes.length === 0)
        return Result.ok({
          result: "unchanged" as const,
          message: "The settings already match the request. Nothing was changed.",
          settings: DiscordGuildWebPresence.serialize(guildId, content, names),
        });
      if (!confirm)
        return Result.ok({
          result: "dry_run" as const,
          message: "Dry run: nothing was changed. Call again with the same arguments and confirm: true to apply these changes.",
          changes,
        });
      const applied = await write(() => DiscordGuildWebPresence.apply(rest, guildId, patch, names));
      return applied.isErr() ? applied : Result.ok({ result: "applied" as const, changes, settings: applied.value });
    },
    getUserWebPresenceSetting: () => DiscordUserWebPresence.get(memory),
    /** Without confirm, reads the setting and describes the change; only confirm sends the PATCH. */
    setUserWebPresenceSetting: async (showMessageContent: boolean, confirm: boolean) => {
      const current = await DiscordUserWebPresence.read(memory);
      if (current.isErr()) return current;
      const before = DiscordUserWebPresence.serialize(current.value.optedOut);
      if (before.showMessageContent === showMessageContent)
        return Result.ok({ result: "unchanged" as const, message: "The setting already has this value. Nothing was changed.", setting: before });
      const change = { from: before.showMessageContent, to: showMessageContent };
      if (!confirm)
        return Result.ok({
          result: "dry_run" as const,
          message: "Dry run: nothing was changed. Call again with confirm: true to save this setting.",
          change,
        });
      const saved = await write(() => DiscordUserWebPresence.write(rest, showMessageContent));
      return saved.isErr() ? saved : Result.ok({ result: "applied" as const, change, setting: saved.value });
    },
    auditWebPresence: () => DiscordWebPresenceAudit.run(rest, memory, record.user.id),
    getGuildLayout: () => DiscordGuildLayout.get(memory),
    replaceGuildLayout: (folders: GuildFolderInput[], confirm: boolean) => {
      const denied = confirmed(confirm, "replace guild layout");
      if (denied) return Promise.resolve(denied);
      return write(() => DiscordGuildLayout.replace(rest, memory, folders, confirm));
    },
  } as const;
};
export type DiscordService = ReturnType<typeof create>;
export const DiscordService = { create } as const;
