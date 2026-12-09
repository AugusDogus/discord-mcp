import { expect, test } from "bun:test";
import { z } from "zod";
import { PreloadedUserSettings } from "discord-protos";
import { DiscordGuildLayout } from "./guild-layout";
import { serviceHarness } from "./testing/fake-service";

test("guild layout requires a complete unique inventory", () => {
  const known = new Set(["123", "456"]);
  expect(DiscordGuildLayout.validate([{ guildIds: ["123", "456"] }], known)).toBeNull();
  for (const folders of [
    [{ guildIds: ["123"] }],
    [{ guildIds: ["123", "123"] }],
    [{ guildIds: ["999"] }],
    [{ guildIds: [] }],
  ])
    expect(DiscordGuildLayout.validate(folders, known)).not.toBeNull();
});
test("layout reads from the client's memory and saves as the client does: a PATCH of only the guild folders", async () => {
  const saved = PreloadedUserSettings.toBase64(
    PreloadedUserSettings.create({ versions: { dataVersion: 4 }, guildFolders: { folders: [{ guildIds: [123n] }], guildPositions: [123n] } }),
  );
  const h = serviceHarness([{ settings: saved }], false, {
    listGuilds: [{ id: "123", name: "test" }],
    settings: { dataVersion: 3, folders: [{ id: null, name: null, color: null, guildIds: ["123"] }], swpOptedOut: null },
  });
  expect((await h.service.getGuildLayout()).unwrap()).toEqual({ dataVersion: 3, folders: [{ id: null, name: null, color: null, guildIds: ["123"] }] });
  expect((await h.service.replaceGuildLayout([{ guildIds: ["123"] }], true)).unwrap()).toMatchObject({ dataVersion: 4, folders: [{ guildIds: ["123"] }] });
  expect(h.calls).toHaveLength(1);
  const parsed = z.object({ settings: z.string() }).strict().parse(h.calls[0]?.body);
  const patch = PreloadedUserSettings.fromBase64(parsed.settings);
  expect(patch.status).toBeUndefined();
  expect(patch.guildFolders?.folders[0]?.guildIds).toEqual([123n]);
  expect(h.statuses).toEqual([]);
});
