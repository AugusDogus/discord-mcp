import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DiscordAttachment } from "@/lib/discord/attachment";
import type { DiscordMcpContext } from "./context";
import { ToolScope } from "./scopes";
import { ToolRunner } from "./tool-runner";
import { readAnnotations, snowflake, writeAnnotations } from "./tool-schema";
import { ToolUploads } from "./uploads";

export function registerForumTools(server: McpServer, ctx: DiscordMcpContext): void {
  server.registerTool(
    "discord_list_forum_posts",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.read),
      title: "List forum posts",
      description:
        "List the posts in a forum or media channel, active and archived, a page at a time. Each post has its threadId (use it as channelId with discord_fetch_messages), title, author, createdAt, lastActivityAt, messageCount, appliedTags and archived, locked and pinned state. The result also lists the forum's availableTags and whether it requires a tag, for discord_create_forum_post.",
      inputSchema: z.object({
        channelId: snowflake.describe("The forum or media channel (type 15 or 16)"),
        archived: z.boolean().optional().describe("true for only archived posts, false for only active posts; omit for both"),
        tagIds: z.array(snowflake).max(20).optional().describe("Only posts with any of these tags"),
        sortBy: z.enum(["last_activity", "created"]).default("last_activity"),
        sortOrder: z.enum(["asc", "desc"]).default("desc"),
        limit: z.number().int().min(1).max(25).default(25),
        offset: z.number().int().min(0).max(9_975).default(0).describe("Pass the previous page's nextOffset"),
      }),
      annotations: readAnnotations,
    },
    async ({ channelId, tagIds = [], ...query }) =>
      ToolRunner.run(ctx, ToolScope.read, async (discord) => await discord.listForumPosts(channelId, { ...query, tagIds })),
  );
  server.registerTool(
    "discord_create_forum_post",
    {
      scopeChallenge: ToolScope.challenge(ToolScope.write),
      title: "Create forum post",
      description: `Create a post in a forum or media channel: a title and its opening message, with text, up to ${DiscordAttachment.MAX_PER_MESSAGE} attachments, or both. Attachments work as in discord_send_message: { uploadId } from discord_create_attachment_upload, or { filename, data } in base64. Find tag IDs with discord_list_forum_posts (availableTags); a forum that requires a tag rejects a post without one and lists its tags. Mentions are disabled. Returns the post's threadId and url.`,
      inputSchema: z.object({
        channelId: snowflake.describe("The forum or media channel (type 15 or 16)"),
        title: z.string().trim().min(1).max(100),
        content: z.string().max(2_000).optional().describe("Opening message text; optional when attachments are given"),
        tagIds: z.array(snowflake).max(5).optional().describe("Tag IDs from the forum's availableTags"),
        attachments: z.array(ToolUploads.attachment).min(1).max(DiscordAttachment.MAX_PER_MESSAGE).optional(),
      }),
      annotations: writeAnnotations,
    },
    async ({ channelId, attachments = [], ...post }) =>
      ToolRunner.run(ctx, ToolScope.write, async (discord) => {
        const files = ToolUploads.files(ctx, attachments);
        if (files.isErr()) return files;
        const created = await discord.createForumPost(channelId, { ...post, attachments: files.value });
        if (created.isOk()) ToolUploads.release(ctx, attachments);
        return created;
      }),
  );
}
