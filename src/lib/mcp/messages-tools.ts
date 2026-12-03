import type { McpServer } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { DiscordAttachment } from "@/lib/discord/attachment";
import type { SearchScope } from "@/lib/discord/service";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { OAuthContext } from "@/lib/oauth/context";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";
import { ToolRunner } from "./tool-runner";
import * as z from "zod/v4";
import { snowflake, confirm, readAnnotations, writeAnnotations, destructiveAnnotations } from "./tool-schema";

const uploadStore = (ctx: DiscordMcpContext) => ctx.uploads?.store ?? DiscordRuntime.uploads();
const uploadOrigin = (ctx: DiscordMcpContext) => ctx.uploads?.origin ?? OAuthContext.originFromEnv().origin;

const uploadId = z
  .string()
  .regex(/^up_[A-Za-z0-9_-]{22}$/)
  .describe("ID from discord_create_attachment_upload, after its file was PUT to the upload URL");
const attachment = z.union([
  z.strictObject({ uploadId }),
  z.strictObject({
    filename: DiscordAttachment.filename.describe("Name shown in Discord; its extension selects the preview, e.g. clip.mp4"),
    data: z
      .string()
      .min(1)
      .max(DiscordAttachment.MAX_INLINE_TEXT)
      .describe(
        `The file's bytes as standard or URL-safe base64. Inline files may total ${DiscordAttachment.mib(DiscordAttachment.MAX_INLINE_BYTES)} per message`,
      ),
  }),
]);

export function registerMessagesTools(server: McpServer, ctx: DiscordMcpContext): void {
  server.registerTool(
    "discord_fetch_messages",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Fetch messages",
      description: "Fetch a page of messages from a guild channel, thread, or DM.",
      inputSchema: z.object({
        channelId: snowflake,
        limit: z.number().int().min(1).max(100).default(50),
        before: snowflake.optional(),
        after: snowflake.optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ channelId, limit, before, after }) =>
      ToolRunner.run(
        ctx,
        ToolScope.read,
        async (discord) => await discord.fetchMessages(channelId, limit, before, after),
      ),
  );
  server.registerTool(
    "discord_fetch_message",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Fetch message",
      description: "Fetch one Discord message by channel and message ID.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
      }),
      annotations: readAnnotations,
    },
    async ({ channelId, messageId }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.fetchMessage(channelId, messageId)),
  );
  server.registerTool(
    "discord_search_messages",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "Search messages",
      description:
        "Search messages with Discord's server-side search. Give guildId to search every channel of a server at once, or channelId for one channel, thread or DM. Each match includes its channelId and createdAt.",
      inputSchema: z.object({
        guildId: snowflake.optional().describe("Search the whole server; give this or channelId"),
        channelId: snowflake.optional().describe("Search one channel, thread or DM; give this or guildId"),
        content: z.string().optional(),
        authorIds: z.array(snowflake).optional(),
        mentionIds: z.array(snowflake).optional(),
        has: z.array(z.enum(["link", "embed", "file", "video", "image", "sound", "sticker"])).optional(),
        maxId: snowflake.optional(),
        minId: snowflake.optional(),
        pinned: z.boolean().optional(),
        includeNsfw: z.boolean().default(false),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(25).default(25),
        sortOrder: z.enum(["asc", "desc"]).default("desc"),
      }),
      annotations: readAnnotations,
    },
    async ({ guildId, channelId, ...search }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => {
        const scope: SearchScope | null =
          guildId !== undefined
            ? channelId === undefined
              ? { kind: "guild", guildId }
              : null
            : channelId !== undefined
              ? { kind: "channel", channelId }
              : null;
        if (scope === null)
          return Result.err({ message: "Give exactly one of guildId (whole server) or channelId (one channel or DM). Nothing was searched." });
        return discord.searchMessages(scope, search);
      }),
  );
  server.registerTool(
    "discord_create_attachment_upload",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Create attachment upload",
      description: `Get a one-time URL to upload a file for discord_send_message, for files on your machine (this server cannot read your disk). PUT the raw bytes to uploadUrl with the x-upload-token header (the returned curl command does this), then send with attachments: [{ uploadId }]. Up to ${DiscordAttachment.mib(DiscordAttachment.MAX_UPLOAD_BYTES)} per file; Discord's own limit for the account may be lower. The upload expires after 15 minutes and is removed once sent. Nothing is posted to Discord by this tool.`,
      inputSchema: z.object({
        filename: DiscordAttachment.filename.describe("Name shown in Discord; its extension selects the preview, e.g. clip.mp4"),
      }),
      annotations: { ...writeAnnotations, openWorldHint: false },
    },
    async ({ filename }) =>
      ToolRunner.run(ctx, ToolScope.write, async () => {
        const created = uploadStore(ctx).begin(ToolRunner.accountOf(ctx), filename);
        if (created.isErr()) return created;
        const { uploadId: id, token, maxBytes, expiresAt } = created.value;
        const uploadUrl = `${uploadOrigin(ctx)}/api/uploads/${id}`;
        return Result.ok({
          uploadId: id,
          uploadUrl,
          method: "PUT",
          headers: { "x-upload-token": token },
          maxBytes,
          expiresAt,
          curl: `curl --fail-with-body -T '<path to ${filename}>' -H 'x-upload-token: ${token}' '${uploadUrl}'`,
          next: `After the PUT succeeds, call discord_send_message with attachments: [{ "uploadId": "${id}" }].`,
        });
      }),
  );
  server.registerTool(
    "discord_send_message",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Send message",
      description: `Send a message or reply in a guild channel, thread, or DM, with text, up to ${DiscordAttachment.MAX_PER_MESSAGE} file attachments, or both. Attach a file from your machine by uploading it first with discord_create_attachment_upload and passing { uploadId }; pass bytes you already hold (for example from another tool's result) as { filename, data } in base64. Mentions are disabled unless allowMentions is true. ${DiscordAttachment.DISCORD_LIMITS}`,
      inputSchema: z.object({
        channelId: snowflake,
        content: z.string().max(2_000).optional().describe("Message text; optional when attachments are given"),
        attachments: z.array(attachment).min(1).max(DiscordAttachment.MAX_PER_MESSAGE).optional(),
        replyToMessageId: snowflake.optional(),
        allowMentions: z.boolean().default(false),
        silent: z.boolean().default(false),
      }),
      annotations: writeAnnotations,
    },
    async ({ channelId, attachments = [], ...message }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const owner = ToolRunner.accountOf(ctx);
        const store = uploadStore(ctx);
        const files = DiscordAttachment.resolve(attachments, (id) => store.file(owner, id));
        if (files.isErr()) return files;
        const sent = await discord.sendMessage(channelId, { ...message, attachments: files.value });
        if (sent.isOk())
          store.release(
            owner,
            attachments.flatMap((item) => ("uploadId" in item ? [item.uploadId] : [])),
          );
        return sent;
      }),
  );
  server.registerTool(
    "discord_edit_own_message",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Edit own message",
      description: "Edit a message sent by the logged-in account.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
        content: z.string().max(2_000),
      }),
      annotations: {
        ...writeAnnotations,
        idempotentHint: true,
      },
    },
    async ({ channelId, messageId, content }) =>
      ToolRunner.run(
        ctx,
        ToolScope.write,
        async (discord) => await discord.editOwnMessage(channelId, messageId, content),
      ),
  );
  server.registerTool(
    "discord_delete_own_message",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Delete own message",
      description: "Permanently delete a message sent by the logged-in account.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
        confirm,
      }),
      annotations: destructiveAnnotations,
    },
    async ({ channelId, messageId, confirm: confirmed }) =>
      ToolRunner.run(
        ctx,
        ToolScope.write,
        async (discord) => await discord.deleteOwnMessage(channelId, messageId, confirmed),
      ),
  );
  server.registerTool(
    "discord_add_reaction",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Add reaction",
      description: "Add the logged-in account's reaction to a message.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
        emoji: z.string().min(1),
      }),
      annotations: writeAnnotations,
    },
    async ({ channelId, messageId, emoji }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.addReaction(channelId, messageId, emoji)),
  );
  server.registerTool(
    "discord_remove_own_reaction",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Remove own reaction",
      description: "Remove the logged-in account's reaction from a message.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
        emoji: z.string().min(1),
      }),
      annotations: {
        ...writeAnnotations,
        idempotentHint: true,
      },
    },
    async ({ channelId, messageId, emoji }) =>
      ToolRunner.run(
        ctx,
        ToolScope.write,
        async (discord) => await discord.removeOwnReaction(channelId, messageId, emoji),
      ),
  );
  server.registerTool(
    "discord_create_thread",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Create thread",
      description: "Create a Discord thread from an existing message.",
      inputSchema: z.object({
        channelId: snowflake,
        messageId: snowflake,
        name: z.string().min(1).max(100),
      }),
      annotations: writeAnnotations,
    },
    async ({ channelId, messageId, name }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.createThread(channelId, messageId, name)),
  );
  server.registerTool(
    "discord_update_thread",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Update thread",
      description: "Rename, archive, unarchive, lock, or unlock a Discord thread.",
      inputSchema: z.object({
        threadId: snowflake,
        name: z.string().min(1).max(100).optional(),
        archived: z.boolean().optional(),
        locked: z.boolean().optional(),
      }),
      annotations: writeAnnotations,
    },
    async ({ threadId, ...options }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => await discord.updateThread(threadId, options)),
  );
}
