import { timingSafeEqual } from "crypto";

/**
 * WooCommerce stores registered without a signed-in account get a placeholder
 * owner (`woo_<site slug>`). The dashboard looks stores up by the Clerk user
 * id, so a placeholder-owned store never shows for its merchant until they
 * link it to their account.
 */
export const UNCLAIMED_WOO_OWNER_PREFIX = "woo_";

export function unclaimedWooOwnerId(siteUrl: string): string {
  const slug = siteUrl
    .replace(/^https?:\/\//, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return `${UNCLAIMED_WOO_OWNER_PREFIX}${slug || "store"}`;
}

export function isUnclaimedWooOwner(ownerId: string | null | undefined): boolean {
  return !ownerId || ownerId.startsWith(UNCLAIMED_WOO_OWNER_PREFIX);
}

/** Constant-time comparison of the stored API key with the one the merchant typed. */
export function apiKeysMatch(stored: string | null | undefined, provided: string): boolean {
  if (!stored || !provided) return false;
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type StoreClaimDecision =
  | { ok: true; alreadyLinked: boolean }
  | { ok: false; reason: "bad_credentials" | "owned_by_other_account" };

/**
 * Decide whether a signed-in user may link a WooCommerce store to their
 * account. The API key is the proof of ownership: it is only shown once, to
 * whoever registered the store, and lives in the plugin settings.
 */
export function decideStoreClaim(input: {
  currentOwner: string | null | undefined;
  userId: string;
  apiKeyMatches: boolean;
}): StoreClaimDecision {
  if (!input.apiKeyMatches) return { ok: false, reason: "bad_credentials" };
  if (input.currentOwner === input.userId) return { ok: true, alreadyLinked: true };
  if (isUnclaimedWooOwner(input.currentOwner)) return { ok: true, alreadyLinked: false };
  return { ok: false, reason: "owned_by_other_account" };
}
