import { connection } from "next/server";
import { AttachmentUploads } from "@/lib/discord/attachment-uploads";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { RequestGuard } from "@/lib/http/request-guard";

/**
 * Receives the file for an attachment upload created by the
 * discord_create_attachment_upload tool. The unguessable upload ID and its
 * `x-upload-token` header authorize the request; the upload is bound to the
 * creating connection's Discord account and can only be sent by it.
 */
export async function PUT(request: Request, ctx: RouteContext<"/api/uploads/[id]">): Promise<Response> {
  await connection();
  const { id } = await ctx.params;
  const received = await DiscordRuntime.uploads().receive(id, request.headers.get("x-upload-token") ?? "", (maxBytes) =>
    AttachmentUploads.readBody(request, maxBytes),
  );
  if (received.isErr()) return RequestGuard.errorResponse(received.error.status, received.error.message);
  return Response.json(received.value, { headers: { "cache-control": "no-store" } });
}
