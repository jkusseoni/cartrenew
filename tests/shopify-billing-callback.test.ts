import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  getAppSubscriptionByChargeId,
  isDeclinedSubscription,
  toAppSubscriptionGid,
} from "../lib/shopify/billing"
import { resolveBillingPlanId } from "../lib/shopify/billing-sync"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("?plan= cannot upgrade past the Shopify subscription", () => {
  assert.equal(
    resolveBillingPlanId({ preferredPlan: "scale", subscriptionName: "CartRenew Starter" }),
    "starter"
  )
  assert.equal(
    resolveBillingPlanId({ preferredPlan: "growth", subscriptionName: "Pingza Growth" }),
    "growth"
  )
  // Unknown subscription name: keep the stored plan, never the query param.
  assert.equal(
    resolveBillingPlanId({ preferredPlan: "scale", subscriptionName: "Custom", existingPlan: "starter" }),
    "starter"
  )
  assert.equal(resolveBillingPlanId({ preferredPlan: "scale" }), null)
})

test("charge_id must be numeric to become a subscription GID", () => {
  assert.equal(toAppSubscriptionGid("12345"), "gid://shopify/AppSubscription/12345")
  assert.equal(toAppSubscriptionGid(" 9 "), "gid://shopify/AppSubscription/9")
  assert.equal(toAppSubscriptionGid("gid://shopify/AppSubscription/1"), null)
  assert.equal(toAppSubscriptionGid("1 OR 1=1"), null)
  assert.equal(toAppSubscriptionGid(null), null)
})

test("only Shopify's DECLINED status counts as declined", () => {
  assert.equal(isDeclinedSubscription({ status: "DECLINED" }), true)
  assert.equal(isDeclinedSubscription({ status: "declined" }), true)
  assert.equal(isDeclinedSubscription({ status: "ACTIVE" }), false)
  assert.equal(isDeclinedSubscription({ status: "PENDING" }), false)
  assert.equal(isDeclinedSubscription(null), false)
})

test("getAppSubscriptionByChargeId queries the shop's own subscription node", async () => {
  const realFetch = globalThis.fetch
  const calls: Array<{ url: string; body: { variables?: { id?: string } }; token: string | null }> = []
  const respond = (node: unknown) => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)),
        token: new Headers(init?.headers).get("X-Shopify-Access-Token"),
      })
      return new Response(JSON.stringify({ data: { node } }), { status: 200 })
    }) as typeof fetch
  }
  try {
    respond({ id: "gid://shopify/AppSubscription/42", name: "CartRenew Starter", status: "DECLINED" })
    const sub = await getAppSubscriptionByChargeId("a.myshopify.com", "shpat_x", "42")
    assert.equal(sub?.status, "DECLINED")
    assert.match(calls[0].url, /^https:\/\/a\.myshopify\.com\/admin\/api\//)
    assert.equal(calls[0].body.variables?.id, "gid://shopify/AppSubscription/42")
    assert.equal(calls[0].token, "shpat_x")

    // Charge id not visible to this shop → node null → not declined.
    respond(null)
    assert.equal(await getAppSubscriptionByChargeId("a.myshopify.com", "shpat_x", "43"), null)

    // Malformed charge id → no Shopify call at all.
    calls.length = 0
    assert.equal(await getAppSubscriptionByChargeId("a.myshopify.com", "shpat_x", "abc"), null)
    assert.equal(calls.length, 0)

    globalThis.fetch = (async () => {
      throw new Error("network")
    }) as typeof fetch
    assert.equal(await getAppSubscriptionByChargeId("a.myshopify.com", "shpat_x", "42"), null)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("billing callback no longer trusts ?plan= or a bare charge_id", () => {
  const src = fs.readFileSync(path.join(root, "app/api/shopify/billing/callback/route.ts"), "utf8")
  assert.doesNotMatch(src, /billing_plan:\s*plan\s*\|\|/)
  assert.doesNotMatch(src, /!result\.synced && chargeId\)/)
  assert.doesNotMatch(src, /else if \(chargeId\)/)
  assert.equal((src.match(/isDeclinedSubscription\(/g) || []).length, 2)
})
