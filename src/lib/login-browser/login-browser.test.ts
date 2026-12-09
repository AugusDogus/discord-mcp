import { describe, expect, test } from "bun:test";
import { Result } from "better-result";
import { discordAccount } from "@/lib/db/app-schema";
import { DiscordAccountStore } from "@/lib/discord/account-store";
import { DiscordUser } from "@/lib/discord/user";
import { VaultTesting } from "@/lib/vault/testing";
import { BrowserProcess } from "./browser-process";
import { LoginBrowser } from "./login-browser";
import { createHarness, TEST_USER } from "./testing";

const qr = { kind: "qr", url: "https://discord.com/ra/test_QR-123" };
const scanned = { kind: "scanned", name: "Test User", avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png" };
// "MTIz" is "123" in base64, as a real token starts with its user ID.
const token = { kind: "token", token: "MTIz.test-token.not-real" };

describe("Discord browser login", () => {
  test("QR, scan and verified token finish in order, close the browser and consume the secret", async () => {
    const h = createHarness();
    expect((await h.login.start("123", "dark")).unwrap()).toEqual({ stage: "starting" });
    expect(h.login.canView("123")).toBe(true);
    expect(h.login.canView("456")).toBe(false);
    (await h.login.report(h.secret(), qr)).unwrap();
    expect(await h.login.poll("123")).toEqual({ stage: "qr", url: qr.url });
    (await h.login.report(h.secret(), scanned)).unwrap();
    expect(await h.login.poll("123")).toEqual({ stage: "scanned", user: { name: scanned.name, avatarUrl: scanned.avatarUrl } });
    (await h.login.report(h.secret(), token)).unwrap();
    expect(h.operations).toEqual(["launch", "verify", "save"]);
    expect(await h.login.poll("123")).toEqual({ stage: "loggedIn" });
    expect(h.closed()).toBe(1);
    expect(h.login.canView("123")).toBe(false);
    expect((await h.login.report(h.secret(), token)).isErr()).toBe(true);
    expect(JSON.stringify(await h.login.poll("123"))).not.toContain(token.token);
  });

  test("a saved login hands its profile to the account's client browser, then reports it logged in; a failed one does neither", async () => {
    const loggedIn: unknown[] = [];
    const h = createHarness({ handoff: (accountId) => `/client/handoff/${accountId}`, loggedIn: (account, login) => void loggedIn.push({ account, user: login.user.id }) });
    (await h.login.start("123", "dark")).unwrap();
    (await h.login.report(h.secret(), token)).unwrap();
    expect(h.keptAt).toEqual(["/client/handoff/account-1"]);
    expect(loggedIn).toEqual([{ account: { userId: "123", accountId: "account-1" }, user: "123" }]);
    const failed = createHarness({
      handoff: (accountId) => `/client/handoff/${accountId}`,
      save: async () => Result.err({ message: "storage failed" }),
      loggedIn: (account) => void loggedIn.push(account),
    });
    (await failed.login.start("123", "dark")).unwrap();
    expect((await failed.login.report(failed.secret(), token)).isErr()).toBe(true);
    expect(failed.keptAt).toEqual([undefined]);
    expect(loggedIn).toHaveLength(1);
  });

  test("a visible captcha shows the stream at once; unknown screens wait out the grace period", async () => {
    const h = createHarness();
    const grace = LoginBrowser.UNKNOWN_GRACE_MS;
    expect(grace).toBeGreaterThanOrEqual(15_000);
    (await h.login.start("123", "light")).unwrap();
    (await h.login.report(h.secret(), qr)).unwrap();
    (await h.login.report(h.secret(), { kind: "unknown" })).unwrap();
    h.advance(grace - 1);
    (await h.login.report(h.secret(), { kind: "unknown" })).unwrap();
    expect(await h.login.poll("123")).toMatchObject({ stage: "qr" });
    h.advance(1);
    expect(await h.login.poll("123")).toEqual({ stage: "browser", reason: "unknown" });
    (await h.login.report(h.secret(), scanned)).unwrap();
    expect(await h.login.poll("123")).toMatchObject({ stage: "scanned" });
    (await h.login.report(h.secret(), { kind: "captcha" })).unwrap();
    expect(await h.login.poll("123")).toEqual({ stage: "browser", reason: "captcha" });
    (await h.login.report(h.secret(), token)).unwrap();
    expect(await h.login.poll("123")).toEqual({ stage: "loggedIn" });
  });

  test("brief unknown transitions between Discord screens never show the stream", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    for (let step = 0; step < 10; step++) {
      (await h.login.report(h.secret(), step % 2 === 0 ? qr : scanned)).unwrap();
      for (let second = 0; second < 8; second++) {
        h.advance(1_000);
        (await h.login.report(h.secret(), { kind: "unknown" })).unwrap();
        expect((await h.login.poll("123")).stage).not.toBe("browser");
      }
    }
    await h.login.stop("123");
  });

  test("a captcha keeps the stream while it is visible, and a missing extension shows it after the grace period", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    h.advance(LoginBrowser.UNKNOWN_GRACE_MS - 1);
    expect(await h.login.poll("123")).toEqual({ stage: "starting" });
    h.advance(1);
    expect(await h.login.poll("123")).toEqual({ stage: "browser", reason: "unknown" });
    (await h.login.report(h.secret(), { kind: "captcha" })).unwrap();
    h.advance(LoginBrowser.UNKNOWN_GRACE_MS - 1);
    (await h.login.report(h.secret(), { kind: "unknown" })).unwrap();
    expect(await h.login.poll("123")).toEqual({ stage: "browser", reason: "captcha" });
    (await h.login.report(h.secret(), qr)).unwrap();
    expect(await h.login.poll("123")).toMatchObject({ stage: "qr" });
    await h.login.stop("123");
  });

  test("repeated classified reports keep a valid QR visible", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    h.advance(4_000);
    (await h.login.report(h.secret(), qr)).unwrap();
    h.advance(4_000);
    expect(await h.login.poll("123")).toMatchObject({ stage: "qr" });
    await h.login.stop("123");
  });

  test("rejects foreign QR and avatar URLs without changing the view", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    for (const url of ["https://evil.test/ra/test", "https://discord.com.evil.test/ra/test", "https://discord.com/ra/test?token=123", "http://discord.com/ra/test", "https://discord.com/ra/test/extra"]) {
      expect((await h.login.report(h.secret(), { ...qr, url })).isErr()).toBe(true);
    }
    for (const avatarUrl of ["https://evil.test/a.png", "https://cdn.discordapp.com.evil.test/a.png", "https://user@cdn.discordapp.com/a.png", "http://cdn.discordapp.com/a.png"]) {
      expect((await h.login.report(h.secret(), { ...scanned, avatarUrl })).isErr()).toBe(true);
    }
    expect(await h.login.poll("123")).toEqual({ stage: "starting" });
    await h.login.stop("123");
  });

  test("rejects wrong, missing and stale secrets, and reports from an exited browser", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    for (const secret of [null, "", "wrong-secret"]) expect((await h.login.report(secret, qr)).isErr()).toBe(true);
    h.exit();
    expect(h.login.accepts(h.secret())).toBe(false);
    expect((await h.login.report(h.secret(), token)).isErr()).toBe(true);
    expect(await h.login.poll("123")).toMatchObject({ stage: "error" });
    expect(h.operations).toEqual(["launch"]);
  });

  test("a browser is exclusive to its owner and starting twice reuses it", async () => {
    const h = createHarness();
    (await h.login.start("123", "light")).unwrap();
    (await h.login.start("123", "dark")).unwrap();
    expect((await h.login.start("456", "light")).match({ ok: () => null, err: (e) => e.reason })).toBe("busy");
    expect(h.operations).toEqual(["launch"]);
    await h.login.stop("456");
    expect(h.login.canView("123")).toBe(true);
    expect(await h.login.poll("456")).toMatchObject({ stage: "error" });
    await h.login.stop("123");
    expect((await h.login.report(h.secret(), token)).isErr()).toBe(true);
  });

  test("a login that cannot be read is an error and does not save the token", async () => {
    const h = createHarness({ verify: async (captured) => {
      const user = DiscordUser.fromToken(captured);
      return user === null ? Result.err({ message: "Discord returned a login this server cannot read." }) : Result.ok(user);
    } });
    (await h.login.start("123", "light")).unwrap();
    expect((await h.login.report(h.secret(), { kind: "token", token: "not-a-user-token" })).isErr()).toBe(true);
    expect(await h.login.poll("123")).toMatchObject({ stage: "error" });
    expect(h.operations).toEqual(["launch"]);
    expect(h.closed()).toBe(1);
  });

  test("cancelling during verification prevents a late save", async () => {
    let resolveVerify = () => {};
    const gate = new Promise<void>((resolve) => { resolveVerify = resolve; });
    const h = createHarness({ verify: async () => { await gate; return Result.ok(TEST_USER); } });
    (await h.login.start("123", "light")).unwrap();
    const reporting = h.login.report(h.secret(), token);
    await Promise.resolve();
    const stopping = h.login.stop("123");
    resolveVerify();
    expect((await reporting).isErr()).toBe(true);
    await stopping;
    expect(h.operations).toEqual(["launch"]);
    expect(h.login.canView("123")).toBe(false);
  });

  test("an abandoned browser times out and rejects later reports", async () => {
    const h = createHarness({ idleMs: 10 });
    (await h.login.start("123", "light")).unwrap();
    await Bun.sleep(30);
    expect(await h.login.poll("123")).toMatchObject({ stage: "error" });
    expect(h.closed()).toBe(1);
    expect((await h.login.report(h.secret(), token)).isErr()).toBe(true);
  });

  test("reads the account from the token without a request, then stores a sealed token", async () => {
    const database = await VaultTesting.createDb();
    try {
      const userId = await VaultTesting.createUser(database.db);
      const config = VaultTesting.vaultConfig();
      const h = createHarness({
        verify: async (captured) => {
          expect(await database.db.select().from(discordAccount)).toHaveLength(0);
          const user = DiscordUser.fromToken(captured);
          return user === null ? Result.err({ message: "unreadable" }) : Result.ok(user);
        },
        save: async (id, login) => DiscordAccountStore.saveWith(database.db, config, id, login),
      });
      (await h.login.start(userId, "light")).unwrap();
      (await h.login.report(h.secret(), token)).unwrap();
      const rows = await database.db.select().from(discordAccount);
      expect(rows[0]?.tokenEnc.startsWith("d1.")).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(token.token);
      const accountId = rows[0]?.id ?? "missing";
      expect((await DiscordAccountStore.credentialsWith(database.db, config, { userId, accountId })).unwrap()?.token).toBe(token.token);
    } finally { database.cleanup(); }
  });
});

test("Chromium uses RAM profile, extension, Wayland and explicit color scheme without debugging or fingerprint overrides", () => {
  const args = BrowserProcess.args("/dev/shm/test-profile", "/dev/shm/test-extension", "dark");
  expect(args).toContain("--password-store=basic");
  expect(args).toContain("--ozone-platform=wayland");
  expect(args).toContain("--load-extension=/dev/shm/test-extension");
  expect(args).toContain("--disable-extensions-except=/dev/shm/test-extension");
  expect(args).toContain("--force-dark-mode");
  expect(args.some((arg) => arg.includes("remote-debugging") || arg.includes("user-agent"))).toBe(false);
  expect(args.at(-1)).toBe("https://discord.com/login");
  expect(BrowserProcess.args("/dev/shm/test-profile", "/dev/shm/test-extension", "light")).toContain("--blink-settings=preferredColorScheme=1");
});
