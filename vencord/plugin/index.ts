/*
 * discord-mcp bridge, a Vencord user plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Built into the Vencord web extension by vencord/build.ts. It runs inside the
 * Discord web client and answers discord-mcp's server through one function on
 * a symbol-keyed global, called over the DevTools pipe only that server holds.
 * Every answer comes from the client's own stores, so nothing here sends a
 * request Discord's client would not. It never reads or returns the token.
 *
 * It also keeps this connection invisible with the client's own
 * FORCE_INVISIBLE action (which focusing the window would otherwise undo),
 * and makes the client's first gateway identify carry that status, as its
 * identifies after a reconnect do. The account's saved status, and so its
 * other devices, stay unchanged. discord-mcp blocks Discord's fast-connect
 * script, which would identify before these patches load.
 */

import definePlugin from "@utils/types";
import { FluxDispatcher, GuildStore, PermissionStore, SelfPresenceStore, UserStore } from "@webpack/common";

const BRIDGE = Symbol.for("discord-mcp.client");

type Answer = { ok: true; value: unknown } | { ok: false; error: string };

/** Set when the client's identify went through the patch below, so it carried the invisible status. */
let identifiedInvisible = false;
const invisible = () => identifiedInvisible && SelfPresenceStore.getStatus() === "invisible";

const tools: Record<string, () => unknown> = {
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
};

/** Returns JSON so the DevTools call can copy the answer by value. */
const call = async (name: string): Promise<string> => {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    let answer: Answer;
    try {
        if (tool === undefined) answer = { ok: false, error: `Unknown discord-mcp client tool "${name}".` };
        else if (name !== "ready" && !invisible())
            answer = { ok: false, error: `The Discord client is no longer invisible, so "${name}" did not run. Discord probably changed its client; update the discord-mcp bridge patches.` };
        else answer = { ok: true, value: await tool() };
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
