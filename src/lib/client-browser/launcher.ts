import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { Result, TaggedError } from "better-result";
import { Cdp } from "./cdp";

export class ClientBrowserError extends TaggedError("ClientBrowserError")<{
  reason: "launch" | "login" | "account" | "presence" | "bridge" | "cleanup";
  message: string;
}> {}

export type ClientBrowser = {
  readonly cdp: Cdp;
  readonly hasExited: () => boolean;
  readonly close: () => Promise<Result<void, ClientBrowserError>>;
};
export type ClientLauncher = {
  /** Starts Chromium with the account's kept profile, adopting a profile the login browser handed off. */
  readonly launch: (key: string) => Promise<Result<ClientBrowser, ClientBrowserError>>;
  /** Deletes the account's kept and handed-off profiles. Call only with its browser closed. */
  readonly forget: (key: string) => Promise<Result<void, ClientBrowserError>>;
};

/**
 * Where the browser draws. `xvfb` runs a normal (not headless) Chromium on a
 * private virtual X display started for that browser alone, which nothing
 * streams. `headless` is for development machines without Xvfb.
 */
export type ClientDisplay = { readonly kind: "headless" } | { readonly kind: "xvfb"; readonly xvfbPath: string };

type Config = {
  readonly chromiumPath: string;
  readonly profileRoot: string;
  readonly extensionPath: string;
  readonly display: ClientDisplay;
  readonly stopTimeoutMs: number;
};

/** Account ids are base64url; anything else could escape the profile root. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const profileDir = (root: string, key: string) => join(root, "profiles", key);
/** The login browser moves its profile here; the next launch adopts it. */
const handoffDir = (root: string, key: string): string | null => (KEY.test(key) ? join(root, "handoff", key) : null);

const args = (profileDir: string, extensionDir: string, display: ClientDisplay): string[] => [
  "--remote-debugging-pipe",
  "--no-sandbox",
  "--password-store=basic",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-sync",
  `--user-data-dir=${profileDir}`,
  `--load-extension=${extensionDir}`,
  `--disable-extensions-except=${extensionDir}`,
  ...(display.kind === "headless" ? ["--headless=new"] : ["--ozone-platform=x11", "--window-size=1600,900"]),
  "about:blank",
];

type Process = { readonly child: ChildProcess; readonly exited: Promise<void>; readonly done: () => boolean };
const watch = (child: ChildProcess): Process => {
  let done = false;
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      done = true;
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
  });
  return { child, exited, done: () => done };
};
const stop = async (running: Process, timeoutMs: number) => {
  if (running.done()) return;
  running.child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (!running.done()) running.child.kill("SIGKILL");
  }, timeoutMs);
  try {
    await running.exited;
  } finally {
    clearTimeout(timer);
  }
};
const spawned = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

/** Starts Xvfb on a free display it picks and reports on stdout. */
const startXvfb = async (xvfbPath: string, timeoutMs: number): Promise<{ readonly display: string; readonly xvfb: Process }> => {
  const child = spawn(xvfbPath, ["-displayfd", "1", "-nolisten", "tcp", "-screen", "0", "1920x1080x24"], { stdio: ["ignore", "pipe", "ignore"] });
  const xvfb = watch(child);
  await spawned(child);
  const stdout = child.stdout;
  if (stdout === null) {
    await stop(xvfb, timeoutMs);
    throw new Error("Xvfb did not open stdout.");
  }
  const display = await new Promise<string | null>((resolve) => {
    let output = "";
    const timer = setTimeout(() => resolve(null), timeoutMs);
    stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const line = /^(\d+)\n/.exec(output);
      if (line?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(line[1]);
      }
    });
    void xvfb.exited.then(() => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  if (display === null) {
    await stop(xvfb, timeoutMs);
    throw new Error("Xvfb did not report its display.");
  }
  return { display: `:${display}`, xvfb };
};

const exists = (path: string) => stat(path).then(() => true, () => false);

/**
 * Starts one Chromium per Discord account with the Vencord extension,
 * controlled only through its DevTools pipe. The account keeps its profile
 * between launches so Discord sees the same browser return, and the browser
 * the user logged in with when one was handed off. The profile holds the token
 * Discord keeps in local storage; `forget` deletes it on logout or rejection.
 */
const create = (config: Config): ClientLauncher => ({
  launch: async (key) => {
    if (!KEY.test(key))
      return Result.err(new ClientBrowserError({ reason: "launch", message: "The Discord account id is not a valid profile name, so no client browser was started." }));
    let xvfb: Process | undefined;
    const launched = await Result.tryPromise({
      try: async (): Promise<ClientBrowser> => {
        const profile = profileDir(config.profileRoot, key);
        await mkdir(join(config.profileRoot, "profiles"), { recursive: true, mode: 0o700 });
        const handoff = join(config.profileRoot, "handoff", key);
        if (await exists(handoff)) {
          await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          await rename(handoff, profile);
        }
        await mkdir(profile, { recursive: true, mode: 0o700 });
        // Chrome writes indexed declarativeNetRequest rules into an unpacked
        // extension's folder; from the read-only image copy, Vencord fails to load
        // (and a windowed Chromium blocks on the error dialog).
        const extension = join(profile, "vencord-extension");
        await rm(extension, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        await cp(config.extensionPath, extension, { recursive: true });
        let display: string | undefined;
        if (config.display.kind === "xvfb") {
          const started = await startXvfb(config.display.xvfbPath, config.stopTimeoutMs);
          xvfb = started.xvfb;
          display = started.display;
        }
        const child = spawn(config.chromiumPath, args(profile, extension, config.display), {
          stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            ...(display === undefined ? {} : { DISPLAY: display }),
            CHROME_CONFIG_HOME: join(profile, "config"),
            XDG_CONFIG_HOME: join(profile, "config"),
            XDG_CACHE_HOME: join(profile, "cache"),
          },
        });
        const chromium = watch(child);
        await spawned(child);
        const [, , , toBrowser, fromBrowser] = child.stdio;
        if (!(toBrowser instanceof Writable) || !(fromBrowser instanceof Readable)) {
          child.kill("SIGKILL");
          throw new Error("Chromium did not open its DevTools pipe.");
        }
        const screen = xvfb;
        // Xvfb lives only as long as this browser.
        if (screen !== undefined) void chromium.exited.then(() => stop(screen, config.stopTimeoutMs));
        return {
          // Long enough for the client to upload a large attachment.
          cdp: Cdp.create(toBrowser, fromBrowser, 180_000),
          hasExited: chromium.done,
          close: () =>
            Result.tryPromise({
              try: async () => {
                await stop(chromium, config.stopTimeoutMs);
                if (screen !== undefined) await stop(screen, config.stopTimeoutMs);
              },
              catch: () =>
                new ClientBrowserError({
                  reason: "cleanup",
                  message: "The Discord client browser or its virtual display could not be stopped. Restart the container to end that Discord session.",
                }),
            }),
        };
      },
      catch: () =>
        new ClientBrowserError({
          reason: "launch",
          message: "The Discord client browser could not start. Check that Chromium, Xvfb and the bundled Vencord extension are installed, then try again. Nothing was sent to Discord.",
        }),
    });
    if (launched.isErr() && xvfb !== undefined) await stop(xvfb, config.stopTimeoutMs).catch(() => undefined);
    return launched;
  },
  forget: (key) =>
    Result.tryPromise({
      try: async () => {
        const handoff = handoffDir(config.profileRoot, key);
        if (handoff === null) return;
        await rm(profileDir(config.profileRoot, key), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        await rm(handoff, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      },
      catch: () =>
        new ClientBrowserError({
          reason: "cleanup",
          message: "The Discord client browser profile, which holds the account's token, could not be deleted. Restart the container to clear it.",
        }),
    }),
});

const profileRoot = (env: Readonly<Record<string, string | undefined>>) => env.DISCORD_MCP_CLIENT_BROWSER_DIR?.trim() || "/dev/shm/discord-mcp-client";

export const ClientLauncher = {
  create,
  args,
  handoffDir,
  profileRoot,
  fromEnv: (env: Readonly<Record<string, string | undefined>> = process.env): ClientLauncher =>
    create({
      chromiumPath: env.DISCORD_MCP_CHROMIUM?.trim() || "/usr/bin/chromium",
      profileRoot: profileRoot(env),
      extensionPath: env.DISCORD_MCP_VENCORD_EXTENSION?.trim() || "/app/vencord-extension",
      display: env.DISCORD_MCP_CLIENT_DISPLAY?.trim() === "headless" ? { kind: "headless" } : { kind: "xvfb", xvfbPath: env.DISCORD_MCP_XVFB?.trim() || "/usr/bin/Xvfb" },
      stopTimeoutMs: 5_000,
    }),
} as const;
