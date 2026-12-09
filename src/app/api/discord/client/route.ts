import { Result } from "better-result";
import { connection } from "next/server";
import { ClientBrowserRuntime } from "@/lib/client-browser/runtime";
import { ClientViewEndpoint, type ClientViewDeps } from "@/lib/client-browser/view-endpoint";
import { getDb } from "@/lib/db/client";
import { DiscordAccountStore } from "@/lib/discord/account-store";
import { RequestGuard } from "@/lib/http/request-guard";

const deps: ClientViewDeps = {
  session: RequestGuard.requireSession,
  signedIn: RequestGuard.requireSignedIn,
  owns: async (key) => {
    const found = await DiscordAccountStore.credentials(getDb(), key);
    return found.isErr() ? (found.error._tag === "DiscordAccountUnreadableError" ? Result.ok(false) : found) : Result.ok(found.value !== null);
  },
  prompts: ClientBrowserRuntime.prompts,
  screenshot: ClientBrowserRuntime.screenshot,
  input: ClientBrowserRuntime.input,
};

/** GET ?id=: prompts the account's Discord client shows; &frame=1: a JPEG of it. */
export async function GET(request: Request): Promise<Response> {
  await connection();
  return ClientViewEndpoint.get(deps, request);
}

/** POST { accountId, input }: a click, text or key for the user to answer a prompt in the client. */
export async function POST(request: Request): Promise<Response> {
  await connection();
  return ClientViewEndpoint.post(deps, request);
}
