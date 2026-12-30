# Agents

Add `https://<machine>.<tailnet>.ts.net:6443/api/mcp` as a Streamable HTTP MCP server. The agent must be able to reach your tailnet. The app implements OAuth discovery, dynamic client registration, PKCE S256, rotating refresh tokens and per-client revocation. Approve access in the browser when prompted.

## Clients

Claude Code:

```sh
claude mcp add --transport http discord https://<machine>.<tailnet>.ts.net:6443/api/mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.discord]
url = "https://<machine>.<tailnet>.ts.net:6443/api/mcp"
```

Then run `codex mcp login discord`.

Cursor, in its MCP configuration:

```json
{
  "mcpServers": {
    "discord": {
      "url": "https://<machine>.<tailnet>.ts.net:6443/api/mcp"
    }
  }
}
```

For OpenCode, use a remote MCP entry with this URL and complete its OAuth flow. For a self-hosted Executor or another MCP gateway, add the same URL as a remote server from a tailnet-connected installation. Client setup examples are configuration references; live client authorization has not been verified in this implementation pass.

The dashboard lists authorized clients under **Agents**, each with the Discord account it uses. **Revoke** disconnects one client. **Log out** on an account signs that Discord session out and disconnects the agents that use it; other accounts and their agents are not affected. Reconnecting after logout requires new approval.

## Several Discord accounts

Log in to each account from the dashboard: **Add account** opens the same browser login. Logging in to an account that is already stored refreshes its login instead of adding it twice, and keeps its agents connected.

Every agent connection (one OAuth approval) acts as exactly one Discord account. Tools have no account argument. When you have more than one account, the approval page asks which account the connection uses; with one, it uses that account without asking. With none, it sends you to log in first and then returns to the approval.

To reach two accounts from Executor, add discord-mcp as an account twice. Each time, approve in the browser and pick a different Discord account on the approval page. Executor then lets a call choose between its two discord-mcp accounts. Other clients work the same way: connect the server once per Discord account.

If you log out an account, its connections stop working. Their requests fail with an error saying the account was logged out of discord-mcp. Reconnect discord-mcp in that MCP client and pick an account on the approval page.

## Scopes and tools

`discord:read` permits all read tools. `discord:write` permits actions as your account. Scopes are checked both at the HTTP layer and inside each tool. A write grant does not imply read access. Tools with internal reads still require only their declared write scope, for example checking ownership before deleting a message.

Every tool runs in the account's own Discord client, which discord-mcp starts on the first call and closes after a few idle minutes (see [Presence](#presence)). The first call after it closed takes a few seconds longer.

Call `get_status` first. It reports the connection's own Discord account. It returns `kind: "login"` when that account needs to be logged in again (with the stored account when Discord rejected its token). A connected account reports `health: "verified"` (its client is open and logged in), `"idle"` (its client is closed; the login is checked the next time a tool uses it) or `"unknown"`, its profile, presence preference and last verification time. A 401 marks that account's login rejected and closes its client; the dashboard marks the account signed out until you log in to it again with **Add account**, which restores its connections. Other failures preserve the account and report unknown health.

| Tool | Scope | Purpose |
| --- | --- | --- |
| `get_status` | read | The connection's account and cached token health |
| `discord_get_account` | read | Stored account profile and presence preference |
| `discord_list_guilds` | read | Guild inventory with member counts, the account's permission bitfield, owner/administrator/manageGuild flags, `discoverable`, `canChangeWebPresence` (Discoverable and Manage Server) and guild-level Web Presence; `onlyAdministrable: true` keeps guilds the account owns or holds Administrator in |
| `discord_list_guild_channels` | read | Channels in a guild |
| `discord_list_dms` | read | DMs and group DMs |
| `discord_get_user` | read | User profile |
| `discord_fetch_messages` | read | Up to 100 messages, with before/after cursors |
| `discord_list_forum_posts` | read | A forum's posts, active and archived, 25 per page, with titles, authors, tags and state, plus the forum's available tags |
| `discord_fetch_message` | read | One message |
| `discord_search_messages` | read | Discord server-side search of a whole server (`guildId`) or one channel or DM (`channelId`), with author, content and other filters |
| `discord_get_poll_results` | read | Vote counts per answer of a poll, optionally with each answer's voters |
| `discord_get_guild_layout` | read | Ordered guild folders |
| `discord_list_guild_roles` | read | A server's roles, highest first, with permissions by name; a bot's own role has `botId` |
| `discord_list_applications` | read | The account's developer portal applications with redirects, install settings and bot profile; never secrets |
| `discord_get_application` | read | One application's settings |
| `discord_get_guild_web_presence` | read | A Discoverable guild's Web Presence: Channel Summaries and Channel Messages on the web, with included, excluded and ineligible channels |
| `discord_get_user_web_presence_setting` | read | The account's "Show my message content from Discoverable channels on web pages" setting |
| `discord_audit_web_presence` | read | Which guilds are Discoverable, which the account can administer, and whether each web feature is on |
| `discord_open_dm` | write | Open or retrieve a DM |
| `discord_send_message` | write | Send or reply with text, up to 10 attachments, or both; optionally silently |
| `discord_create_attachment_upload` | write | One-time upload URL for a file to attach to `discord_send_message` or `discord_create_forum_post` |
| `discord_create_forum_post` | write | Post in a forum: title, opening message with text, attachments or both, and tags |
| `discord_create_poll` | write | Post a native poll: question (up to 300 characters), 1 to 10 answers (up to 55 characters, optional emoji), 1 to 768 hours, single or multiple choice, optional message text |
| `discord_end_poll` | write | End your own poll early; requires `confirm: true` |
| `discord_edit_own_message` | write | Edit a message sent by your account |
| `discord_delete_own_message` | write | Permanently delete your own message; requires `confirm: true` |
| `discord_add_reaction` | write | React as your account |
| `discord_remove_own_reaction` | write | Remove your reaction |
| `discord_create_thread` | write | Start a thread from a message |
| `discord_update_thread` | write | Rename, archive or lock a thread |
| `discord_invoke_slash_command` | write | Invoke an application command with positional string arguments |
| `discord_click_button` | write | Click an enabled component by custom ID |
| `discord_select_menu` | write | Select valid menu values by custom ID |
| `discord_join_guild` | write | Join by invite; requires `confirm: true` |
| `discord_leave_guild` | write | Leave a guild you do not own; requires `confirm: true` |
| `discord_replace_guild_layout` | write | Replace the full ordered layout; requires `confirm: true` |
| `discord_update_guild_role` | write | Rename or recolor a role, or `grant`/`revoke` permissions by name keeping the rest; requires `confirm: true` |
| `discord_update_application` | write | Name, description, icon, OAuth2 redirect URIs, public or private, install links, interactions endpoint, links and tags |
| `discord_update_application_bot` | write | The bot's username, avatar and banner |
| `discord_reset_application_secret` | write | New client secret, revoking the old ones, delivered by one-time pickup URL; requires `confirm: true` |
| `discord_reset_application_bot_token` | write | New bot token, revoking the old ones, delivered by one-time pickup URL; requires `confirm: true` |
| `discord_authorize_application` | write | Approve an OAuth2 authorization as your account: add a bot to a server, or complete a "Sign in with Discord" flow; requires `confirm: true` |
| `discord_create_application` | write | Create a new application and bot; Discord asks for a captcha, which you solve on the dashboard; requires `confirm: true` |
| `discord_set_guild_web_presence` | write | Turn either web feature on or off and include or exclude channels; a dry run unless `confirm: true` |
| `discord_set_user_web_presence_setting` | write | Show or hide your message content on Discoverable server web pages; a dry run unless `confirm: true` |

Names, input schemas and behavior annotations follow [discord-selfbot-mcp](https://github.com/AugusDogus/discord-selfbot-mcp), except attachments. This server is remote and cannot read paths on your agent's computer, so `attachmentPaths` is replaced by `attachments`, an array of up to 10 entries, each either `{ uploadId }` or `{ filename, data }`. A message needs text, attachments or both. Fetch tools include attachment URLs and metadata.

To attach a file from the agent's machine:

1. Call `discord_create_attachment_upload` with the `filename` Discord should show (its extension picks the preview, for example `clip.mp4`). It returns `uploadId`, `uploadUrl`, the `x-upload-token` header and a ready `curl` command.
2. PUT the raw bytes to `uploadUrl` with that header, for example `curl --fail-with-body -T clip.mp4 -H 'x-upload-token: <token>' '<uploadUrl>'`. The machine running the PUT must reach the server's tailnet address; an MCP gateway such as Executor only relays the tool calls.
3. Call `discord_send_message` (or `discord_create_forum_post`) with `attachments: [{ "uploadId": "<uploadId>" }]`, and `content` only if you want text.

Uploads hold up to 50 MiB each, expire 15 minutes after creation and are removed once a message carrying them is sent. Only the Discord account of the connection that created an upload can send it, and each account holds at most 10 at a time. A failed send keeps its uploads until they expire, so a retry can reuse them.

Bytes the agent already holds, such as a file another tool returned inside an Executor program, can go inline as `{ filename, data }` in standard or URL-safe base64 (a `data:` URL also works), up to 10 MiB per message in total. Discord's own limit is 10 MiB per file without Nitro, 50 MiB with Nitro Basic and 500 MiB with Nitro, and 50 or 100 MiB in servers boosted to level 2 or 3. When Discord refuses a file as too large, the error lists these limits and nothing is sent. The server does not fetch files from URLs.

Forums (channel type 15, and media channels, type 16) have no messages of their own: `discord_fetch_messages` on one returns an error that points to its posts. `discord_list_forum_posts` lists posts with the client's thread search, newest activity first (or by creation), filtered to active or archived posts or by tag, and pages with `offset` and the returned `nextOffset`. Each post's `threadId` is a channel ID for `discord_fetch_messages`. The result also lists the forum's `availableTags` and whether it `requiresTag`. `discord_create_forum_post` takes a `title`, the opening message's `content` and `attachments` (either is enough) and up to 5 `tagIds`. The client uploads the files to Discord's storage first, then creates the post. A forum that requires a tag refuses a post without one, and an unknown tag is refused; both errors list the forum's tags, and nothing is uploaded or posted. It returns the post's `threadId` and `url`.

## Developer portal, roles, captchas and two-factor

Agents can manage your own Discord applications: create one, then set OAuth2 redirect URIs, icon, description, whether the bot is public, install links, the bot's name, avatar and banner, and reset the client secret or bot token. These tools run in Discord's developer portal, opened in the account's client browser, so the requests are the portal's own. `discord_authorize_application` approves Discord's consent screen as your account, to add a bot to a server with named permissions or to finish a website's "Sign in with Discord" flow from a script that holds the site's cookies.

Images (icons, avatars, banners) are PNG, JPEG, GIF or WebP, uploaded first with `discord_create_attachment_upload` and passed as `{ uploadId }`, or inline as `{ data }` in base64. The type is read from the file's bytes. `null` removes an image.

A new client secret or bot token is never returned in a tool result. The reset tool holds it in server memory and returns a one-time pickup URL with an `x-pickup-token` header and a `curl` command that saves it to a file. The pickup works once and expires after 15 minutes; a restart discards it. The new secret is active at Discord either way, so if the pickup is lost, reset again.

When Discord asks for a captcha (always when creating an application; sometimes when joining a server or messaging someone new) or for two-factor verification (usually for secret and token resets), it shows its own prompt in the account's Discord client, as it would for you. The tool then returns an error saying so. Open the discord-mcp dashboard: the account shows its client live, and you answer the prompt there by clicking and typing. The client finishes the action by itself. For a secret or token reset, call the tool again afterwards to receive the pickup (Discord accepts the retry for a few minutes without asking again). For anything else, check the result before repeating it, or it may happen twice. discord-mcp never solves a captcha itself. A prompt does not sign the account out; only a rejected token does.

`discord_update_guild_role` changes permissions by name: `grant` adds and `revoke` removes, and every other bit is kept, including ones this server does not name. For example, revoke `ADMINISTRATOR` from a bot added with an Administrator invite.

Successful tool results also carry `structuredContent`: objects as they are, lists as `{ items }`.

## Message behavior

Messages are sent by the client's own send, as its chat box does. A message that mentions someone, a role or `@everyone`/`@here` pings no one unless `allowMentions: true`, and replies never ping the replied-to author unless it is set; other messages are sent exactly as the client would. Edits send only the new content, like the client. Destructive calls reject `confirm: false` before requesting a target; the Web Presence setters instead read the target and return a dry run. Guild layout replacement requires every current guild exactly once, and saves only guild folders and ordering, as the client saves a settings change.

## Web Presence

Discoverable servers can publish AI Channel Summaries and public Channel Messages on Server Web Pages and in search engines. The tools use the endpoints the Discord web client uses; Discord does not document them, so they may change without notice.

- **Server settings** (Server Settings > Community > Web Presence) are `GET` and `PATCH /guilds/{id}/discoverable-content`, holding `channel_summaries` and `channel_messages`, each `{ enabled, channels: [{ channel_id, eligible, included }] }`. Before any Web Presence request, both tools look the guild up in the account's guild list and stop unless the account is a member, the guild is Discoverable and the account has Manage Server. That is the Discord client's own rule for showing and fetching these settings, so the tools never call the endpoint where the client would not. Discord's help says only the owner and Administrator members can change them, so a Manage Server member may still get a 403, which the tools explain. Bots cannot change them, but this server acts as the user. Changes send only what differs, like the client: `enabled` when toggled and `{ channel_id, included }` for eligible channels whose inclusion changes. Channels must appear in the feature's list and be eligible.
- **Rollout experiment:** the client also fetches the settings only for guilds in Discord's `2026-10-pinot-admin` guild experiment. The tools do not evaluate experiments, so a guild outside the rollout can still receive one request, which returns an error the tools report as not rolled out.
- **Guild-level state for any member** comes from the guild's features: a Discoverable guild has a feature on unless it carries `SWP_CHANNEL_SUMMARIES_DISABLED` or `SWP_CHANNEL_MESSAGES_DISABLED`. The client uses the same rule. `discord_list_guilds` and the audit report it for guilds the account cannot administer.
- **Your own setting** (User Settings > Data & Privacy, "Show my message content from Discoverable channels on web pages") is `privacy.swp_message_promotion_opted_out` in the settings protobuf at `/users/@me/settings-proto/1`, stored inverted. Until it is first changed, `source` is `"default"` and `showMessageContent` is null: Discord's regional default applies (off in the EU, UK, Canada, Brazil, Australia and South Korea) and teen accounts are locked off. The client learns that default and the lock only from the gateway READY event, which discord-mcp does not read. The setting is read from the client's memory, and the setter saves only that field, as the client saves a settings change.

Both setters read the current value first. Without `confirm: true` they return `result: "dry_run"` with the changes they would make and send no write. With it they return `"applied"` and the saved value, or `"unchanged"` when nothing differs. The audit makes one settings request per guild where `canChangeWebPresence` is true and reads the other guilds' state from their features; a failure there is reported on that guild (`source: "settings_unreadable"`) with its features instead of failing the audit. These tools were built against the web client's code and tested with fakes.

Interactions return `submitted: true` after Discord accepts the request. Fetch messages to read the result. Completing modals, attachment arguments and command autocomplete are unavailable; use Discord for those. Slash arguments support strings, numbers, booleans, IDs and declared choices, including subcommands. Failures are returned explicitly. Writes are never retried automatically because they may already have reached Discord.

## Presence

Each account's Discord client runs only while agents use it: the first tool call starts it (a few seconds), and it closes after 90 to 240 idle seconds (15 minutes while a captcha or two-factor prompt waits for you). It connects **invisible**, without changing your saved status, so your other devices are unaffected and others see you as they otherwise would. If the client cannot be kept invisible, it is closed before any tool runs.

Reads, interactions (slash commands, buttons, menus) and writes all use that invisible client. Messages are never marked read: the client fetches history without opening the channel.

**Show me online when an agent sends or reacts** is a setting on each account and is off by default. When enabled, an agent write lifts the client's invisibility for three minutes after the last write (your saved status then applies, so a saved "invisible" stays invisible), then it goes back to invisible. Turning the setting off ends that at once. discord-mcp never changes your saved Discord status.

How Discord merges presence from several simultaneous sessions has not been verified live.
