/**
 * Shopify App Billing — recurring subscriptions via Admin GraphQL.
 *
 * Docs: https://shopify.dev/docs/apps/launch/billing
 * Mutation: appSubscriptionCreate
 */

import { brand, brandPlanName, growthChannelsLabel, type BrandPlanTier } from "@/lib/brand";
import { getShopifyApiVersion, getShopifyAppUrl } from "@/lib/shopify/config";
import { TRIAL_DURATION_DAYS } from "@/lib/billing/trial-config";

export type ShopifyBillingPlanId = "starter" | "growth" | "scale";

export type ShopifyBillingPlan = {
  id: ShopifyBillingPlanId;
  /** Subscription name sent to Shopify, e.g. "CartRenew Starter". */
  name: string;
  label: BrandPlanTier;
  amount: number;
  currencyCode: "USD";
  interval: "EVERY_30_DAYS";
  trialDays: number;
  description: string;
};

const CARTRENEW_PLAN_DESCRIPTIONS: Record<ShopifyBillingPlanId, string> = {
  starter: "1 store · 200 cart recoveries / month · WhatsApp + Email",
  growth: `3 stores · 1,000 recoveries / month · ${growthChannelsLabel}`,
  scale: "Unlimited stores · Unlimited recoveries · Priority support",
};

/**
 * Non-default brands bill per Shopify store and do not cap recoveries,
 * so their copy claims neither store counts nor monthly limits.
 */
const PINGZA_PLAN_FEATURES = "WhatsApp cart reminders · email fallback · recovery dashboard";
const PINGZA_PLAN_DESCRIPTIONS: Record<ShopifyBillingPlanId, string> = {
  starter: PINGZA_PLAN_FEATURES,
  growth: PINGZA_PLAN_FEATURES,
  scale: `${PINGZA_PLAN_FEATURES} · priority support`,
};

const PLAN_DESCRIPTIONS = brand.isDefault ? CARTRENEW_PLAN_DESCRIPTIONS : PINGZA_PLAN_DESCRIPTIONS;

/** Monthly USD plans charged through Shopify Billing (App Store compliant). */
export const SHOPIFY_BILLING_PLANS: Record<ShopifyBillingPlanId, ShopifyBillingPlan> = {
  starter: {
    id: "starter",
    name: brandPlanName("Starter"),
    label: "Starter",
    amount: 12,
    currencyCode: "USD",
    interval: "EVERY_30_DAYS",
    trialDays: TRIAL_DURATION_DAYS,
    description: PLAN_DESCRIPTIONS.starter,
  },
  growth: {
    id: "growth",
    name: brandPlanName("Growth"),
    label: "Growth",
    amount: 29,
    currencyCode: "USD",
    interval: "EVERY_30_DAYS",
    trialDays: TRIAL_DURATION_DAYS,
    description: PLAN_DESCRIPTIONS.growth,
  },
  scale: {
    id: "scale",
    name: brandPlanName("Scale"),
    label: "Scale",
    amount: 69,
    currencyCode: "USD",
    interval: "EVERY_30_DAYS",
    trialDays: TRIAL_DURATION_DAYS,
    description: PLAN_DESCRIPTIONS.scale,
  },
};

export type BillingStatus =
  | "NONE"
  | "PENDING"
  | "ACTIVE"
  | "CANCELLED"
  | "DECLINED"
  | "EXPIRED"
  | "FROZEN";

type GraphQlError = { message: string };

type AppSubscriptionCreatePayload = {
  data?: {
    appSubscriptionCreate?: {
      appSubscription?: { id: string; status: string } | null;
      confirmationUrl?: string | null;
      userErrors?: Array<{ field: string[] | null; message: string }>;
    };
  };
  errors?: GraphQlError[];
};

type ActiveSubscriptionsPayload = {
  data?: {
    currentAppInstallation?: {
      activeSubscriptions?: Array<{
        id: string;
        name: string;
        status: string;
        currentPeriodEnd: string | null;
        trialDays: number | null;
      }>;
    };
  };
  errors?: GraphQlError[];
};

const APP_SUBSCRIPTION_CREATE = `
  mutation AppSubscriptionCreate(
    $name: String!
    $returnUrl: URL!
    $trialDays: Int
    $test: Boolean
    $lineItems: [AppSubscriptionLineItemInput!]!
  ) {
    appSubscriptionCreate(
      name: $name
      returnUrl: $returnUrl
      trialDays: $trialDays
      test: $test
      lineItems: $lineItems
    ) {
      appSubscription {
        id
        status
      }
      confirmationUrl
      userErrors {
        field
        message
      }
    }
  }
`;

type ShopPlanPayload = {
  data?: {
    shop?: {
      plan?: { partnerDevelopment?: boolean | null } | null;
    } | null;
  };
  errors?: GraphQlError[];
};

const SHOP_PLAN_QUERY = `
  query ShopPlan {
    shop {
      plan {
        partnerDevelopment
      }
    }
  }
`;

const ACTIVE_SUBSCRIPTIONS_QUERY = `
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        currentPeriodEnd
        trialDays
      }
    }
  }
`;

async function shopifyAdminGraphql<T>(
  shop: string,
  accessToken: string,
  query: string,
  variables?: Record<string, unknown>
): Promise<T> {
  const apiVersion = getShopifyApiVersion();
  const res = await fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Shopify GraphQL HTTP ${res.status}: ${body}`);
  }

  return (await res.json()) as T;
}

export function isShopifyBillingPlanId(value: string): value is ShopifyBillingPlanId {
  return value in SHOPIFY_BILLING_PLANS;
}

/** Partner development stores (incl. App Review stores) — they cannot pay real app charges. */
export async function isPartnerDevelopmentStore(
  shop: string,
  accessToken: string
): Promise<boolean> {
  const payload = await shopifyAdminGraphql<ShopPlanPayload>(
    shop,
    accessToken,
    SHOP_PLAN_QUERY
  );

  if (payload.errors?.length) {
    throw new Error(payload.errors.map((e) => e.message).join("; "));
  }

  return payload.data?.shop?.plan?.partnerDevelopment === true;
}

/**
 * Whether SHOPIFY_BILLING_TEST=true should force a test charge.
 * Pingza production ignores the flag. CartRenew still honors it.
 */
export function isShopifyBillingTestFlagActive(input: {
  isDefaultBrand: boolean;
  billingTest: string | undefined;
  vercelEnv: string | undefined;
}): boolean {
  if (input.billingTest !== "true") return false;
  if (!input.isDefaultBrand && input.vercelEnv === "production") return false;
  return true;
}

/**
 * Test charges when SHOPIFY_BILLING_TEST=true, outside production, or on a
 * development store. If the plan lookup fails, fall back to a real charge so
 * paying stores are never silently given free test subscriptions.
 * Pingza production (VERCEL_ENV=production and not the default brand) ignores
 * SHOPIFY_BILLING_TEST.
 */
async function resolveBillingTestMode(shop: string, accessToken: string): Promise<boolean> {
  const billingTest = process.env.SHOPIFY_BILLING_TEST;
  const vercelEnv = process.env.VERCEL_ENV;
  if (!brand.isDefault && vercelEnv === "production" && billingTest === "true") {
    console.error("[billing] SHOPIFY_BILLING_TEST is ignored for this production brand");
  }
  if (
    isShopifyBillingTestFlagActive({
      isDefaultBrand: brand.isDefault,
      billingTest,
      vercelEnv,
    }) ||
    process.env.NODE_ENV !== "production"
  ) {
    return true;
  }

  try {
    return await isPartnerDevelopmentStore(shop, accessToken);
  } catch (error) {
    console.warn(
      "[billing] shop plan lookup failed; creating a non-test charge:",
      shop,
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

/**
 * Create a recurring app subscription and return the Shopify confirmation URL
 * the merchant must approve (opens Shopify's charge approval screen).
 */
export async function createAppSubscription(options: {
  shop: string;
  accessToken: string;
  planId: ShopifyBillingPlanId;
  /** Pass host so the merchant returns to the embedded app after approval. */
  host?: string | null;
  /** Use test charges on development stores / Partner test shops. */
  test?: boolean;
}): Promise<{ confirmationUrl: string; subscriptionId: string }> {
  const plan = SHOPIFY_BILLING_PLANS[options.planId];
  const appUrl = getShopifyAppUrl();

  const returnParams = new URLSearchParams({
    shop: options.shop,
    plan: plan.id,
  });
  if (options.host) returnParams.set("host", options.host);

  const returnUrl = `${appUrl}/api/shopify/billing/callback?${returnParams.toString()}`;

  const test =
    options.test ?? (await resolveBillingTestMode(options.shop, options.accessToken));

  const payload = await shopifyAdminGraphql<AppSubscriptionCreatePayload>(
    options.shop,
    options.accessToken,
    APP_SUBSCRIPTION_CREATE,
    {
      name: plan.name,
      returnUrl,
      trialDays: plan.trialDays,
      test,
      lineItems: [
        {
          plan: {
            appRecurringPricingDetails: {
              price: { amount: plan.amount, currencyCode: plan.currencyCode },
              interval: plan.interval,
            },
          },
        },
      ],
    }
  );

  if (payload.errors?.length) {
    throw new Error(payload.errors.map((e) => e.message).join("; "));
  }

  const result = payload.data?.appSubscriptionCreate;
  const userErrors = result?.userErrors ?? [];
  if (userErrors.length > 0) {
    throw new Error(userErrors.map((e) => e.message).join("; "));
  }

  const confirmationUrl = result?.confirmationUrl;
  const subscriptionId = result?.appSubscription?.id;

  if (!confirmationUrl || !subscriptionId) {
    throw new Error("Shopify did not return a confirmation URL for the subscription");
  }

  return { confirmationUrl, subscriptionId };
}

/** Read active subscriptions for the installed app on this shop. */
export async function getActiveAppSubscriptions(shop: string, accessToken: string) {
  const payload = await shopifyAdminGraphql<ActiveSubscriptionsPayload>(
    shop,
    accessToken,
    ACTIVE_SUBSCRIPTIONS_QUERY
  );

  if (payload.errors?.length) {
    throw new Error(payload.errors.map((e) => e.message).join("; "));
  }

  return payload.data?.currentAppInstallation?.activeSubscriptions ?? [];
}

const APP_SUBSCRIPTION_BY_ID_QUERY = `
  query AppSubscriptionById($id: ID!) {
    node(id: $id) {
      ... on AppSubscription {
        id
        name
        status
      }
    }
  }
`;

type AppSubscriptionByIdPayload = {
  data?: { node?: { id?: string; name?: string; status?: string } | null };
  errors?: Array<{ message: string }>;
};

/** `charge_id` from Shopify's return URL → AppSubscription GID (digits only). */
export function toAppSubscriptionGid(chargeId: string | null | undefined): string | null {
  const trimmed = chargeId?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  return `gid://shopify/AppSubscription/${trimmed}`;
}

/**
 * Look up one of this app's subscriptions on `shop` by charge id. The shop's
 * own access token scopes the lookup, so a charge id from another shop (or a
 * made-up one) returns null. Never throws.
 */
export async function getAppSubscriptionByChargeId(
  shop: string,
  accessToken: string,
  chargeId: string | null | undefined
): Promise<{ id: string; name: string; status: string } | null> {
  const gid = toAppSubscriptionGid(chargeId);
  if (!gid) return null;
  try {
    const payload = await shopifyAdminGraphql<AppSubscriptionByIdPayload>(
      shop,
      accessToken,
      APP_SUBSCRIPTION_BY_ID_QUERY,
      { id: gid }
    );
    const node = payload.data?.node;
    if (payload.errors?.length || !node?.id || !node.status) return null;
    return { id: node.id, name: node.name ?? "", status: node.status };
  } catch {
    return null;
  }
}

/** Only Shopify's own DECLINED status for this shop's charge may mark a store declined. */
export function isDeclinedSubscription(
  subscription: { status: string } | null | undefined
): boolean {
  return subscription?.status?.toUpperCase() === "DECLINED";
}

export function mapShopifyStatusToBillingStatus(status: string): BillingStatus {
  switch (status.toUpperCase()) {
    case "ACTIVE":
      return "ACTIVE";
    case "PENDING":
      return "PENDING";
    case "CANCELLED":
    case "CANCELED":
      return "CANCELLED";
    case "DECLINED":
      return "DECLINED";
    case "EXPIRED":
      return "EXPIRED";
    case "FROZEN":
      return "FROZEN";
    default:
      return "NONE";
  }
}

/** Supabase stores lowercase status values (e.g. `active`) for webhook/UI consistency. */
export function toDbBillingStatus(status: string): string {
  return mapShopifyStatusToBillingStatus(status).toLowerCase();
}

export function inferPlanIdFromSubscriptionName(name: string | null | undefined): ShopifyBillingPlanId | null {
  if (!name) return null;
  const normalized = name.toLowerCase();
  if (normalized.includes("scale")) return "scale";
  if (normalized.includes("growth")) return "growth";
  if (normalized.includes("starter")) return "starter";
  return null;
}

/**
 * Default post-install plan. Override with SHOPIFY_DEFAULT_BILLING_PLAN=starter|growth|scale.
 */
export function getDefaultInstallPlanId(): ShopifyBillingPlanId {
  const fromEnv = process.env.SHOPIFY_DEFAULT_BILLING_PLAN?.trim().toLowerCase();
  if (fromEnv && isShopifyBillingPlanId(fromEnv)) return fromEnv;
  return "starter";
}

/**
 * Create the default install subscription and return Shopify's confirmation URL.
 * Used immediately after OAuth so merchants land on the Billing approval page.
 */
export async function createInstallSubscription(options: {
  shop: string;
  accessToken: string;
  host?: string | null;
  planId?: ShopifyBillingPlanId;
}): Promise<{ confirmationUrl: string; subscriptionId: string; planId: ShopifyBillingPlanId }> {
  const planId = options.planId ?? getDefaultInstallPlanId();
  const result = await createAppSubscription({
    shop: options.shop,
    accessToken: options.accessToken,
    planId,
    host: options.host,
  });
  return { ...result, planId };
}
