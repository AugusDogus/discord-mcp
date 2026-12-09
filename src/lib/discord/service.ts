import { Result } from "better-result";
import { z } from "zod";
import type { DiscordCredentials } from "./account-store";
import { DiscordApiSchema as Api } from "./api-schema";
import { DiscordApplications, type ApplicationUpdate, type Authorization, type BotUpdate } from "./applications";
import type { DiscordAttachment } from "./attachment";
import { DiscordGuildLayout, type GuildFolderInput } from "./guild-layout";
import { DiscordGuildWebPresence, type WebPresenceChange } from "./guild-web-presence";
import { DiscordGuilds } from "./guilds";
import { DiscordInteractions } from "./interactions";
import { DiscordMfa, type MfaInput } from "./mfa";
import { DiscordPoll, type PollInput } from "./poll";
import type { SessionProvider } from "./presence";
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
export type SendMessage = {
  content?: string;
  replyToMessageId?: string;
  allowMentions?: boolean;
  silent?: boolean;
  attachments?: readonly DiscordAttachment[];
};
export type DiscordServiceDeps = {
  readonly rest: DiscordRest;
  readonly sessions: SessionProvider;
  readonly credentials: DiscordCredentials;
  readonly rejected: () => Promise<Result<unknown, { readonly message: string }>>;
  /** The account's Discord web client (DISCORD_MCP_CLIENT=vencord); tools that support it read its state instead of calling REST. */
  readonly client?: DiscordClient;
};
export type DiscordClient = { readonly call: (tool: string, args?: unknown) => Promise<Result<unknown, { readonly message: string }>> };

const create = ({ rest, sessions, credentials, rejected, client }: DiscordServiceDeps) => {
  const { record, token } = credentials;
  const fail = (operation: string, message: string) => Result.err(DiscordRest.error(operation, null, message));
  const confirmed = (value: boolean, operation: string) =>
    value
      ? null
      : fail(operation, `Set confirm to true after reviewing the target and consequences. Nothing was changed.`);
  const write = async <T>(action: () => Promise<Result<T, DiscordApiError>>): Promise<Result<T, DiscordApiError>> => {
    if (!record.presenceOnWrite) return action();
    const result = await sessions.withSession(record.id, token, true, action);
    if (result.isErr() && result.error.status === 401) {
      const marked = await rejected();
      if (marked.isErr())
        return Result.err(DiscordRest.error("mark rejected Discord login", 401, marked.error.message));
    }
    return result;
  };
  const ownMessage = async (channelId: string, messageId: string) => {
    const message = await rest.request("read own message", `/channels/${channelId}/messages/${messageId}`, Api.message);
    if (message.isErr()) return message;
    return message.value.author.id === record.user.id
      ? message
      : fail("change own message", "This message belongs to another account. Nothing was changed.");
  };
  /** Every voter for one answer, 100 per request. */
  const pollVoters = async (channelId: string, messageId: string, answerId: number) => {
    const voters: { id: string; username: string; globalName: string | null }[] = [];
    for (;;) {
      const query = new URLSearchParams({ limit: "100" });
      const last = voters.at(-1);
      if (last) query.set("after", last.id);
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
  const applications = DiscordApplications.create(rest, write);
  /** From the web client's own stores when it runs, else from REST. */
  const guildList = async () => {
    if (client === undefined) return DiscordGuilds.list(rest);
    const answer = await client.call("listGuilds");
    if (answer.isErr()) return Result.err(DiscordRest.error("list guilds", null, answer.error.message));
    const parsed = z.array(Api.guild).safeParse(answer.value);
    return parsed.success
      ? Result.ok(parsed.data)
      : Result.err(DiscordRest.error("list guilds", null, "The Discord client returned guilds in an unexpected shape. The discord-mcp bridge may need updating for this Discord version."));
  };
  const listGuilds = async (options: { onlyAdministrable?: boolean } = {}) => {
    const guilds = await guildList();
    if (guilds.isErr()) return guilds;
    const summaries = guilds.value.map((guild) => DiscordGuilds.summarize(guild, record.user.id));
    return Result.ok(options.onlyAdministrable ? summaries.filter((guild) => guild.administrator) : summaries);
  };
  const interactions = DiscordInteractions.create(
    rest,
    sessions,
    { accountId: record.id, token, online: record.presenceOnWrite },
    rejected,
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
    listGuildChannels: (guildId: string) =>
      rest.request("list guild channels", `/guilds/${guildId}/channels`, z.array(Api.channel)),
    listPrivateChannels: () => rest.request("list DMs", "/users/@me/channels", z.array(Api.channel)),
    openDm: (userId: string) =>
      write(() =>
        rest.request("open DM", "/users/@me/channels", Api.channel, { method: "POST", body: { recipient_id: userId } }),
      ),
    getUser: (userId: string) => rest.request("get user", `/users/${userId}`, Api.user),
    fetchMessages: (channelId: string, limit: number, before?: string, after?: string) => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (before) query.set("before", before);
      if (after) query.set("after", after);
      return rest.request("fetch messages", `/channels/${channelId}/messages`, z.array(Api.serializedMessage), {
        query,
      });
    },
    fetchMessage: (channelId: string, messageId: string) =>
      rest.request("fetch message", `/channels/${channelId}/messages/${messageId}`, Api.serializedMessage),
    searchMessages: async (scope: SearchScope, input: MessageSearch) => {
      let path: string;
      const query = new URLSearchParams();
      if (scope.kind === "guild") path = `/guilds/${scope.guildId}/messages/search`;
      else {
        const channel = await rest.request("get search channel", `/channels/${scope.channelId}`, Api.channel);
        if (channel.isErr()) return channel;
        query.set("channel_id", scope.channelId);
        path = channel.value.guild_id
          ? `/guilds/${channel.value.guild_id}/messages/search`
          : `/channels/${scope.channelId}/messages/search`;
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
        messages: [...new Map(matches.map((item) => [item.id, Api.serializeMessage(item)])).values()],
      });
    },
    sendMessage: (channelId: string, input: SendMessage) => {
      const files = input.attachments ?? [];
      const content = input.content?.trim() ? input.content : undefined;
      if (content === undefined && files.length === 0)
        return Promise.resolve(
          fail("send message", "A message needs text content or at least one attachment. Nothing was sent."),
        );
      return write(() =>
        rest.request("send message", `/channels/${channelId}/messages`, Api.serializedMessage, {
          method: "POST",
          body: {
            ...(content === undefined ? {} : { content }),
            allowed_mentions: input.allowMentions
              ? { parse: ["users", "roles", "everyone"], replied_user: true }
              : { parse: [], replied_user: false },
            ...(input.replyToMessageId
              ? {
                  message_reference: {
                    message_id: input.replyToMessageId,
                    channel_id: channelId,
                    fail_if_not_exists: true,
                  },
                }
              : {}),
            ...(input.silent ? { flags: 4096 } : {}),
            ...(files.length ? { attachments: files.map((file, index) => ({ id: index, filename: file.filename })) } : {}),
          },
          files,
        }),
      );
    },
    createPoll: async (channelId: string, input: CreatePoll) => {
      const sent = await write(() =>
        rest.request("create poll", `/channels/${channelId}/messages`, Api.serializedMessage, {
          method: "POST",
          body: {
            ...(input.content?.trim() ? { content: input.content } : {}),
            allowed_mentions: { parse: [], replied_user: false },
            poll: DiscordPoll.request(input),
          },
        }),
      );
      if (sent.isErr() || sent.value.poll !== null) return sent;
      return fail(
        "create poll",
        `Discord saved message ${sent.value.id} without a poll. Check it in Discord (${sent.value.url}) and delete it before retrying.`,
      );
    },
    getPollResults: async (channelId: string, messageId: string, includeVoters: boolean) => {
      const found = await rest.request(
        "read poll",
        `/channels/${channelId}/messages/${messageId}`,
        Api.serializedMessage,
      );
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
          body: { content, allowed_mentions: { parse: [], replied_user: false } },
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
          `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
          z.null().transform(() => ({ reacted: true, channelId, messageId, emoji })),
          { method: "PUT" },
        ),
      ),
    removeOwnReaction: (channelId: string, messageId: string, emoji: string) =>
      write(() =>
        rest.request(
          "remove own reaction",
          `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
          z.null().transform(() => ({ removed: true, channelId, messageId, emoji })),
          { method: "DELETE" },
        ),
      ),
    createThread: (channelId: string, messageId: string, name: string) =>
      write(() =>
        rest.request("create thread", `/channels/${channelId}/messages/${messageId}/threads`, Api.channel, {
          method: "POST",
          body: { name },
        }),
      ),
    updateThread: async (threadId: string, options: { name?: string; archived?: boolean; locked?: boolean }) => {
      const thread = await rest.request("get thread", `/channels/${threadId}`, Api.channel);
      if (thread.isErr()) return thread;
      if (![10, 11, 12].includes(thread.value.type))
        return fail("update thread", "The channel is not a thread. Nothing was changed.");
      return write(() =>
        rest.request("update thread", `/channels/${threadId}`, Api.channel, { method: "PATCH", body: options }),
      );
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
      return write(() =>
        rest.request(
          "join guild",
          `/invites/${code}`,
          z.object({ guild: Api.guild.optional(), channel: Api.channel.optional() }),
          { method: "POST", body: {} },
        ),
      );
    },
    leaveGuild: async (guildId: string, confirm: boolean) => {
      const denied = confirmed(confirm, "leave guild");
      if (denied) return denied;
      const guild = await rest.request("get guild", `/guilds/${guildId}`, Api.guild);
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
          { method: "DELETE" },
        ),
      );
    },
    sendMfaSms: (ticket: string) => DiscordMfa.sendSms(rest, ticket),
    listGuildRoles: (guildId: string) => DiscordRoles.list(rest, guildId),
    updateGuildRole: async (guildId: string, roleId: string, change: RoleUpdate, confirm: boolean, mfa?: MfaInput) => {
      const denied = confirmed(confirm, "update guild role");
      if (denied) return denied;
      return DiscordRoles.update(rest, write, guildId, roleId, change, mfa);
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
      const target = await DiscordGuilds.webPresenceTarget(rest, guildId, record.user.id, "read guild Web Presence");
      return target.isErr() ? target : DiscordGuildWebPresence.get(rest, guildId);
    },
    /** Without confirm, reads the settings and describes the change; only confirm sends the PATCH. */
    setGuildWebPresence: async (guildId: string, change: WebPresenceChange, confirm: boolean) => {
      const target = await DiscordGuilds.webPresenceTarget(rest, guildId, record.user.id, "update guild Web Presence");
      if (target.isErr()) return target;
      const current = await DiscordGuildWebPresence.read(rest, guildId);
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
    getUserWebPresenceSetting: () => DiscordUserWebPresence.get(rest),
    /** Without confirm, reads the setting and describes the change; only confirm sends the PATCH. */
    setUserWebPresenceSetting: async (showMessageContent: boolean, confirm: boolean) => {
      const current = await DiscordUserWebPresence.read(rest);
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
      const saved = await write(() => DiscordUserWebPresence.write(rest, showMessageContent, current.value.dataVersion));
      return saved.isErr() ? saved : Result.ok({ result: "applied" as const, change, setting: saved.value });
    },
    auditWebPresence: () => DiscordWebPresenceAudit.run(rest, record.user.id),
    getGuildLayout: () => DiscordGuildLayout.get(rest),
    replaceGuildLayout: (folders: GuildFolderInput[], confirm: boolean) => {
      const denied = confirmed(confirm, "replace guild layout");
      if (denied) return Promise.resolve(denied);
      return write(() => DiscordGuildLayout.replace(rest, folders, confirm));
    },
  } as const;
};
export type DiscordService = ReturnType<typeof create>;
export const DiscordService = { create } as const;
