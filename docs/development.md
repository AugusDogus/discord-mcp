# Development

Requires Bun 1.4.4. The app runs on Bun, including `bun run dev` and the Docker image: Discord's WebSocket gateways refuse connections from Node, so interaction and presence gateways require Bun (see `src/lib/discord/bun-websocket.ts`).

```sh
bun install --frozen-lockfile
cp .env.example .env.local
# Fill BETTER_AUTH_SECRET and KEY_PEPPER with separate: openssl rand -base64 32
bun run db:migrate
bun run dev
```

The dashboard signs in using Tailscale Serve's user headers. Point Serve at the development server from a host on your tailnet, and set `BETTER_AUTH_URL` to that HTTPS origin before starting it. For the standard packaged installation, follow [Self-hosting](self-hosting.md). Never use a real Discord token in tests or make a live Discord call to verify a change.

## Checks

```sh
bun test
bun run typecheck
bun run lint
bun run build
docker build -t discord-mcp:verify .
```

`bun run demo:record` re-records the README demo into `.demo/discord-mcp.mp4` (not committed). It needs ffmpeg and `bunx playwright-core install chromium`, builds the app (`DEMO_SKIP_BUILD=1` reuses `.next`) and runs it on a throwaway database. The Discord login and phone are faked and the server is kept from contacting Discord; `scripts/demo/record.ts` lists what is real and how to publish the video.

Run the Docker check when a daemon is available. Tests use `bun:test`, fake REST fetches, a fake browser launcher and extension reports, fake presence sessions and temporary SQLite databases with the real migrations. Clock injection covers presence expiry, active operations and the login stage timing (captcha and the 15-second unknown grace). HTTP MCP tests exercise tool discovery, schemas, annotations, scope challenges and confirmation guards. Logout tests cover remote failure, rejected tokens, cleanup, revoking only the logged-out account's grants and isolation between users. OAuth tests cover the approval page with zero, one and two accounts and grant binding. The migration test upgrades a database at the previous migration and checks the stored account and its grants survive. Startup tests verify secret persistence and permissions.

TypeScript is strict. Keep expected failures as `better-result` values, validate external responses with Zod, and avoid unsafe assertions. For Next.js API changes, read the installed guides under `node_modules/next/dist/docs/` first.

## Layout

| Path | Responsibility |
| --- | --- |
| `src/lib/login-browser/` | Exclusive browser lifecycle, validated reports, token verification and HTTP authorization |
| `docker/login-extension/` | MV3 content script, service worker, QR decoder and pure parsing helpers |
| `src/lib/discord/account-store.ts` | Each user's Discord accounts: sealed token/profile, presence preference, re-login refresh |
| `src/lib/discord/rest.ts` | Token-authenticated HTTP requests and rejection handling |
| `src/lib/discord/account-health.ts` | Cached `/users/@me` health |
| `src/lib/discord/gateway.ts` / `presence.ts` | On-demand gateway and idle expiry |
| `src/lib/discord/service.ts` | REST tool operations and ownership guards |
| `src/lib/discord/attachment.ts` / `attachment-uploads.ts` | Outgoing attachments: inline base64 and in-memory uploads for `PUT /api/uploads/[id]` |
| `src/lib/discord/applications.ts` / `roles.ts` / `permissions.ts` | Developer portal applications and bots, OAuth2 authorization, guild roles, permission names |
| `src/lib/discord/mfa.ts` / `secret-pickups.ts` | Two-factor retries, and one-time pickups for `GET /api/secrets/[id]` |
| `src/lib/discord/interactions.ts` / `slash-command.ts` | Interaction payloads and argument validation |
| `src/lib/discord/guild-layout.ts` | Versioned protobuf guild-folder updates |
| `src/lib/discord/guilds.ts` | Guild inventory, permission decoding and feature-derived Web Presence |
| `src/lib/discord/guild-web-presence.ts` / `user-web-presence.ts` / `web-presence-audit.ts` | Server Web Presence settings, the member's Discoverable message setting, and the cross-guild audit |
| `src/lib/discord/account-lease.ts` / `logout.ts` | Per-user serialization and logout |
| `src/lib/mcp/` | HTTP MCP tool definitions and scope guards |
| `src/lib/oauth/` | OAuth authorization server |
| `src/app/dashboard/` | QR login, Add account, Accounts and Agents UI |
| `docker/`, `Dockerfile`, `unraid/` | Standalone packaging |
| `scripts/demo/` | README demo recorder (`bun run demo:record`) |
| `src/lib/client-browser/`, `vencord/` | Opt-in Discord web client run on demand with Vencord and the bridge plugin (proof of concept) |

The tool definitions were ported from [discord-selfbot-mcp](https://github.com/AugusDogus/discord-selfbot-mcp). Its always-connected selfbot client and local-file upload code are omitted; attachments arrive as uploads or inline base64 instead (see [Agents](agents.md)). `discord.js-selfbot-v13` is no longer a dependency. `discord-protos` encodes only guild-folder updates and the Discoverable message setting; gateway sessions use Bun's built-in WebSocket client.

## Browser login development

The browser login requires Linux Chromium, a Wayland desktop, Selkies and nginx. Use the container on a Docker-capable Linux host to exercise it. A local Mac `bun run dev` still supports the rest of the app, but does not provide this desktop or `/login-browser/` stream.

`bun run build:login-extension <output-directory>` bundles `content.ts` and `service-worker.ts` with `jsqr`, Zod and the shared report schema, and copies `manifest.json`. The image builds this into `/app/login-extension`. No secret is present in that bundle. Each launch copies it into the private RAM profile and writes a mode-0600 `config.json` containing the one-time secret. The extension has no externally connectable or web-accessible resources.

The isolated content script inspects Discord every second. It rasterizes visible SVG/image QR artwork (or copies canvas pixels), decodes it with `jsqr`, and sends only the validated URL. Confirmation detection requires a phone prompt, a name and a Discord CDN avatar. A captcha counts only once an HTTPS hCaptcha or reCAPTCHA iframe is visible: nonzero size, visible and displayed, nonzero opacity up its ancestors, and inside the viewport (hCaptcha parks hidden frames off-screen first). It takes priority, and the dashboard then shows the stream with one line above it. If the server sees no known state for 15 seconds, it shows the live streamed browser, including when extension loading or selectors fail, so brief transitions between Discord screens never show it.

Token capture uses the content script's isolated-world `globalThis.localStorage.getItem("token")`, followed by JSON parsing. It runs after `/channels` is reached or the login page disappears. Discord deleting `window.localStorage` in the main world should not remove the isolated world's accessor, but token access after phone approval has not been checked against a live login here. There is no LevelDB fallback in this implementation. If this accessor stops working, update capture and its tests before relying on the image.

The service worker accepts only top-frame messages from this extension on Discord's login/channels pages, validates them again, and POSTs reports to Next's loopback endpoint with `x-login-secret`. It submits a token once; the server independently consumes that browser's authorization before verification. Do not add credential-bearing logs, page-world token bridges or captcha automation.

Tests cover report validation, secret rejection and consumption, browser ownership, cancellation during verification, idle timeout, 401 verification, REST verification followed by real database sealing, extension parsing, and process/profile cleanup using a harmless local process. They do not open Chromium or call Discord.

## Client browser (proof of concept)

With `DISCORD_MCP_CLIENT=vencord`, tools that support it read the Discord web client's own state instead of calling REST, so requests, permission checks and rollouts are the client's. So far only `discord_list_guilds` does; it gets each guild's permissions from the client's `PermissionStore`. Without the variable nothing changes and no client browser starts.

- `vencord/build.ts` builds Vencord's Chromium extension from a pinned commit (`VENCORD_COMMIT`) with `vencord/plugin` added as a required user plugin, and `--typecheck` runs Vencord's `tsc` over it. Run it with `bun vencord/build.ts .vencord-extension`; it needs git and Node 22 with npx. The Docker image builds it in its own stage into `/app/vencord-extension`. Vencord is GPL-3.0, which can be combined with this AGPL-3.0 project. Bump the pin to take Vencord's fixes after Discord updates.
- The plugin exposes one function on a symbol-keyed global that answers from the client's stores. It never reads or returns the token.
- The client connects invisible, without changing the account's saved status, so other devices are unaffected. The plugin dispatches the client's own `FORCE_INVISIBLE` action and patches the client so focusing the window does not end it, and so the first gateway identify carries `invisible` (as the client's identifies after a reconnect do). Discord's `fast-connect` script would identify before Vencord loads, with no presence, so the session would start with the saved status; `client-session.ts` blocks it with the DevTools `Fetch` domain, and the client falls back to identifying itself. `ready` reports whether the identify went through the patch and the client's status is invisible; if not, the browser is closed before any tool runs, and every later bridge call checks the status again.
- `src/lib/client-browser/` starts one Chromium per Discord account on the first call (`launcher.ts`). It runs a normal Chromium on its own Xvfb display, which nothing streams and which stops with the browser; `DISCORD_MCP_CLIENT_DISPLAY=headless` is for development machines without Xvfb. The server controls it only through `--remote-debugging-pipe` (`cdp.ts`), so no port is opened and no HTTP bridge exists. Each launch loads a fresh copy of the extension inside the profile: Chrome writes Vencord's indexed `declarativeNetRequest` rules into the unpacked extension's folder, so loading the read-only `/app/vencord-extension` fails ("Internal error while parsing rules"), and a windowed Chromium then stops answering on the pipe.
- Each account keeps one profile in `/dev/shm/discord-mcp-client/profiles/<account id>` between launches, so Discord sees the same browser return. After a successful QR login the login browser's profile, without its extension and secret, moves to `handoff/<account id>` and the next launch adopts it, so the client is the browser the user logged in with. The profile holds the Discord token in plain text in RAM. Logout and a rejected login delete it; container startup clears the directory.
- `client-session.ts` sets the stored token from an isolated world before Discord's scripts run unless the profile already holds it, opens `https://discord.com/app`, waits up to 60 seconds for the client to be logged in and invisible, refuses a client logged in as another user, removes the login script, and closes the browser after an idle time drawn from 90 to 240 seconds for each session.

Not yet verified or decided:

- One owner-approved live check on 2026-12-03, in the Docker image on a Linux host: the QR login's profile was handed off and adopted, `discord_list_guilds` returned 175 guilds from the client's stores 7 seconds after a cold start, the client passed its own invisible check, and the browser and its Xvfb display stopped after about 160 idle seconds, leaving a 135 MB profile. Whether other users saw the account stay offline was not observed. Memory per account and Discord's longer-term response to this client are unknown. Writes do not use the client yet; going online for writes when an account has presence on write is not implemented.
- If Discord serves the fast-connect script from a service worker cache, the `Fetch` block may miss it; the `ready` check then closes the client, but the session may already have shown the saved status briefly.
- Vencord's required NoTrack plugin blocks Discord's analytics and metrics and hides the client-mod check; Vencord also removes discord.com's content security policy in that browser.
- `scripts/client-browser/smoke.ts` checks the launcher, pipe, login script, fast-connect block and bridge against a real Chrome on a local fake page, without Discord. It passed with Google Chrome 158 on macOS (headless), and failed closed as expected when the fast-connect stand-in was not blocked. That Chrome ignores `--load-extension`, so loading Vencord itself was not exercised there. A Chrome for Testing build on the same Mac hung before answering on the pipe.

## Verification limits and deployment checks

The image was built with `docker build -t discord-mcp:verify .` on Docker Desktop (Linux x86_64), then run on `127.0.0.1:3920` with 1 GiB shared memory and temporary data. These checks passed:

- s6 startup, Bun as the configured unprivileged user, generated private secrets, migrations, healthy nginx, Next on `127.0.0.1:3100`, and Selkies on loopback only.
- Restart and recreation with the same data preserved the app session and did not duplicate the recorded migration. No Discord account was stored.
- The real container Chromium loaded Discord's logged-out login page. The bundled extension decoded its QR and reported it through the secret-protected loopback endpoint; the dashboard rendered its own crisp SVG.
- A separate isolated logged-out browser confirmed the live QR panel selectors and decoded the current SVG using the extension's exact QR reader. The Selkies WebSocket streamed the container's login screen successfully.
- Stream assets and API requests returned 401 for anonymous users, 403 for another app user, and 200 for the owner; a competing login returned 409. The internal report route returned 404 through nginx.
- Cancellation closed Chromium, deleted the RAM profile including the extension config and crash data, and rejected the old report secret with 403. Chromium did not create persistent configuration outside that profile after the crash-path fix.
- Compose configuration and Unraid XML parsed, and the extension, startup and migration bundles compiled. The verification container, anonymous volumes, temporary data and browser tabs were removed afterward.

No real Discord login or token-authenticated API request was made. Scan confirmation and captcha selectors, isolated-world token capture after approval, and the full phone approval path remain unverified. They require a manual check with the owner on the deployment host. The 15-minute timeout is covered by the state-machine test with a shorter injected duration; the full wall-clock timeout was not waited out in Docker.

After building on the server:

1. Confirm the image starts as the configured PUID/PGID, generates or reuses secrets, migrates successfully, and serves nginx on port 3000 while Bun listens only on `127.0.0.1:3100`.
2. Confirm `/dev/shm` has 1 GiB available, the browser profile is created there with private permissions, and the browser follows the page's light/dark scheme.
3. Open an unpaired dashboard. Check the crisp QR, scan-to-avatar transition, phone approval, and arrival at Accounts/Agents. If Discord asks for a captcha, confirm the stream appears only once the captcha is visible, solve it and confirm completion. Add a second account and approve an agent for each.
4. Check that signed-out users and another app user cannot fetch stream assets or upgrade its WebSocket, that another user receives a busy error during login, and that `/api/internal/login-report` returns 404 through nginx.
5. Check that finishing, leaving the page, retrying and the 15-minute timeout close Chromium and remove the profile, including `config.json`. Confirm the saved account still works after a container restart.

The app's existing private Discord REST operations, cross-session presence rules and each example client's live OAuth setup are also outside this local verification.
