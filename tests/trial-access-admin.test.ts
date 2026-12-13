import assert from "node:assert/strict"
import test from "node:test"

import { ADMIN_PLAN_LABEL, mockBillingMiddlewareGate } from "../lib/billing/trial-access"

const now = new Date("2026-12-13T00:00:00Z")
const expired = {
  trialStartedAt: "2026-11-01T00:00:00Z",
  subscriptionStatus: "TRIAL" as const,
  plan_type: "trial" as const,
}

test("expired trial still blocks a non-admin user", () => {
  const gate = mockBillingMiddlewareGate(expired, now)
  assert.equal(gate.allowed, false)
  assert.equal(gate.access.isWorkspaceBlocked, true)
})

test("expired trial still blocks when isAdmin is false", () => {
  const gate = mockBillingMiddlewareGate(expired, now, { isAdmin: false })
  assert.equal(gate.allowed, false)
})

test("admin is never blocked by an expired trial", () => {
  const gate = mockBillingMiddlewareGate(expired, now, { isAdmin: true })
  assert.equal(gate.allowed, true)
  assert.equal(gate.access.isWorkspaceBlocked, false)
  assert.equal(gate.access.isPaid, true)
  assert.equal(gate.access.planLabel, ADMIN_PLAN_LABEL)
})

test("active trial for a non-admin is unchanged", () => {
  const gate = mockBillingMiddlewareGate({ ...expired, trialStartedAt: "2026-12-10T00:00:00Z" }, now)
  assert.equal(gate.allowed, true)
  assert.equal(gate.access.isTrialActive, true)
})
