import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Result, TaggedError } from "better-result";

/**
 * New client secrets and bot tokens, held so they never pass through an MCP
 * tool result (and so never through the agent's context or chat). The reset
 * tool deposits the secret and returns a one-time pickup URL; the agent's
 * machine fetches it straight into a file or secret store.
 *
 * Pickups live only in this process's memory, expire after `ttlMs`, and are
 * deleted when collected.
 */

export class SecretPickupError extends TaggedError("SecretPickupError")<{ status: 403 | 404; message: string }> {}

type Pickup = { readonly secret: string; readonly tokenHash: Buffer; readonly expiresAt: number };
export type SecretPickupsDeps = { readonly now: () => number; readonly ttlMs: number };
export type CreatedPickup = { readonly pickupId: string; readonly token: string; readonly expiresAt: string };

const ID_PATTERN = /^sp_[A-Za-z0-9_-]{22}$/;
const hash = (token: string) => createHash("sha256").update(token).digest();

const create = (deps: SecretPickupsDeps) => {
  const pickups = new Map<string, Pickup>();
  const minutes = Math.round(deps.ttlMs / 60_000);
  const sweep = () => {
    const now = deps.now();
    for (const [id, pickup] of pickups) if (pickup.expiresAt <= now) pickups.delete(id);
  };

  const deposit = (secret: string): CreatedPickup => {
    sweep();
    const pickupId = `sp_${randomBytes(16).toString("base64url")}`;
    const token = randomBytes(32).toString("base64url");
    const expiresAt = deps.now() + deps.ttlMs;
    pickups.set(pickupId, { secret, tokenHash: hash(token), expiresAt });
    return { pickupId, token, expiresAt: new Date(expiresAt).toISOString() };
  };

  /** Returns the secret once; a second collect finds nothing. */
  const collect = (id: string, token: string): Result<string, SecretPickupError> => {
    sweep();
    const pickup = ID_PATTERN.test(id) ? pickups.get(id) : undefined;
    if (pickup === undefined)
      return Result.err(
        new SecretPickupError({
          status: 404,
          message: `Pickup ${id} was not found. Pickups can be collected once and expire ${minutes} minutes after the reset. The secret Discord issued is still active; if it was not saved, reset it again.`,
        }),
      );
    if (!timingSafeEqual(hash(token), pickup.tokenHash))
      return Result.err(
        new SecretPickupError({ status: 403, message: "The x-pickup-token header does not match this pickup. Use the token returned with the pickup URL." }),
      );
    pickups.delete(id);
    return Result.ok(pickup.secret);
  };

  return { deposit, collect } as const;
};

export type SecretPickups = ReturnType<typeof create>;
export const SecretPickups = { create, defaults: { ttlMs: 15 * 60_000 } } as const;
