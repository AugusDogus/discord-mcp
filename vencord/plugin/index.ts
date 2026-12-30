/*
 * discord-mcp bridge, a Vencord user plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Built into the Vencord web extension by vencord/build.ts. It runs inside the
 * Discord web client and answers discord-mcp's server through one function on
 * a symbol-keyed global, called over the DevTools pipe only that server holds.
 * Reads come from the client's own stores; requests go through the client's
 * own HTTP module, so they carry its headers and cookies, and Discord's own
 * captcha and two-factor prompts handle any challenge. It never reads or
 * returns the token.
 *
 * It also keeps this connection invisible with the client's own
 * FORCE_INVISIBLE action (which focusing the window would otherwise undo),
 * and makes the client's first gateway identify carry that status, as its
 * identifies after a reconnect do. The account's saved status, and so its
 * other devices, stay unchanged. discord-mcp blocks Discord's fast-connect
 * script, which would identify before these patches load.
 */

import { sendMessage } from "@utils/discord";
import definePlugin from "@utils/types";
import type { Channel, CloudUpload as CloudUploadType, Role, User } from "@vencord/discord-types";
import { CloudUploadPlatform } from "@vencord/discord-types/enums";
import { findLazy } from "@webpack";
import { AuthenticationStore, ChannelStore, FluxDispatcher, GuildMemberCountStore, GuildRoleStore, GuildStore, PermissionsBits, PermissionStore, RestAPI, SelfPresenceStore, UserSettingsProtoStore, UserStore, UserUtils } from "@webpack/common";

const CloudUpload: typeof CloudUploadType = findLazy(m => m.prototype?.trackUploadFinished);

const BRIDGE = Symbol.for("discord-mcp.client");

type Answer = { ok: true; value: unknown; holdMs?: number } | { ok: false; error: string };
type Verification = "captcha" | "mfa";

/** Set when the client's identify went through the patch below, so it carried the invisible status. */
let identifiedInvisible = false;
const invisible = () => identifiedInvisible && SelfPresenceStore.getStatus() === "invisible";
/** discord-mcp asked to show this session online for an agent's write ("show me online"). */
let onlineRequested = false;

/** How long the client stays open for the user to answer a captcha or two-factor prompt it is showing. */
const VERIFICATION_HOLD_MS = 15 * 60_000;
/** A tool's answer that also keeps the client open at least `holdMs`. */
class Held {
    constructor(readonly value: unknown, readonly holdMs: number) {}
}

/** Resolves the running request's wait when Discord's HTTP module opens a captcha or two-factor prompt. */
let verificationOpened: ((kind: Verification) => void) | null = null;
/** Prompts still waiting for the user, until their request finishes or is cancelled. */
const openPrompts = new Map<number, Verification>();
let nextPrompt = 0;

const METHODS = { GET: "get", POST: "post", PATCH: "patch", PUT: "put", DELETE: "del" } as const;
type RequestArgs = {
    method: keyof typeof METHODS;
    path: string;
    query: string | null;
    body: unknown;
    headers: Record<string, string> | null;
    /** Analytics context the client sends as X-Context-Properties for some actions. */
    context: Record<string, unknown> | null;
    files: { filename: string; base64: string }[];
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isRequestArgs = (args: unknown): args is RequestArgs => {
    if (!isRecord(args)) return false;
    const { method, path, query, headers, context, files } = args;
    return typeof method === "string" && Object.hasOwn(METHODS, method) &&
        (context === null || context === undefined || isRecord(context)) &&
        typeof path === "string" && path.startsWith("/") &&
        (query === null || typeof query === "string") &&
        (headers === null || (isRecord(headers) && Object.values(headers).every(value => typeof value === "string"))) &&
        Array.isArray(files) && files.every(file => isRecord(file) && typeof file.filename === "string" && typeof file.base64 === "string");
};
const blob = (base64: string) => new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))]);
/** Repeated keys become arrays, which Discord's HTTP module sends as repeated keys again. */
const queryObject = (query: string) => {
    const result: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(query)) {
        const existing = result[key];
        result[key] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value];
    }
    return result;
};
/** What Discord's HTTP module accepts; Vencord's type lists only some of it. */
type HttpRequest = Exclude<Parameters<typeof RestAPI.get>[0], string> & {
    headers?: Record<string, string>;
    attachments?: { name: string; file: Blob; filename: string; }[];
    fields?: { name: string; value: string; }[];
    context?: Record<string, unknown>;
};

/**
 * One Discord API request through the client's own HTTP module. It answers
 * early when Discord asks for a captcha or two-factor verification: the
 * client shows its prompt, and finishes the request itself once answered.
 */
const request = async (args: unknown) => {
    if (!isRequestArgs(args)) throw new Error("The request arguments are invalid.");
    if (args.body !== null && !isRecord(args.body)) throw new Error("The request body must be an object.");
    const files = args.files.map((file, index) => ({ name: `files[${index}]`, file: blob(file.base64), filename: file.filename }));
    const options: HttpRequest = {
        url: args.path,
        oldFormErrors: true,
        ...(args.query === null ? {} : { query: queryObject(args.query) }),
        ...(args.headers === null ? {} : { headers: args.headers }),
        ...(isRecord(args.context) ? { context: args.context } : {}),
        ...(files.length > 0
            ? { attachments: files, fields: [{ name: "payload_json", value: JSON.stringify(args.body ?? {}) }] }
            : args.body === null ? {} : { body: args.body }),
    };
    const sent: Promise<unknown> = RestAPI[METHODS[args.method]](options).then(
        (response: { status: number; body?: unknown; }) => ({ kind: "response", status: response.status, body: response.body ?? null }),
        (failure: { status?: unknown; body?: unknown; } | null) =>
            typeof failure?.status === "number" && failure.status > 0
                ? { kind: "response", status: failure.status, body: failure.body ?? null }
                : { kind: "unreachable" }
    );
    return withPrompts(sent);
};

/** Waits for a client action, answering early (and holding the client open) if Discord opens a captcha or two-factor prompt for it. */
const withPrompts = async (sent: Promise<unknown>) => {
    const prompted = new Promise<Verification>(resolve => { verificationOpened = resolve; });
    try {
        return await Promise.race([
            sent,
            prompted.then(verification => {
                const id = nextPrompt++;
                openPrompts.set(id, verification);
                void sent.finally(() => openPrompts.delete(id));
                return new Held({ kind: "verification", verification }, VERIFICATION_HOLD_MS);
            }),
        ]);
    } finally {
        verificationOpened = null;
    }
};
/** A client action's response, shaped like a transport outcome for the server. */
const settled = (sent: Promise<{ status?: number; body?: unknown; } | undefined>) =>
    withPrompts(sent.then(
        response => ({ kind: "response", status: response?.status ?? 200, body: response?.body ?? null }),
        (failure: { status?: unknown; body?: unknown; } | null) =>
            typeof failure?.status === "number" && failure.status > 0
                ? { kind: "response", status: failure.status, body: failure.body ?? null }
                : { kind: "unreachable" }
    ));

const stringArg = (args: unknown, name: string) => {
    const value = isRecord(args) ? args[name] : undefined;
    if (typeof value !== "string" || value === "") throw new Error(`The "${name}" argument is missing.`);
    return value;
};
const userShape = (user: User | undefined) =>
    user === undefined ? null : { id: user.id, username: user.username, global_name: user.globalName ?? null, discriminator: user.discriminator, avatar: user.avatar ?? null, bot: user.bot };
/** A channel from the client's store, shaped like the API's channel objects. */
const channelShape = (channel: Channel) => ({
    id: channel.id,
    type: channel.type,
    ...(channel.guild_id ? { guild_id: channel.guild_id } : {}),
    name: channel.name || null,
    position: channel.position,
    parent_id: channel.parent_id ?? null,
    ...(channel.ownerId ? { owner_id: channel.ownerId } : {}),
    last_message_id: channel.lastMessageId ?? null,
    ...(channel.isPrivate() ? { recipients: channel.recipients.map(id => userShape(UserStore.getUser(id))).filter(user => user !== null) } : {}),
    ...(channel.threadMetadata ? { thread_metadata: { archived: channel.threadMetadata.archived, locked: channel.threadMetadata.locked } } : {}),
    default_auto_archive_duration: channel.defaultAutoArchiveDuration ?? null,
    flags: channel.flags,
    ...(channel.availableTags ? {
        available_tags: channel.availableTags.map(tag => ({ id: tag.id, name: tag.name, moderated: tag.moderated, emoji_id: tag.emojiId, emoji_name: tag.emojiName })),
    } : {}),
    ...(channel.appliedTags ? { applied_tags: [...channel.appliedTags] } : {}),
});
const roleShape = (role: Role) => ({
    id: role.id,
    name: role.name,
    color: role.color,
    position: role.position,
    permissions: role.permissions.toString(),
    managed: role.managed,
    hoist: role.hoist,
    mentionable: role.mentionable,
    ...(role.tags ? { tags: role.tags } : {}),
});

type SendArgs = {
    channelId: string;
    content: string;
    replyToMessageId: string | null;
    allowedMentions: { parse: string[]; replied_user: boolean; } | null;
    flags: number;
    poll: unknown;
    files: { filename: string; base64: string; }[];
};
const isSendArgs = (args: unknown): args is SendArgs => {
    if (!isRecord(args)) return false;
    const { channelId, content, replyToMessageId, allowedMentions, flags, files } = args;
    return typeof channelId === "string" && typeof content === "string" &&
        (replyToMessageId === null || typeof replyToMessageId === "string") &&
        (allowedMentions === null || isRecord(allowedMentions)) && typeof flags === "number" &&
        Array.isArray(files) && files.every(file => isRecord(file) && typeof file.filename === "string" && typeof file.base64 === "string");
};
/** The options the client's own send accepts; Vencord's type omits flags. */
type SendOptions = NonNullable<Parameters<typeof sendMessage>[3]> & { flags?: number; };
const isPoll = (value: unknown): value is NonNullable<SendOptions["poll"]> =>
    isRecord(value) && isRecord(value.question) && typeof value.question.text === "string" &&
    typeof value.duration === "number" && typeof value.allow_multiselect === "boolean" && typeof value.layout_type === "number" &&
    Array.isArray(value.answers) && value.answers.every(answer => isRecord(answer) && isRecord(answer.poll_media) && typeof answer.poll_media.text === "string");

/**
 * Sends through the client's own message action, as its chat box does: it
 * makes the nonce, queues the request and uploads files the client's way.
 */
const send = (args: unknown) => {
    if (!isSendArgs(args)) throw new Error("The send arguments are invalid.");
    const channel = ChannelStore.getChannel(args.channelId);
    const uploads = args.files.map(file =>
        new CloudUpload({ platform: CloudUploadPlatform.WEB, file: new File([blob(file.base64)], file.filename) }, args.channelId)
    );
    const options: SendOptions = {
        ...(args.replyToMessageId === null ? {} : { messageReference: { guild_id: channel?.guild_id ?? undefined, channel_id: args.channelId, message_id: args.replyToMessageId } }),
        ...(args.allowedMentions === null ? {} : { allowedMentions: args.allowedMentions }),
        ...(args.flags === 0 ? {} : { flags: args.flags }),
        ...(isPoll(args.poll) ? { poll: args.poll } : {}),
        ...(uploads.length > 0 ? { attachmentsToUpload: uploads } : {}),
    };
    // Don't wait for the channel's history to load: the client never opens it, as its chat box would have.
    return settled(sendMessage(args.channelId, { content: args.content }, false, options));
};

/**
 * Uploads files to Discord's storage for a channel with the client's own
 * uploader, as its composer does before a post names them. Answers each
 * file's name and the uploaded name to reference.
 */
const uploadFiles = async (args: unknown) => {
    const channelId = stringArg(args, "channelId");
    const files = isRecord(args) ? args.files : undefined;
    if (!Array.isArray(files) || files.length === 0 || !files.every(file => isRecord(file) && typeof file.filename === "string" && typeof file.base64 === "string"))
        throw new Error("The files argument is invalid.");
    const uploads = files.map(file =>
        new CloudUpload({ platform: CloudUploadPlatform.WEB, file: new File([blob(String(file.base64))], String(file.filename)) }, channelId)
    );
    await Promise.all(uploads.map(upload => new Promise<void>((resolve, reject) => {
        upload.on("complete", () => resolve());
        upload.on("error", () => reject(new Error(`Discord did not accept the upload of ${upload.filename}; it may be too large for this account.`)));
        void upload.upload();
    })));
    return uploads.map(upload => ({ filename: upload.filename, uploadedFilename: upload.uploadedFilename }));
};

/** A protobuf wrapper's value (StringValue, UInt64Value, BoolValue), or null when unset. */
const wrapped = (value: unknown) => (isRecord(value) && value.value !== undefined && value.value !== null ? value.value : null);
/**
 * The parts of the preloaded user settings the tools use, read from the
 * client's own settings store. Read defensively: Vencord types only part of it.
 */
const settings = () => {
    const raw: unknown = UserSettingsProtoStore.settings;
    if (!isRecord(raw)) throw new Error("The Discord client has not loaded its settings yet.");
    const versions = isRecord(raw.versions) ? raw.versions : {};
    const folders = isRecord(raw.guildFolders) && Array.isArray(raw.guildFolders.folders) ? raw.guildFolders.folders : [];
    const privacy = isRecord(raw.privacy) ? raw.privacy : {};
    const optedOut = wrapped(privacy.swpMessagePromotionOptedOut);
    return {
        dataVersion: Number(versions.dataVersion ?? 0),
        folders: folders.filter(isRecord).map(folder => {
            const id = wrapped(folder.id);
            const name = wrapped(folder.name);
            const color = wrapped(folder.color);
            return {
                id: id === null ? null : String(id),
                name: typeof name === "string" ? name : null,
                color: color === null ? null : Number(color),
                guildIds: Array.isArray(folder.guildIds) ? folder.guildIds.map(String) : [],
            };
        }),
        swpOptedOut: typeof optedOut === "boolean" ? optedOut : null,
    };
};

const tools: Record<string, (args: unknown) => unknown> = {
    /** Whether the client finished connecting (READY) as a logged-in user, and stayed invisible doing so. */
    ready: () => ({ userId: UserStore.getCurrentUser()?.id ?? null, invisible: invisible() }),
    /** Each guild as `/users/@me/guilds` would return it, with permissions from the client's own computation. */
    listGuilds: () =>
        GuildStore.getGuildsArray().map(guild => ({
            id: guild.id,
            name: guild.name,
            icon: guild.icon ?? null,
            owner_id: guild.ownerId,
            features: [...guild.features],
            permissions: PermissionStore.getGuildPermissions(guild).toString(),
            approximate_member_count: GuildMemberCountStore.getMemberCount(guild.id) ?? null,
        })),
    request,
    send,
    uploadFiles,
    settings,
    /** The DMs and group DMs the client knows, most recent first. */
    privateChannels: () => ChannelStore.getSortedPrivateChannels().map(channelShape),
    /** A guild's channels the account can view, from the client's store. */
    guildChannels: args => {
        const guildId = stringArg(args, "guildId");
        if (GuildStore.getGuild(guildId) === undefined) return null;
        return Object.values(ChannelStore.getMutableGuildChannelsForGuild(guildId))
            .filter(channel => PermissionStore.can(PermissionsBits.VIEW_CHANNEL, channel))
            .map(channelShape);
    },
    /** One channel, DM or thread from the client's store, or null when it does not know it. */
    channel: args => {
        const channel = ChannelStore.getChannel(stringArg(args, "channelId"));
        return channel === undefined || channel === null ? null : channelShape(channel);
    },
    /** The account's existing DM with a user, which the client reuses instead of opening another; null when there is none. */
    dmWith: args => {
        const channel = ChannelStore.getDMChannelFromUserId(stringArg(args, "userId"));
        return channel === undefined ? null : channelShape(channel);
    },
    /** A guild from the client's store, or null. */
    guild: args => {
        const guild = GuildStore.getGuild(stringArg(args, "guildId"));
        return guild === undefined ? null : { id: guild.id, name: guild.name, owner_id: guild.ownerId, features: [...guild.features] };
    },
    /** A guild's roles, highest first, from the client's store. */
    guildRoles: args => {
        const guildId = stringArg(args, "guildId");
        return GuildStore.getGuild(guildId) === undefined ? null : GuildRoleStore.getSortedRoles(guildId).map(roleShape);
    },
    /** A user, as the client looks one up: from its store, else its own user request. */
    user: async args => userShape(await UserUtils.getUser(stringArg(args, "userId"))),
    /** The logged-in user from the client's memory, shaped like `/users/@me`; no request. */
    currentUser: () => {
        const user = UserStore.getCurrentUser();
        return user === undefined || user === null
            ? null
            : { id: user.id, username: user.username, global_name: user.globalName ?? null, discriminator: user.discriminator, avatar: user.avatar ?? null };
    },
    /** Captcha or two-factor prompts the client is showing for discord-mcp's requests. */
    prompts: () => ({ open: [...openPrompts.values()] }),
    /** This connection's gateway session, for interactions. */
    session: () => ({ sessionId: AuthenticationStore.getSessionId() ?? null }),
    /** Online for an agent's write ("show me online"), or back to invisible. The saved status still applies when online. */
    presence: args => {
        const online = isRecord(args) && args.online === true;
        onlineRequested = online;
        FluxDispatcher.dispatch({ type: "FORCE_INVISIBLE", invisible: !online });
        return { online };
    },
};

/** Returns JSON so the DevTools call can copy the answer by value. */
const call = async (name: string, args: unknown = null): Promise<string> => {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    let answer: Answer;
    try {
        if (tool === undefined) answer = { ok: false, error: `Unknown discord-mcp client tool "${name}".` };
        else if (name !== "ready" && name !== "presence" && !onlineRequested && !invisible())
            answer = { ok: false, error: `The Discord client is no longer invisible, so "${name}" did not run. Discord probably changed its client; update the discord-mcp bridge patches.` };
        else {
            const value = await tool(args);
            answer = value instanceof Held ? { ok: true, value: value.value, holdMs: value.holdMs } : { ok: true, value };
        }
    } catch (error) {
        answer = { ok: false, error: `The discord-mcp client tool "${name}" failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    return JSON.stringify(answer);
};

export default definePlugin({
    name: "DiscordMcpBridge",
    description: "Lets this container's discord-mcp server read the Discord client's own state.",
    authors: [{ name: "discord-mcp", id: 0n }],
    required: true,
    patches: [
        {
            // The gateway identify: carry the invisible status from the first message.
            find: "handleIdentify called",
            replacement: {
                match: /presence:(\i\.getInitialState\(\))/,
                replace: "presence:$self.identifyPresence($1)",
            },
        },
        {
            // Discord's HTTP module answers a captcha or two-factor challenge by
            // showing its own prompt, then retries; tell the waiting request.
            find: "X-Captcha-Rqtoken",
            group: true,
            replacement: [
                {
                    match: /400===(\i)\.statusCode&&\1\.body\?\.captcha_key\?\(/,
                    replace: '$&$self.verificationRequested("captcha"),',
                },
                {
                    match: /401===(\i)\.statusCode&&\1\.body\?\.code===\i\.\i\.MFA_REQUIRED&&\1\.body\?\.mfa\?\(/,
                    replace: '$&$self.verificationRequested("mfa"),',
                },
            ],
        },
        {
            // Focusing the window or the app becoming active would end FORCE_INVISIBLE.
            find: 'displayName="SelfPresenceStore"',
            group: true,
            replacement: [
                {
                    match: /(WINDOW_FOCUS:function\(\)\{return \i=)!1,/,
                    replace: "$1!0,",
                },
                {
                    match: /(APP_STATE_UPDATE:function\(\i\)\{if\()/,
                    replace: "$1!0||",
                },
            ],
        },
    ],
    verificationRequested(kind: Verification) {
        verificationOpened?.(kind);
    },
    identifyPresence(presence: { status: string }) {
        identifiedInvisible = true;
        return { ...presence, status: "invisible" };
    },
    start() {
        FluxDispatcher.dispatch({ type: "FORCE_INVISIBLE", invisible: true });
        Object.defineProperty(window, BRIDGE, { value: Object.freeze({ call }), configurable: true });
    },
    stop() {
        Reflect.deleteProperty(window, BRIDGE);
    },
});
