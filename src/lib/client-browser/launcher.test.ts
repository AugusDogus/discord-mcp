import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientLauncher } from "./launcher";

const exists = (path: string) => stat(path).then(() => true, () => false);
const waitFor = async (path: string) => {
  for (let attempt = 0; attempt < 500 && !(await exists(path)); attempt++) await Bun.sleep(10);
};

/** Fake Chromium and Xvfb: processes with the same lifecycle, no browser and no network. */
const fixture = async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-client-launcher-test-"));
  const chromiumPath = join(directory, "fake-chromium");
  const xvfbPath = join(directory, "fake-xvfb");
  await writeFile(chromiumPath, `#!/bin/sh\nprintf "%s\\n" "$DISPLAY" "$*" > "${directory}/chromium-env"\nexec sleep 60\n`);
  await writeFile(xvfbPath, `#!/bin/sh\ntrap 'touch "${directory}/xvfb-stopped"; exit 0' TERM\necho 99\nsleep 60 &\nwait\n`);
  await chmod(chromiumPath, 0o700);
  await chmod(xvfbPath, 0o700);
  const extensionPath = join(directory, "vencord");
  await mkdir(extensionPath);
  await writeFile(join(extensionPath, "manifest.json"), "{}");
  const profileRoot = join(directory, "client");
  const launcher = ClientLauncher.create({ chromiumPath, profileRoot, extensionPath, display: { kind: "xvfb", xvfbPath }, stopTimeoutMs: 500 });
  return { directory, profileRoot, launcher, cleanup: () => rm(directory, { recursive: true, force: true }) };
};

test("launch adopts the profile the login browser handed off, keeps it after close, and runs on its own Xvfb display", async () => {
  const f = await fixture();
  try {
    const handoff = ClientLauncher.handoffDir(f.profileRoot, "account-1");
    expect(handoff).toBe(join(f.profileRoot, "handoff", "account-1"));
    if (handoff === null) return;
    await mkdir(handoff, { recursive: true });
    await writeFile(join(handoff, "logged-in"), "from the login browser");
    const browser = (await f.launcher.launch("account-1")).unwrap();
    const profile = join(f.profileRoot, "profiles", "account-1");
    await waitFor(join(f.directory, "chromium-env"));
    const [display, args] = (await readFile(join(f.directory, "chromium-env"), "utf8")).trim().split("\n");
    expect(display).toBe(":99");
    expect(args).toContain(`--user-data-dir=${profile}`);
    expect(args).toContain("--ozone-platform=x11");
    expect(args).not.toContain("--headless=new");
    // Chrome writes indexed declarativeNetRequest rules into an unpacked extension's folder, so it loads a writable copy.
    expect(args).toContain(`--load-extension=${join(profile, "vencord-extension")}`);
    expect(await readFile(join(profile, "vencord-extension", "manifest.json"), "utf8")).toBe("{}");
    expect(await readFile(join(profile, "logged-in"), "utf8")).toBe("from the login browser");
    expect(await exists(handoff)).toBe(false);
    expect((await stat(join(f.profileRoot, "profiles"))).mode & 0o777).toBe(0o700);
    (await browser.close()).unwrap();
    expect(browser.hasExited()).toBe(true);
    expect(await exists(join(f.directory, "xvfb-stopped"))).toBe(true);
    expect((await readdir(profile)).sort()).toEqual(["logged-in", "vencord-extension"]);
  } finally {
    await f.cleanup();
  }
});

test("forget deletes the kept and handed-off profiles; an invalid account key starts nothing", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.profileRoot, "profiles", "account-1"), { recursive: true });
    await mkdir(join(f.profileRoot, "handoff", "account-1"), { recursive: true });
    (await f.launcher.forget("account-1")).unwrap();
    expect(await readdir(join(f.profileRoot, "profiles"))).toEqual([]);
    expect(await readdir(join(f.profileRoot, "handoff"))).toEqual([]);
    const result = await f.launcher.launch("../escape");
    expect(result.isErr() && result.error.reason).toBe("launch");
    expect(ClientLauncher.handoffDir(f.profileRoot, "../escape")).toBeNull();
    expect(await exists(join(f.directory, "chromium-env"))).toBe(false);
  } finally {
    await f.cleanup();
  }
});
