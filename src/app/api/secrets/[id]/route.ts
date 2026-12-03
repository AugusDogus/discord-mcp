import { connection } from "next/server";
import { DiscordRuntime } from "@/lib/discord/runtime";
import { RequestGuard } from "@/lib/http/request-guard";

/**
 * Hands out a new client secret or bot token once, for the pickup a reset
 * tool created. The unguessable pickup ID and its `x-pickup-token` header
 * authorize the request; the pickup is deleted when collected.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/secrets/[id]">): Promise<Response> {
  await connection();
  const { id } = await ctx.params;
  const collected = DiscordRuntime.secrets().collect(id, request.headers.get("x-pickup-token") ?? "");
  if (collected.isErr()) return RequestGuard.errorResponse(collected.error.status, collected.error.message);
  return new Response(collected.value, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
