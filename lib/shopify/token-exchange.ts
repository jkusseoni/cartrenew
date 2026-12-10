import * as Sentry from "@sentry/nextjs";
import { after } from "next/server";

import { brand } from "@/lib/brand";
import { supabaseAdmin } from "@/lib/supabase";
import {
  getShopifyApiSecret,
  getShopifyClientId,
} from "@/lib/shopify/config";
import {
  parseExpiringTokenResponse,
  tokenGrantColumns,
} from "@/lib/shopify/access-token";
import { findOrCreateMerchantByShopDomain } from "@/lib/shopify/merchant";
import { registerShopifyWebhooks } from "@/lib/shopify/webhooks";

/**
 * Keep best-effort background work alive after the response is sent. The task
 * is already running; after() tells the platform (e.g. Vercel) not to freeze
 * the function until it settles. Outside a request scope (scripts, tests)
 * after() throws, and the task simply runs on.
 */
function keepAliveAfterResponse(task: Promise<unknown>): void {
  try {
    after(task);
  } catch {
    // No request scope: nothing to extend.
  }
}

export type ShopifyInstallResult =
  | {
      ok: true;
      shop: string;
      storeId: string;
      accessToken: string;
      /** Row existed but its token had been cleared by app/uninstalled. */
      reinstalled: boolean;
    }
  | { ok: false; status: number; error: string };

/**
 * Managed install: exchange an App Bridge session token for an expiring offline
 * access token (+ refresh token) and persist both on the `stores` row.
 *
 * `shop` must come from the verified session token's `dest` claim.
 * Used by /api/auth/token-exchange and by /api/app/billing/subscribe when a
 * reinstalled store has no token yet.
 */
export async function installShopifyStoreFromSessionToken(
  shop: string,
  sessionToken: string
): Promise<ShopifyInstallResult> {
  const clientId = getShopifyClientId();
  const clientSecret = getShopifyApiSecret();
  if (!clientId || !clientSecret) {
    return {
      ok: false,
      status: 500,
      error: "Shopify app credentials are not configured",
    };
  }

  const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: sessionToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type:
        "urn:shopify:params:oauth:token-type:offline-access-token",
      // Public apps must use expiring offline tokens for the Admin API.
      expiring: "1",
    }),
  });

  if (!tokenRes.ok) {
    const body = await tokenRes.text();
    console.error("[token-exchange] Shopify rejected exchange:", body);
    return { ok: false, status: 401, error: "Token exchange failed" };
  }

  const grant = parseExpiringTokenResponse(await tokenRes.json().catch(() => null));
  if (!grant) {
    console.error(
      "[token-exchange] Shopify response is missing expiring token fields (access_token, expires_in, refresh_token):",
      shop
    );
    return { ok: false, status: 502, error: "Missing access token" };
  }
  const accessToken = grant.accessToken;
  const tokenColumns = tokenGrantColumns(grant);

  // Prisma is optional infra — never block the install response on it, but
  // keep the function alive until it finishes.
  keepAliveAfterResponse(
    findOrCreateMerchantByShopDomain(shop).catch((merchantError) => {
      console.error(
        "[token-exchange] merchant upsert failed (background):",
        shop,
        merchantError
      );
      Sentry.captureException(merchantError, {
        tags: { area: "token-exchange", step: "prisma-merchant" },
        extra: { shop },
      });
    })
  );

  // Preserve existing clerk_user_id (e.g. standalone Clerk login). Only set the
  // synthetic webhook_* value when inserting a brand-new store row.
  const { data: existingStore, error: lookupError } = await supabaseAdmin
    .from("stores")
    .select("id, shopify_access_token")
    .eq("shopify_domain", shop)
    .maybeSingle();

  if (lookupError) {
    console.error("[token-exchange] Failed to look up store", lookupError);
    return { ok: false, status: 500, error: "Failed to save store" };
  }

  let storeId: string | undefined;
  let reinstalled = false;

  if (existingStore?.id) {
    reinstalled = !existingStore.shopify_access_token;
    // app/uninstalled cancels the old subscription on Shopify's side, so its
    // plan/subscription id must not carry over into the new install.
    const updates: Record<string, unknown> = reinstalled
      ? {
          ...tokenColumns,
          billing_status: "pending",
          billing_plan: null,
          shopify_subscription_id: null,
          billing_current_period_end: null,
        }
      : tokenColumns;

    const { data: updated, error: updateError } = await supabaseAdmin
      .from("stores")
      .update(updates)
      .eq("id", existingStore.id)
      .select("id")
      .maybeSingle();

    if (updateError) {
      console.error("[token-exchange] Failed to update store", updateError);
      return { ok: false, status: 500, error: "Failed to save store" };
    }
    storeId = updated?.id ?? existingStore.id;
  } else {
    const clerkUserId = `webhook_${shop.replace(/[^a-z0-9]/gi, "_")}`;
    const { data: inserted, error: insertError } = await supabaseAdmin
      .from("stores")
      .insert({
        shopify_domain: shop,
        ...tokenColumns,
        clerk_user_id: clerkUserId,
        platform: "shopify",
        billing_status: "pending",
      })
      .select("id")
      .maybeSingle();

    if (insertError) {
      // Race: another request (or a webhook) inserted this shop after our
      // lookup, possibly without a token. Save the exchanged token on that
      // row before reporting success; billing state is left as it is.
      if (insertError.code === "23505") {
        const { data: raced, error: raceUpdateError } = await supabaseAdmin
          .from("stores")
          .update(tokenColumns)
          .eq("shopify_domain", shop)
          .select("id")
          .maybeSingle();
        if (raceUpdateError) {
          console.error(
            "[token-exchange] Failed to update concurrently inserted store",
            raceUpdateError
          );
        } else {
          storeId = raced?.id;
        }
      }
      if (!storeId) {
        console.error("[token-exchange] Failed to insert store", insertError);
        return { ok: false, status: 500, error: "Failed to save store" };
      }
    } else {
      storeId = inserted?.id;
    }
  }

  if (!storeId) {
    return { ok: false, status: 500, error: "Store row was not committed" };
  }

  const committedStoreId = storeId;

  // Pingza's webhooks are app-specific subscriptions in shopify.app.pingza.toml.
  // Registering them again per shop (REST Admin API) would double every delivery.
  if (!brand.isDefault) {
    return {
      ok: true,
      shop,
      storeId: committedStoreId,
      accessToken,
      reinstalled,
    };
  }

  // Best-effort webhooks — do not hold the install response open, but keep
  // the function alive until registration finishes.
  keepAliveAfterResponse(
    registerShopifyWebhooks(shop, accessToken)
      .then(async (registered) => {
        if (registered.length === 0) {
          console.error(
            "[token-exchange] webhook registration returned no topics (background):",
            shop
          );
          Sentry.captureMessage(
            "Shopify webhook registration returned no topics after install",
            {
              level: "error",
              tags: { area: "token-exchange", step: "webhooks" },
              extra: { shop, storeId: committedStoreId },
            }
          );
          return;
        }
        const { error: webhookUpdateError } = await supabaseAdmin
          .from("stores")
          .update({ webhook_ids: registered })
          .eq("id", committedStoreId);
        if (webhookUpdateError) {
          console.error(
            "[token-exchange] webhook_ids update failed (background):",
            shop,
            webhookUpdateError
          );
          Sentry.captureException(webhookUpdateError, {
            tags: { area: "token-exchange", step: "webhook-ids" },
            extra: { shop, storeId: committedStoreId },
          });
        }
      })
      .catch((webhookError) => {
        console.error(
          "[token-exchange] webhook registration failed (background):",
          shop,
          webhookError
        );
        Sentry.captureException(webhookError, {
          tags: { area: "token-exchange", step: "webhooks" },
          extra: { shop, storeId: committedStoreId },
        });
      })
  );

  return {
    ok: true,
    shop,
    storeId: committedStoreId,
    accessToken,
    reinstalled,
  };
}
