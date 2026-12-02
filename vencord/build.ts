/**
 * Builds Vencord's Chromium extension from a pinned commit with the
 * discord-mcp bridge plugin (vencord/plugin) added as a user plugin.
 *
 *   bun vencord/build.ts <output-directory> [--typecheck]
 *
 * Needs git and Node 22 with npx. Corepack runs the pnpm version Vencord pins.
 * `--typecheck` also runs Vencord's `tsc`, which checks the plugin against
 * Vencord's types. Bump VENCORD_COMMIT to take Vencord's fixes for Discord
 * client updates; Vencord is GPL-3.0, compatible with this repo's AGPL-3.0.
 */
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const VENCORD_REPOSITORY = "https://github.com/Vendicated/Vencord.git";
const VENCORD_COMMIT = "5ef41e5ad6b2a43dd0e29f5a7bc9e2e6cf83bde2";
/** Fetched by npx, since some Node installs omit corepack. */
const PNPM = ["npx", "--yes", "corepack@0.36.0", "pnpm"];

const output = process.argv[2];
if (output === undefined) throw new Error("Pass the output directory for the Vencord extension.");
const typecheck = process.argv.includes("--typecheck");

const run = async (cwd: string, command: string[]) => {
  const child = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit", env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
  if ((await child.exited) !== 0) throw new Error(`"${command.join(" ")}" failed in ${cwd}.`);
};

const work = await mkdtemp(join(tmpdir(), "discord-mcp-vencord-"));
try {
  await run(work, ["git", "init", "--quiet"]);
  await run(work, ["git", "remote", "add", "origin", VENCORD_REPOSITORY]);
  await run(work, ["git", "fetch", "--quiet", "--depth", "1", "origin", VENCORD_COMMIT]);
  await run(work, ["git", "checkout", "--quiet", "FETCH_HEAD"]);
  await cp(resolve(import.meta.dir, "plugin"), join(work, "src", "userplugins", "discordMcpBridge"), { recursive: true });
  await run(work, [...PNPM, "install", "--frozen-lockfile"]);
  if (typecheck) await run(work, [...PNPM, "test:ts"]);
  await run(work, [...PNPM, "buildWeb"]);
  const directory = resolve(output);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await cp(join(work, "dist", "chromium-unpacked"), directory, { recursive: true });
  console.info(`Vencord ${VENCORD_COMMIT.slice(0, 12)} with the discord-mcp bridge written to ${directory}`);
} finally {
  await rm(work, { recursive: true, force: true });
}
