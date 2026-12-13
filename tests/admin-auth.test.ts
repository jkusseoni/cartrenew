import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { getAdminSessionStatus, requireAdmin } from "../lib/api-auth"
import { isAdminRole } from "../lib/roles"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const originalAdminSecret = process.env.ADMIN_PROCESS_SECRET

test.after(() => {
  if (originalAdminSecret === undefined) delete process.env.ADMIN_PROCESS_SECRET
  else process.env.ADMIN_PROCESS_SECRET = originalAdminSecret
})

test("isAdminRole reads metadata.role / public_metadata.role", () => {
  assert.equal(isAdminRole({ metadata: { role: "admin" } }), true)
  assert.equal(isAdminRole({ public_metadata: { role: "admin" } }), true)
  assert.equal(isAdminRole({ metadata: { role: "merchant" } }), false)
  assert.equal(isAdminRole(null), false)
})

test("getAdminSessionStatus: signed-out 401, non-admin 403, admin 200", () => {
  assert.equal(getAdminSessionStatus(null, { metadata: { role: "admin" } }), 401)
  assert.equal(getAdminSessionStatus("user_1", { metadata: { role: "customer" } }), 403)
  assert.equal(getAdminSessionStatus("user_1", {}), 403)
  assert.equal(getAdminSessionStatus("user_1", { metadata: { role: "admin" } }), 200)
  assert.equal(getAdminSessionStatus("user_1", {}, "admin"), 200)
  assert.equal(getAdminSessionStatus("user_1", {}, "merchant"), 403)
})

test("requireAdmin rejects a request with no session and no secret", async () => {
  delete process.env.ADMIN_PROCESS_SECRET
  const res = await requireAdmin(new Request("https://app.example/api/admin/stores"))
  assert.equal(res?.status, 401)
})

test("requireAdmin rejects a wrong secret and accepts the right one", async () => {
  process.env.ADMIN_PROCESS_SECRET = "test-admin-secret"
  const bad = await requireAdmin(
    new Request("https://app.example/api/admin/stores", { headers: { "x-admin-secret": "nope" } })
  )
  assert.equal(bad?.status, 401)
  const ok = await requireAdmin(
    new Request("https://app.example/api/admin/stores", {
      headers: { "x-admin-secret": "test-admin-secret" },
    })
  )
  assert.equal(ok, null)
})

test("admin pages and process-queue use the admin guards", () => {
  for (const rel of [
    "app/[locale]/admin/page.tsx",
    "app/[locale]/dashboard/admin/stores/page.tsx",
    "app/[locale]/dashboard/admin/alerts/page.tsx",
  ]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8")
    const guard = src.indexOf("await requireAdminPage()")
    assert.ok(guard > 0, `${rel} calls requireAdminPage`)
    assert.ok(guard < src.indexOf("supabaseAdmin\n"), `${rel} checks admin before querying`)
  }
  const route = fs.readFileSync(path.join(root, "app/api/admin/messages/process-queue/route.ts"), "utf8")
  assert.match(route, /await requireAdmin\(req\)/)
  assert.doesNotMatch(route, /getAuth\(/)
})
