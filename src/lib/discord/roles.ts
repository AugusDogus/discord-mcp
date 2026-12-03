import { Result } from "better-result";
import { z } from "zod";
import { DiscordApiSchema as Api } from "./api-schema";
import { DiscordMfa, type MfaInput } from "./mfa";
import { DiscordPermissions, type PermissionName } from "./permissions";
import { DiscordRest, type DiscordApiError } from "./rest";

const role = z.object({
  id: Api.id,
  name: z.string(),
  color: z.number().int().default(0),
  hoist: z.boolean().default(false),
  position: z.number().int(),
  permissions: z.string().regex(/^\d+$/),
  managed: z.boolean().default(false),
  mentionable: z.boolean().default(false),
  tags: z
    .object({ bot_id: Api.id.optional(), integration_id: Api.id.optional(), premium_subscriber: z.null().optional() })
    .optional(),
});
type Role = z.infer<typeof role>;

/** A role with named permissions; `botId` marks the role Discord made for a bot when it joined. */
const serialize = (data: Role) => ({
  id: data.id,
  name: data.name,
  position: data.position,
  color: data.color,
  hoist: data.hoist,
  mentionable: data.mentionable,
  managed: data.managed,
  botId: data.tags?.bot_id ?? null,
  integrationId: data.tags?.integration_id ?? null,
  ...DiscordPermissions.describe(data.permissions),
});

export type RoleUpdate = {
  readonly name?: string;
  readonly color?: number;
  readonly hoist?: boolean;
  readonly mentionable?: boolean;
  readonly grant?: readonly PermissionName[];
  readonly revoke?: readonly PermissionName[];
};

/** Roles from highest to lowest, as Discord lists them in server settings. */
const list = async (rest: DiscordRest, guildId: string) => {
  const roles = await rest.request("list guild roles", `/guilds/${guildId}/roles`, z.array(role));
  return roles.map((all) => [...all].sort((a, b) => b.position - a.position).map(serialize));
};

/**
 * Edits one role. Permissions change only by `grant`/`revoke`, applied to the
 * role's current permissions, so bits not mentioned are kept.
 */
const update = async (
  rest: DiscordRest,
  write: <T>(action: () => Promise<Result<T, DiscordApiError>>) => Promise<Result<T, DiscordApiError>>,
  guildId: string,
  roleId: string,
  change: RoleUpdate,
  mfa: MfaInput | undefined,
) => {
  const grant = change.grant ?? [];
  const revoke = change.revoke ?? [];
  const both = grant.filter((flag) => revoke.includes(flag));
  if (both.length > 0)
    return Result.err(
      DiscordRest.error("update guild role", null, `${both.join(", ")} cannot be both granted and revoked. Nothing was changed.`),
    );
  const roles = await rest.request("read guild roles", `/guilds/${guildId}/roles`, z.array(role));
  if (roles.isErr()) return roles;
  const current = roles.value.find((item) => item.id === roleId);
  if (current === undefined)
    return Result.err(
      DiscordRest.error("update guild role", 404, `Role ${roleId} is not in guild ${guildId}. List its roles with discord_list_guild_roles. Nothing was changed.`),
    );
  const body = {
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.color === undefined ? {} : { color: change.color }),
    ...(change.hoist === undefined ? {} : { hoist: change.hoist }),
    ...(change.mentionable === undefined ? {} : { mentionable: change.mentionable }),
    ...(grant.length + revoke.length === 0 ? {} : { permissions: DiscordPermissions.apply(current.permissions, grant, revoke) }),
  };
  if (Object.keys(body).length === 0)
    return Result.err(DiscordRest.error("update guild role", null, "Give at least one change. Nothing was changed."));
  const updated = await write(() =>
    DiscordMfa.elevated(rest, mfa, (headers) =>
      rest.request("update guild role", `/guilds/${guildId}/roles/${roleId}`, role, { method: "PATCH", body, headers }),
    ),
  );
  return updated.map((data) => ({ before: serialize(current), after: serialize(data) }));
};

export const DiscordRoles = { list, update } as const;
