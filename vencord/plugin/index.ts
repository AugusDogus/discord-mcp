/*
 * discord-mcp bridge, a Vencord user plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Built into the Vencord web extension by vencord/build.ts. It runs inside the
 * Discord web client and answers discord-mcp's server through one function on
 * a symbol-keyed global, called over the DevTools pipe only that server holds.
 * Every answer comes from the client's own stores, so nothing here sends a
 * request Discord's client would not. It never reads or returns the token.
 */

import definePlugin from "@utils/types";
import { GuildStore, PermissionStore, UserStore } from "@webpack/common";

const BRIDGE = Symbol.for("discord-mcp.client");

type Answer = { ok: true; value: unknown } | { ok: false; error: string };

const tools: Record<string, () => unknown> = {
    /** Whether the client finished connecting (READY) as a logged-in user. */
    ready: () => ({ userId: UserStore.getCurrentUser()?.id ?? null }),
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
        answer = tool === undefined ? { ok: false, error: `Unknown discord-mcp client tool "${name}".` } : { ok: true, value: await tool() };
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
    start() {
        Object.defineProperty(window, BRIDGE, { value: Object.freeze({ call }), configurable: true });
    },
    stop() {
        Reflect.deleteProperty(window, BRIDGE);
    },
});
