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

import definePlugin from "@utils/types";
import { AuthenticationStore, FluxDispatcher, GuildStore, PermissionStore, RestAPI, SelfPresenceStore, UserStore } from "@webpack/common";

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
    files: { filename: string; base64: string }[];
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isRequestArgs = (args: unknown): args is RequestArgs => {
    if (!isRecord(args)) return false;
    const { method, path, query, headers, files } = args;
    return typeof method === "string" && Object.hasOwn(METHODS, method) &&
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
        })),
    request,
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
