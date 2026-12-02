import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { Result, TaggedError } from "better-result";
import { Cdp } from "./cdp";

export class ClientBrowserError extends TaggedError("ClientBrowserError")<{
  reason: "launch" | "login" | "account" | "bridge" | "cleanup";
  message: string;
}> {}

export type ClientBrowser = {
  readonly cdp: Cdp;
  readonly hasExited: () => boolean;
  readonly close: () => Promise<Result<void, ClientBrowserError>>;
};
export type ClientLauncher = () => Promise<Result<ClientBrowser, ClientBrowserError>>;

type Config = {
  readonly chromiumPath: string;
  readonly profileRoot: string;
  readonly extensionPath: string;
  readonly headless: boolean;
  readonly stopTimeoutMs: number;
};

const args = (profileDir: string, extensionDir: string, headless: boolean): string[] => [
  "--remote-debugging-pipe",
  "--no-sandbox",
  "--password-store=basic",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-sync",
  `--user-data-dir=${profileDir}`,
  `--load-extension=${extensionDir}`,
  `--disable-extensions-except=${extensionDir}`,
  ...(headless ? ["--headless=new"] : ["--ozone-platform=wayland"]),
  "about:blank",
];

/**
 * Starts one Chromium per Discord account with the Vencord extension and a
 * private RAM profile, controlled only through its DevTools pipe. Closing it
 * deletes the profile, including the token Discord kept in local storage.
 */
const create = (config: Config): ClientLauncher => async () => {
  let profileDir: string | undefined;
  const launched = await Result.tryPromise({
    try: async (): Promise<ClientBrowser> => {
      await mkdir(config.profileRoot, { recursive: true, mode: 0o700 });
      profileDir = await mkdtemp(join(config.profileRoot, "client-"));
      const directory = profileDir;
      const child = spawn(config.chromiumPath, args(directory, config.extensionPath, config.headless), {
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          CHROME_CONFIG_HOME: join(directory, "config"),
          XDG_CONFIG_HOME: join(directory, "config"),
          XDG_CACHE_HOME: join(directory, "cache"),
        },
      });
      let done = false;
      const exited = new Promise<void>((resolve) => {
        const finish = () => {
          done = true;
          resolve();
        };
        child.once("exit", finish);
        child.once("error", finish);
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      const [, , , toBrowser, fromBrowser] = child.stdio;
      if (!(toBrowser instanceof Writable) || !(fromBrowser instanceof Readable)) {
        child.kill("SIGKILL");
        throw new Error("Chromium did not open its DevTools pipe.");
      }
      const cdp = Cdp.create(toBrowser, fromBrowser);
      return {
        cdp,
        hasExited: () => done,
        close: () =>
          Result.tryPromise({
            try: async () => {
              if (!done) {
                child.kill("SIGTERM");
                const timer = setTimeout(() => {
                  if (!done) child.kill("SIGKILL");
                }, config.stopTimeoutMs);
                try {
                  await exited;
                } finally {
                  clearTimeout(timer);
                }
              }
              await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
            },
            catch: () =>
              new ClientBrowserError({
                reason: "cleanup",
                message: "The Discord client browser could not be closed or its RAM profile removed. Restart the container to clear it.",
              }),
          }),
      };
    },
    catch: () =>
      new ClientBrowserError({
        reason: "launch",
        message: "The Discord client browser could not start. Check that Chromium and the bundled Vencord extension are installed, then try again. Nothing was sent to Discord.",
      }),
  });
  if (launched.isErr() && profileDir !== undefined) await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  return launched;
};

export const ClientLauncher = {
  create,
  args,
  fromEnv: (env: Readonly<Record<string, string | undefined>> = process.env): ClientLauncher =>
    create({
      chromiumPath: env.DISCORD_MCP_CHROMIUM?.trim() || "/usr/bin/chromium",
      profileRoot: env.DISCORD_MCP_CLIENT_BROWSER_DIR?.trim() || "/dev/shm/discord-mcp-client",
      extensionPath: env.DISCORD_MCP_VENCORD_EXTENSION?.trim() || "/app/vencord-extension",
      headless: env.DISCORD_MCP_CLIENT_HEADLESS?.trim() !== "false",
      stopTimeoutMs: 5_000,
    }),
} as const;
