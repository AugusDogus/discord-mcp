import type { Result } from "better-result";
import { z } from "zod";
import type { RestOutcome, RestTransport } from "@/lib/discord/rest";
import type { ClientBrowserError } from "./launcher";

/** The account's running Discord client, as ClientSession.call reaches it. */
export type ClientCaller = { readonly call: (tool: string, args?: unknown) => Promise<Result<unknown, ClientBrowserError>> };

const outcome: z.ZodType<RestOutcome> = z.union([
  z.object({ kind: z.literal("response"), status: z.number().int(), body: z.unknown() }),
  z.object({ kind: z.literal("unreadable"), status: z.number().int() }),
  z.object({ kind: z.literal("unreachable") }),
  z.object({ kind: z.literal("verification"), verification: z.enum(["captcha", "mfa"]) }),
]);

/**
 * Sends each Discord API request through the Discord web client's own HTTP
 * module (the bridge plugin's `request` tool), so it carries the client's
 * headers, cookies and browser, and Discord's own captcha and two-factor
 * prompts handle any challenge.
 */
const create =
  (client: ClientCaller): RestTransport =>
  async (path, options) => {
    const answer = await client.call("request", {
      method: options.method ?? "GET",
      path,
      query: options.query?.size ? options.query.toString() : null,
      body: options.body ?? null,
      headers: options.headers ?? null,
      files: (options.files ?? []).map((file) => ({ filename: file.filename, base64: Buffer.from(file.bytes).toString("base64") })),
    });
    if (answer.isErr()) return { kind: "client", message: answer.error.message };
    const parsed = outcome.safeParse(answer.value);
    return parsed.success
      ? parsed.data
      : {
          kind: "client",
          message:
            "The Discord client gave an unexpected answer, so the result is unknown. The discord-mcp bridge may need updating for this Discord version; check Discord before retrying a write.",
        };
  };

export const ClientTransport = { create } as const;
