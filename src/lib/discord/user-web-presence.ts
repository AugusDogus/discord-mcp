import { Result } from "better-result";
import { PreloadedUserSettings } from "discord-protos";
import { z } from "zod";
import type { DiscordMemory } from "./memory";
import { DiscordRest } from "./rest";

/**
 * The member-level "Show my message content from Discoverable channels on web
 * pages" switch (User Settings > Data & Privacy). The Discord client stores it
 * inverted, as `privacy.swp_message_promotion_opted_out` (protobuf field 35, a
 * BoolValue) in the preloaded user settings at `/users/@me/settings-proto/1`.
 *
 * Unset means Discord's default applies. The client learns that default and
 * whether the switch is locked (teen accounts) only from the gateway READY
 * payload (`swp_message_promotion_default_opted_out`, `..._locked`). The value
 * is read from the client's memory; a change is saved as the client saves
 * settings: a PATCH carrying only the changed field.
 */
const PATH = "/users/@me/settings-proto/1";
const responseSchema = z.object({ settings: z.string(), out_of_date: z.boolean().optional() });
const DEFAULT_NOTE =
  "Never changed on this account, so Discord's default applies: off in the EU, UK, Canada, Brazil, Australia and South Korea, on elsewhere, and always off for teen accounts. discord-mcp does not read which default Discord applies to this account.";
const EXPLICIT_NOTE =
  "Covers Channel Messages in every Discoverable server; Channel Summaries are controlled by server admins. Discord keeps this off for teen accounts regardless of the saved value.";

const failure = (operation: string, message: string) => DiscordRest.error(operation, null, message);

const decode = (operation: string, encoded: string) =>
  Result.try({
    try: () => {
      const settings = PreloadedUserSettings.fromBase64(encoded);
      return {
        dataVersion: settings.versions?.dataVersion ?? 0,
        optedOut: settings.privacy?.swpMessagePromotionOptedOut?.value ?? null,
      };
    },
    catch: () => failure(operation, "Discord returned unreadable user settings. Nothing was changed. Try again later."),
  });

const serialize = (optedOut: boolean | null) =>
  optedOut === null
    ? { source: "default" as const, showMessageContent: null, note: DEFAULT_NOTE }
    : { source: "explicit" as const, showMessageContent: !optedOut, note: EXPLICIT_NOTE };
export type UserWebPresenceSetting = ReturnType<typeof serialize>;

const read = async (memory: DiscordMemory) => {
  const settings = await memory.settings("read Discoverable message setting");
  return settings.isErr() ? settings : Result.ok({ dataVersion: settings.value.dataVersion, optedOut: settings.value.swpOptedOut });
};
const get = async (memory: DiscordMemory) => {
  const current = await read(memory);
  return current.isErr() ? current : Result.ok(serialize(current.value.optedOut));
};

/** A settings-proto patch that carries only this one privacy field. */
const encodePatch = (show: boolean) =>
  PreloadedUserSettings.toBase64(
    PreloadedUserSettings.create({ privacy: { swpMessagePromotionOptedOut: { value: !show } } }),
  );

/** Saves the switch as the client saves a settings change (it sends a data version only for offline edits). */
const write = async (rest: DiscordRest, show: boolean) => {
  const operation = "update Discoverable message setting";
  const updated = await rest.request(operation, PATH, responseSchema, {
    method: "PATCH",
    body: { settings: encodePatch(show) },
  });
  if (updated.isErr()) return updated;
  if (updated.value.out_of_date)
    return Result.err(
      failure(operation, "Your Discord settings changed in another client, so nothing was saved. Read the setting again before retrying."),
    );
  const saved = await decode(operation, updated.value.settings);
  return saved.isErr() ? saved : Result.ok(serialize(saved.value.optedOut));
};

export const DiscordUserWebPresence = { read, get, write, serialize, encodePatch } as const;
