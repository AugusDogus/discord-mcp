import { Result } from "better-result";
import { z } from "zod";
import type { CdpError } from "./cdp";
import { ClientBrowserError, type ClientBrowser, type ClientLauncher } from "./launcher";
import { PortalBridge } from "./portal-bridge";

/**
 * Runs the Discord web client (with Vencord and the discord-mcp bridge plugin)
 * on demand, one browser per Discord account. The first call starts it, logs
 * in from the stored token and waits for the client's READY, connected
 * invisible; later calls reuse it; it closes after an idle time drawn from
 * `idleMs` for each session, ending that Discord session.
 */
export type ClientAccount = {
  /** Unique per stored Discord account; one browser runs per key. */
  readonly key: string;
  readonly token: string;
  /** The Discord user the token belongs to; a different logged-in user is refused. */
  readonly userId: string;
};
export type ClientSessionDeps = {
  readonly launcher: ClientLauncher;
  /** How long a client stays open after its last call; drawn again for each session so sessions don't all end alike. */
  readonly idleMs: () => number;
  readonly readyTimeoutMs: number;
  readonly pollMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** The page to open; the login script only runs on its origin. Defaults to Discord's web app. */
  readonly appUrl?: string;
};

const DISCORD_APP = "https://discord.com/app";
const BRIDGE = 'globalThis[Symbol.for("discord-mcp.client")]';
/** `holdMs` keeps the client open at least that long, e.g. while the user answers a captcha it is showing. */
const answerSchema = z.union([
  z.object({ ok: z.literal(true), value: z.unknown(), holdMs: z.number().int().positive().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
/**
 * Discord's fast-connect script identifies to the gateway before the client
 * (and Vencord's patches) load, without a presence, so the session would start
 * with the saved status. Blocked, the client identifies itself as it does on
 * every reconnect, carrying the invisible status the bridge plugin sets.
 */
const FAST_CONNECT = "*/assets/fast-connect.*";
const readySchema = z.object({ userId: z.string().nullable(), invisible: z.boolean() });
const evaluateSchema = z.object({ result: z.object({ value: z.unknown().optional() }), exceptionDetails: z.unknown().optional() });

/**
 * Sets the stored token in an isolated world before Discord's own scripts run,
 * unless the kept profile already holds it, so the client starts logged in.
 * Isolated worlds share the origin's local storage but not Discord's globals.
 * Removed once the client is ready.
 */
const bootScript = (token: string, origin: string) => {
  const stored = JSON.stringify(JSON.stringify(token));
  return `if (location.origin === ${JSON.stringify(origin)} && localStorage.getItem("token") !== ${stored}) localStorage.setItem("token", ${stored});`;
};

/** What the dashboard sends to the client's page while the user answers a prompt there. */
export type ClientInput =
  | { readonly kind: "click"; readonly x: number; readonly y: number }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "key"; readonly key: "Enter" | "Backspace" | "Tab" | "Escape" };
const KEY_CODES = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27 } as const;
const screenshotSchema = z.object({ data: z.string() });

/** The app's page, or the developer portal's page in the same browser. */
export type ClientSurface = "app" | "portal";
type Session = {
  readonly browser: ClientBrowser;
  readonly sessionId: string;
  readonly idleMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** The developer portal's page, opened on its first use. */
  portal: string | null;
  /** The page that last showed the user a prompt; the dashboard's view shows it. */
  viewing: ClientSurface;
};
const portalReadySchema = z.object({ ready: z.boolean(), loggedIn: z.boolean() });

const bridgeError = (message: string) => new ClientBrowserError({ reason: "bridge", message });
const fromCdp = (reason: ClientBrowserError["reason"], context: string) => (error: CdpError) =>
  new ClientBrowserError({ reason, message: `${context} ${error.message}` });

const create = (deps: ClientSessionDeps) => {
  const appUrl = deps.appUrl ?? DISCORD_APP;
  const sessions = new Map<string, Session>();
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, op: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.then(op, op);
    queues.set(key, next.catch(() => undefined));
    return next;
  };

  /** Evaluates a bridge call on one page and reads its JSON answer; null when the bridge is not loaded there. */
  const evaluateOn = async (browser: ClientBrowser, sessionId: string, expression: string, tool: string) => {
    const sent = await browser.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (sent.isErr())
      return Result.err(
        fromCdp("bridge", `The Discord client did not finish "${tool}"; anything it was sending may still go through, so check Discord before retrying.`)(sent.error),
      );
    const parsed = evaluateSchema.safeParse(sent.value);
    if (!parsed.success || parsed.data.exceptionDetails !== undefined)
      return Result.err(bridgeError(`The Discord client threw while running "${tool}". Nothing was sent by this tool.`));
    const raw = parsed.data.result.value;
    if (raw === null || raw === undefined) return Result.ok(null);
    if (typeof raw !== "string") return Result.err(bridgeError(`The discord-mcp bridge returned an unreadable answer for "${tool}".`));
    const answer = Result.try(() => answerSchema.safeParse(JSON.parse(raw)));
    if (answer.isErr() || !answer.value.success) return Result.err(bridgeError(`The discord-mcp bridge returned an unreadable answer for "${tool}".`));
    const data = answer.value.data;
    return data.ok ? Result.ok({ value: data.value, holdMs: data.holdMs ?? 0 }) : Result.err(bridgeError(data.error));
  };
  const evaluate = (session: { browser: ClientBrowser; sessionId: string }, tool: string, args: unknown = null) =>
    evaluateOn(
      session.browser,
      session.sessionId,
      `(async () => { const bridge = ${BRIDGE}; return bridge === undefined ? null : await bridge.call(${JSON.stringify(tool)}, ${JSON.stringify(args)}); })()`,
      tool,
    );

  const close = async (key: string) => {
    const session = sessions.get(key);
    if (session === undefined) return Result.ok(undefined);
    sessions.delete(key);
    if (session.timer !== null) clearTimeout(session.timer);
    return session.browser.close();
  };

  const start = async (account: ClientAccount): Promise<Result<Session, ClientBrowserError>> => {
    const launched = await deps.launcher.launch(account.key);
    if (launched.isErr()) return launched;
    const browser = launched.value;
    const fail = async (error: ClientBrowserError) => {
      await browser.close();
      return Result.err(error);
    };
    const step = async (method: string, params: Record<string, unknown>, sessionId?: string) => {
      const sent = await browser.cdp.send(method, params, sessionId);
      return sent.isErr() ? Result.err(fromCdp("launch", "The Discord client browser could not be prepared.")(sent.error)) : sent;
    };
    const created = await step("Target.createTarget", { url: "about:blank" });
    if (created.isErr()) return fail(created.error);
    const target = z.object({ targetId: z.string() }).safeParse(created.value);
    if (!target.success) return fail(bridgeError("The browser did not return a page for the Discord client."));
    const attached = await step("Target.attachToTarget", { targetId: target.data.targetId, flatten: true });
    if (attached.isErr()) return fail(attached.error);
    const attachment = z.object({ sessionId: z.string() }).safeParse(attached.value);
    if (!attachment.success) return fail(bridgeError("The browser did not attach to the Discord client page."));
    const sessionId = attachment.data.sessionId;
    browser.cdp.on("Fetch.requestPaused", (params, from) => {
      if (from === sessionId && typeof params.requestId === "string")
        void browser.cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, sessionId);
    });
    const blocked = await step("Fetch.enable", { patterns: [{ urlPattern: FAST_CONNECT, requestStage: "Request" }] }, sessionId);
    if (blocked.isErr()) return fail(blocked.error);

    // Headless Chromium names itself HeadlessChrome in its user agent; present as the Chrome it is.
    const version = await step("Browser.getVersion", {});
    if (version.isErr()) return fail(version.error);
    const userAgent = z.object({ userAgent: z.string() }).safeParse(version.value);
    if (userAgent.success && userAgent.data.userAgent.includes("HeadlessChrome")) {
      const overridden = await step("Emulation.setUserAgentOverride", { userAgent: userAgent.data.userAgent.replace("HeadlessChrome", "Chrome") }, sessionId);
      if (overridden.isErr()) return fail(overridden.error);
    }
    const page = await step("Page.enable", {}, sessionId);
    if (page.isErr()) return fail(page.error);
    const boot = await step("Page.addScriptToEvaluateOnNewDocument", { source: bootScript(account.token, new URL(appUrl).origin), worldName: "discord-mcp-boot" }, sessionId);
    if (boot.isErr()) return fail(boot.error);
    const identifier = z.object({ identifier: z.string() }).safeParse(boot.value);
    if (!identifier.success) return fail(bridgeError("The browser did not accept the Discord login script."));
    const navigated = await step("Page.navigate", { url: appUrl }, sessionId);
    if (navigated.isErr()) return fail(navigated.error);

    const deadline = deps.now() + deps.readyTimeoutMs;
    for (;;) {
      const ready = await evaluate({ browser, sessionId }, "ready");
      if (ready.isOk() && ready.value !== null) {
        const state = readySchema.safeParse(ready.value.value);
        if (state.success && state.data.userId !== null) {
          if (state.data.userId !== account.userId)
            return fail(
              new ClientBrowserError({
                reason: "account",
                message: "The Discord client logged in as a different account than this connection's. It was closed and nothing was sent.",
              }),
            );
          if (!state.data.invisible)
            return fail(
              new ClientBrowserError({
                reason: "presence",
                message:
                  "The Discord client connected but could not be kept invisible, so it was closed at once and this tool sent nothing. The account may have shown its saved status briefly. Discord probably changed its client: update the pinned Vencord commit and the discord-mcp bridge patches.",
              }),
            );
          break;
        }
      }
      if (browser.hasExited()) return fail(new ClientBrowserError({ reason: "launch", message: "The Discord client browser exited while starting. Nothing was sent to Discord by this tool." }));
      if (deps.now() >= deadline)
        return fail(
          new ClientBrowserError({
            reason: "login",
            message: `The Discord client did not finish logging in within ${Math.round(deps.readyTimeoutMs / 1000)} seconds. The stored login may be rejected, Discord may be asking for verification, or the client changed. It was closed and this tool sent nothing.`,
          }),
        );
      await deps.sleep(deps.pollMs);
    }
    const removed = await step("Page.removeScriptToEvaluateOnNewDocument", { identifier: identifier.data.identifier }, sessionId);
    if (removed.isErr()) return fail(removed.error);
    return Result.ok({ browser, sessionId, idleMs: deps.idleMs(), timer: null, portal: null, viewing: "app" });
  };

  /** Opens the developer portal in the client's browser, already logged in from the same profile, and installs its bridge. */
  const openPortal = async (session: Session): Promise<Result<string, ClientBrowserError>> => {
    if (session.portal !== null) return Result.ok(session.portal);
    const step = async (method: string, params: Record<string, unknown>, sessionId?: string) => {
      const sent = await session.browser.cdp.send(method, params, sessionId);
      return sent.isErr() ? Result.err(fromCdp("launch", "The developer portal could not be opened.")(sent.error)) : sent;
    };
    const created = await step("Target.createTarget", { url: PortalBridge.url });
    if (created.isErr()) return created;
    const target = z.object({ targetId: z.string() }).safeParse(created.value);
    if (!target.success) return Result.err(bridgeError("The browser did not open the developer portal."));
    // A portal that does not get ready is closed, so the next attempt starts clean.
    const abandon = async (error: ClientBrowserError) => {
      await session.browser.cdp.send("Target.closeTarget", { targetId: target.data.targetId });
      return Result.err(error);
    };
    const attached = await step("Target.attachToTarget", { targetId: target.data.targetId, flatten: true });
    if (attached.isErr()) return abandon(attached.error);
    const attachment = z.object({ sessionId: z.string() }).safeParse(attached.value);
    if (!attachment.success) return abandon(bridgeError("The browser did not attach to the developer portal."));
    const deadline = deps.now() + deps.readyTimeoutMs;
    for (;;) {
      const installed = await session.browser.cdp.send("Runtime.evaluate", { expression: PortalBridge.install, returnByValue: true }, attachment.data.sessionId);
      const state = installed.isOk() ? z.object({ result: z.object({ value: portalReadySchema }) }).safeParse(installed.value) : null;
      const ready = state?.success ? state.data.result.value : null;
      if (ready?.ready && ready.loggedIn) {
        session.portal = attachment.data.sessionId;
        return Result.ok(attachment.data.sessionId);
      }
      if (deps.now() >= deadline)
        return abandon(
          ready?.ready
            ? new ClientBrowserError({ reason: "login", message: "The developer portal stayed logged out. Nothing was sent; try again, or log in to the account again from the dashboard." })
            : bridgeError(`The developer portal did not load within ${Math.round(deps.readyTimeoutMs / 1000)} seconds, or Discord changed it so the discord-mcp portal bridge no longer finds its HTTP module. Nothing was sent.`),
        );
      await deps.sleep(deps.pollMs);
    }
  };

  /** The account's running client, started if needed. */
  const ensure = async (account: ClientAccount): Promise<Result<Session, ClientBrowserError>> => {
    const session = sessions.get(account.key);
    if (session !== undefined && !session.browser.hasExited()) return Result.ok(session);
    if (session !== undefined) await close(account.key);
    const started = await start(account);
    if (started.isOk()) sessions.set(account.key, started.value);
    return started;
  };
  /** Restarts the idle timer, at least `holdMs` long, and remembers which page shows a prompt. */
  const touch = (account: ClientAccount, session: Session, holdMs: number, surface: ClientSurface) => {
    if (session.timer !== null) clearTimeout(session.timer);
    if (holdMs > 0) session.viewing = surface;
    session.timer = setTimeout(
      () => void serial(account.key, () => (sessions.get(account.key) === session ? close(account.key) : Promise.resolve(Result.ok(undefined)))),
      Math.max(session.idleMs, holdMs),
    );
    session.timer.unref?.();
  };

  /**
   * Runs one bridge tool for the account, starting its client if needed, and
   * restarts the idle timer. `portal` tools run in the developer portal's page.
   */
  const call = (account: ClientAccount, tool: string, args?: unknown, surface: ClientSurface = "app"): Promise<Result<unknown, ClientBrowserError>> =>
    serial(account.key, async () => {
      const ensured = await ensure(account);
      if (ensured.isErr()) return ensured;
      const session = ensured.value;
      if (session.timer !== null) clearTimeout(session.timer);
      let answer: Result<{ value: unknown; holdMs: number } | null, ClientBrowserError>;
      if (surface === "portal") {
        const portal = await openPortal(session);
        answer = portal.isErr() ? portal : await evaluateOn(session.browser, portal.value, PortalBridge.callExpression(tool, args ?? null), tool);
      } else answer = await evaluate(session, tool, args);
      touch(account, session, answer.isOk() && answer.value !== null ? answer.value.holdMs : 0, surface);
      if (answer.isErr()) return answer;
      return answer.value === null
        ? Result.err(bridgeError(`The discord-mcp ${surface === "portal" ? "portal " : ""}bridge is not loaded, so "${tool}" did not run.`))
        : Result.ok(answer.value.value);
    });

  /** Runs a bridge tool only if the account's client is already open, without starting one or extending its idle time. */
  const callIfOpen = (key: string, tool: string, args?: unknown): Promise<Result<unknown, ClientBrowserError>> =>
    serial(key, async () => {
      const session = sessions.get(key);
      if (session === undefined || session.browser.hasExited()) return Result.ok(null);
      const answer = await evaluate(session, tool, args);
      return answer.isErr() ? answer : Result.ok(answer.value?.value ?? null);
    });

  /** Runs a portal bridge tool only if the account's portal page is already open; null otherwise. */
  const portalIfOpen = (key: string, tool: string, args?: unknown): Promise<Result<unknown, ClientBrowserError>> =>
    serial(key, async () => {
      const session = sessions.get(key);
      if (session === undefined || session.browser.hasExited() || session.portal === null) return Result.ok(null);
      const answer = await evaluateOn(session.browser, session.portal, PortalBridge.callExpression(tool, args ?? null), tool);
      return answer.isErr() ? answer : Result.ok(answer.value?.value ?? null);
    });

  /** The open, running client for a key, without starting one or touching its idle time. */
  const running = (key: string) => {
    const session = sessions.get(key);
    return session === undefined || session.browser.hasExited() ? null : session;
  };
  /** The page the dashboard's view shows: the one that last showed a prompt. */
  const viewed = (session: Session) => (session.viewing === "portal" && session.portal !== null ? session.portal : session.sessionId);
  const send = (session: Session, method: string, params: Record<string, unknown>) =>
    session.browser.cdp.send(method, params, viewed(session)).then((sent) => (sent.isErr() ? Result.err(fromCdp("bridge", "The Discord client's page did not respond.")(sent.error)) : sent));

  /** A JPEG of the open client's page, or null when it is not open. */
  const screenshot = async (key: string): Promise<Result<Uint8Array | null, ClientBrowserError>> => {
    const session = running(key);
    if (session === null) return Result.ok(null);
    const shot = await send(session, "Page.captureScreenshot", { format: "jpeg", quality: 70 });
    if (shot.isErr()) return shot;
    const parsed = screenshotSchema.safeParse(shot.value);
    return parsed.success ? Result.ok(new Uint8Array(Buffer.from(parsed.data.data, "base64"))) : Result.err(bridgeError("The Discord client's page returned no screenshot."));
  };

  /** Sends one click, text or key to the open client's page; false when it is not open. */
  const input = async (key: string, event: ClientInput): Promise<Result<boolean, ClientBrowserError>> => {
    const session = running(key);
    if (session === null) return Result.ok(false);
    const steps: [string, Record<string, unknown>][] =
      event.kind === "click"
        ? [
            ["Input.dispatchMouseEvent", { type: "mouseMoved", x: event.x, y: event.y }],
            ["Input.dispatchMouseEvent", { type: "mousePressed", x: event.x, y: event.y, button: "left", clickCount: 1 }],
            ["Input.dispatchMouseEvent", { type: "mouseReleased", x: event.x, y: event.y, button: "left", clickCount: 1 }],
          ]
        : event.kind === "text"
          ? [["Input.insertText", { text: event.text }]]
          : (["keyDown", "keyUp"] as const).map((type) => ["Input.dispatchKeyEvent", { type, key: event.key, code: event.key, windowsVirtualKeyCode: KEY_CODES[event.key] }]);
    for (const [method, params] of steps) {
      const sent = await send(session, method, params);
      if (sent.isErr()) return sent;
    }
    return Result.ok(true);
  };

  /** Closes the account's client and deletes its profile, for logout and rejected logins. */
  const forget = (key: string) =>
    serial(key, async () => {
      const closed = await close(key);
      const forgotten = await deps.launcher.forget(key);
      return closed.isErr() ? closed : forgotten;
    });

  return { call, callIfOpen, portalIfOpen, screenshot, input, close: (key: string) => serial(key, () => close(key)), forget, open: (key: string) => sessions.has(key) } as const;
};

export type ClientSession = ReturnType<typeof create>;
export const ClientSession = { create, bootScript } as const;
