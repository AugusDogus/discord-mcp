import { Result } from "better-result";
import { z } from "zod";
import { DiscordApiSchema as Api } from "./api-schema";
import { DiscordMfa, type MfaInput } from "./mfa";
import { DiscordPermissions, type PermissionName } from "./permissions";
import { DiscordRest, type DiscordApiError } from "./rest";

/**
 * The account's own Discord applications, as the developer portal edits them:
 * settings, OAuth2 redirects, install settings, the bot's profile, and
 * resetting the client secret or bot token. Creating an application is not
 * here because Discord puts a captcha in front of it.
 */

const installParams = z.object({ scopes: z.array(z.string()), permissions: z.string() });
const application = z.object({
  id: Api.id,
  name: z.string(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  flags: z.number().int().optional(),
  redirect_uris: z.array(z.string()).nullable().optional(),
  bot_public: z.boolean().optional(),
  bot_require_code_grant: z.boolean().optional(),
  install_params: installParams.nullable().optional(),
  custom_install_url: z.string().nullable().optional(),
  integration_types_config: z
    .record(z.string(), z.object({ oauth2_install_params: installParams.nullable().optional() }).nullable())
    .optional(),
  interactions_endpoint_url: z.string().nullable().optional(),
  terms_of_service_url: z.string().nullable().optional(),
  privacy_policy_url: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  verify_key: z.string().optional(),
  bot: Api.user.extend({ banner: z.string().nullable().optional() }).optional(),
});
type Application = z.infer<typeof application>;

const install = (params: z.infer<typeof installParams> | null | undefined) =>
  params ? { scopes: params.scopes, ...DiscordPermissions.describe(params.permissions) } : null;

/** Integration type keys Discord uses in `integration_types_config`. */
const CONTEXTS = { guild: "0", user: "1" } as const;

const serialize = (data: Application) => ({
  id: data.id,
  name: data.name,
  description: data.description ?? null,
  iconUrl: data.icon ? `https://cdn.discordapp.com/app-icons/${data.id}/${data.icon}.png` : null,
  flags: data.flags ?? 0,
  redirectUris: data.redirect_uris ?? [],
  public: data.bot_public ?? null,
  requireCodeGrant: data.bot_require_code_grant ?? null,
  installParams: install(data.install_params),
  customInstallUrl: data.custom_install_url ?? null,
  installContexts: Object.fromEntries(
    Object.entries(CONTEXTS).map(([context, key]) => {
      const config = data.integration_types_config?.[key];
      return [context, config === undefined || config === null ? null : { installParams: install(config.oauth2_install_params) }];
    }),
  ),
  interactionsEndpointUrl: data.interactions_endpoint_url ?? null,
  termsOfServiceUrl: data.terms_of_service_url ?? null,
  privacyPolicyUrl: data.privacy_policy_url ?? null,
  tags: data.tags ?? [],
  publicKey: data.verify_key ?? null,
  bot: data.bot
    ? {
        id: data.bot.id,
        username: data.bot.username,
        avatarUrl: data.bot.avatar ? `https://cdn.discordapp.com/avatars/${data.bot.id}/${data.bot.avatar}.png` : null,
        bannerUrl: data.bot.banner ? `https://cdn.discordapp.com/banners/${data.bot.id}/${data.bot.banner}.png` : null,
      }
    : null,
});

type Install = { readonly scopes: readonly string[]; readonly permissions: readonly PermissionName[] };
export type ApplicationUpdate = {
  readonly name?: string;
  readonly description?: string | null;
  /** A `data:` URL, or null to remove the icon. */
  readonly icon?: string | null;
  readonly redirectUris?: readonly string[];
  readonly public?: boolean;
  readonly requireCodeGrant?: boolean;
  /** Per install context: its Discord-provided install link parameters, or null for no Discord-provided link. */
  readonly installContexts?: { readonly guild?: Install | null; readonly user?: Install | null };
  readonly interactionsEndpointUrl?: string;
  readonly termsOfServiceUrl?: string | null;
  readonly privacyPolicyUrl?: string | null;
  readonly tags?: readonly string[];
};
export type BotUpdate = {
  readonly username?: string;
  /** `data:` URLs, or null to remove. */
  readonly avatar?: string | null;
  readonly banner?: string | null;
};
export type Authorization = {
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly guildId?: string;
  readonly permissions?: readonly PermissionName[];
  readonly integrationType: "guild" | "user";
  readonly responseType?: "code" | "token";
  readonly redirectUri?: string;
  readonly state?: string;
  readonly codeChallenge?: string;
};

type Write = <T>(action: () => Promise<Result<T, DiscordApiError>>) => Promise<Result<T, DiscordApiError>>;
const unchanged = (operation: string) =>
  Result.err(DiscordRest.error(operation, null, "Give at least one change. Nothing was changed."));
const defined = (entries: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

/**
 * Application tools. `rest` is the developer portal's own page (its requests
 * carry the portal's headers, as when you use it); `app` is the main Discord
 * web app, whose OAuth2 consent screen `authorize` stands in for.
 */
const create = (rest: DiscordRest, app: DiscordRest, write: Write) => {
  const get = (applicationId: string) =>
    rest.request("get application", `/applications/${applicationId}`, application.transform(serialize));
  return {
    /** A new personal application, created as the portal's New Application dialog does; Discord asks for a captcha. */
    create: (name: string) =>
      write(() =>
        rest.request("create application", "/applications", application.transform(serialize), { method: "POST", body: { name } }),
      ),
    list: () =>
      rest.request(
        "list applications",
        "/applications",
        z.array(application).transform((all) => all.map(serialize)),
        { query: new URLSearchParams({ with_team_applications: "true" }) },
      ),
    get,
    update: async (applicationId: string, change: ApplicationUpdate, mfa: MfaInput | undefined) => {
      let integrationTypes: Record<string, unknown> | undefined;
      if (change.installContexts !== undefined) {
        // Discord replaces the whole map, so start from the current one.
        const current = await rest.request("get application", `/applications/${applicationId}`, application);
        if (current.isErr()) return current;
        integrationTypes = { ...current.value.integration_types_config };
        for (const [context, key] of Object.entries(CONTEXTS)) {
          const params = context === "guild" ? change.installContexts.guild : change.installContexts.user;
          if (params === undefined) continue;
          integrationTypes[key] = {
            oauth2_install_params:
              params === null ? null : { scopes: params.scopes, permissions: DiscordPermissions.fromNames(params.permissions) },
          };
        }
      }
      const body = defined({
        name: change.name,
        description: change.description,
        icon: change.icon,
        redirect_uris: change.redirectUris,
        bot_public: change.public,
        bot_require_code_grant: change.requireCodeGrant,
        integration_types_config: integrationTypes,
        interactions_endpoint_url: change.interactionsEndpointUrl,
        terms_of_service_url: change.termsOfServiceUrl,
        privacy_policy_url: change.privacyPolicyUrl,
        tags: change.tags,
      });
      if (Object.keys(body).length === 0) return unchanged("update application");
      return write(() =>
        DiscordMfa.elevated(rest, mfa, (headers) =>
          rest.request("update application", `/applications/${applicationId}`, application.transform(serialize), {
            method: "PATCH",
            body,
            headers,
          }),
        ),
      );
    },
    updateBot: (applicationId: string, change: BotUpdate, mfa: MfaInput | undefined) => {
      const body = defined({ username: change.username, avatar: change.avatar, banner: change.banner });
      if (Object.keys(body).length === 0) return Promise.resolve(unchanged("update application bot"));
      return write(() =>
        DiscordMfa.elevated(rest, mfa, (headers) =>
          rest.request(
            "update application bot",
            `/applications/${applicationId}/bot`,
            Api.user.extend({ banner: z.string().nullable().optional() }).transform((bot) => ({
              id: bot.id,
              username: bot.username,
              avatarUrl: bot.avatar ? `https://cdn.discordapp.com/avatars/${bot.id}/${bot.avatar}.png` : null,
              bannerUrl: bot.banner ? `https://cdn.discordapp.com/banners/${bot.id}/${bot.banner}.png` : null,
            })),
            { method: "PATCH", body, headers },
          ),
        ),
      );
    },
    /** Revokes every previous client secret and returns the new one. */
    resetSecret: (applicationId: string, mfa: MfaInput | undefined) =>
      write(() =>
        DiscordMfa.elevated(rest, mfa, (headers) =>
          rest.request("reset client secret", `/applications/${applicationId}/reset`, z.object({ secret: z.string().min(1) }), {
            method: "POST",
            headers,
          }),
        ),
      ).then((reset) => reset.map((value) => value.secret)),
    /** Revokes every previous bot token and returns the new one. */
    resetBotToken: (applicationId: string, mfa: MfaInput | undefined) =>
      write(() =>
        DiscordMfa.elevated(rest, mfa, (headers) =>
          rest.request("reset bot token", `/applications/${applicationId}/bot/reset`, z.object({ token: z.string().min(1) }), {
            method: "POST",
            headers,
          }),
        ),
      ).then((reset) => reset.map((value) => value.token)),
    /**
     * Approves an OAuth2 authorization as this account, like clicking
     * Authorize on Discord's consent screen: adds a bot to a guild, or returns
     * the redirect URL carrying the code for a sign-in flow.
     */
    authorize: (request: Authorization, mfa: MfaInput | undefined) => {
      const query = new URLSearchParams({ client_id: request.clientId, scope: request.scopes.join(" ") });
      if (request.responseType !== undefined) query.set("response_type", request.responseType);
      if (request.redirectUri !== undefined) query.set("redirect_uri", request.redirectUri);
      if (request.state !== undefined) query.set("state", request.state);
      if (request.codeChallenge !== undefined) {
        query.set("code_challenge", request.codeChallenge);
        query.set("code_challenge_method", "S256");
      }
      const body = defined({
        authorize: true,
        integration_type: request.integrationType === "guild" ? 0 : 1,
        guild_id: request.guildId,
        permissions: request.permissions === undefined ? undefined : DiscordPermissions.fromNames(request.permissions),
      });
      return write(() =>
        DiscordMfa.elevated(app, mfa, (headers) =>
          app.request(
            "authorize application",
            "/oauth2/authorize",
            z
              .object({ url: z.string().optional(), location: z.string().optional() })
              .transform((data) => ({ authorized: true, redirectUrl: data.url ?? data.location ?? null })),
            { method: "POST", query, body, headers },
          ),
        ),
      );
    },
  } as const;
};

export type DiscordApplications = ReturnType<typeof create>;
export const DiscordApplications = { create } as const;
