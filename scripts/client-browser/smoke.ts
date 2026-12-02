/**
 * Smoke test for the client browser with a real Chromium and no Discord:
 * launches it through ClientLauncher with the built Vencord extension, opens a
 * local page that imitates the bridge once the login script set a token, and
 * calls a tool over the DevTools pipe.
 *
 *   bun vencord/build.ts .vencord-extension
 *   DISCORD_MCP_CHROMIUM=/path/to/chromium bun scripts/client-browser/smoke.ts .vencord-extension
 *
 * Vencord's content scripts match only discord.com, so they stay inactive here.
 */
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { ClientSession } from "../../src/lib/client-browser/client-session";
import { ClientLauncher } from "../../src/lib/client-browser/launcher";

const extension = process.argv[2];
const chromium = process.env.DISCORD_MCP_CHROMIUM;
if (extension === undefined || chromium === undefined) throw new Error("Pass the built extension directory and set DISCORD_MCP_CHROMIUM.");

const page = `<!doctype html><script>
  // Discord deletes window.localStorage after reading the token; imitate that.
  const token = localStorage.getItem("token");
  delete window.localStorage;
  if (token !== null) Object.defineProperty(window, Symbol.for("discord-mcp.client"), { value: { call: async (name) =>
    JSON.stringify(name === "ready" ? { ok: true, value: { userId: JSON.parse(token) === "smoke-token" ? "123" : "wrong" } }
      : name === "listGuilds" ? { ok: true, value: [{ id: "1", name: "Smoke", features: [], permissions: "8" }] }
      : { ok: false, error: "unknown" }) } });
</script>`;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
const session = ClientSession.create({
  launch: ClientLauncher.create({ chromiumPath: chromium, profileRoot: resolve(tmpdir(), "discord-mcp-client-smoke"), extensionPath: resolve(extension), headless: true, stopTimeoutMs: 5_000 }),
  idleMs: 60_000,
  readyTimeoutMs: 20_000,
  pollMs: 250,
  now: Date.now,
  sleep: (ms) => Bun.sleep(ms),
  appUrl: `http://127.0.0.1:${server.port}/app`,
});
const account = { key: "smoke", token: "smoke-token", userId: "123" };
try {
  const started = Date.now();
  const result = await session.call(account, "listGuilds");
  console.info(`first call (${Date.now() - started} ms):`, result.isOk() ? result.value : result.error.message);
  const again = Date.now();
  const second = await session.call(account, "listGuilds");
  console.info(`second call (${Date.now() - again} ms):`, second.isOk() ? "ok" : second.error.message);
  if (result.isErr() || second.isErr()) process.exitCode = 1;
} finally {
  console.info("closed:", (await session.close(account.key)).isOk());
  await server.stop(true);
}
