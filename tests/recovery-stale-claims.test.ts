import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { staleQueuedMessageFilter } from "../lib/services/recovery-dispatch"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("stale filter: claimed rows by processing_started_at, unstamped rows by created_at", () => {
  const cutoff = "2026-12-10T11:45:00.000Z"
  assert.equal(
    staleQueuedMessageFilter(cutoff),
    `processing_started_at.lt.${cutoff},and(processing_started_at.is.null,created_at.lt.${cutoff})`
  )
})

// Supabase REST is stubbed in a child so module-level clients see the env.
function run(script: string) {
  const prelude = `
    const calls = []
    const json = (value, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
    globalThis.__restStub = () => json([])
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url ?? String(input)
      const call = { method: (init.method || "GET").toUpperCase(), url: decodeURIComponent(url), body: init.body ? JSON.parse(init.body) : null }
      calls.push(call)
      if (url.includes("graph.facebook.com")) return json({ messages: [{ id: "wamid.x" }] })
      return globalThis.__restStub(call)
    }
    const load = async (file) => {
      const mod = await import(file)
      return { ...(mod.default ?? {}), ...mod }
    }
  `
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `${prelude}\n${script}`], {
    cwd: root,
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: "http://supabase.test",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role",
      WHATSAPP_ACCESS_TOKEN: "test-access-token",
      WHATSAPP_PHONE_NUMBER_ID: "1234567890",
    },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"))
  assert.ok(line, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(line.slice("RESULT:".length))
}

test("stuck queued rows are failed as stale_claim (not re-queued) and their carts finalized", () => {
  const out = run(`
    globalThis.__restStub = (call) =>
      call.method === "PATCH" && call.url.includes("/messages") && call.url.includes("status=eq.queued")
        ? json([{ id: "m1", cart_id: "cart-1" }])
        : json([])
    const { sweepStaleQueuedMessages } = await load("./lib/services/recovery-dispatch.ts")
    const count = await sweepStaleQueuedMessages(Date.parse("2026-12-10T12:00:00.000Z"))
    console.log("RESULT:" + JSON.stringify({ count, calls }))
  `)
  assert.equal(out.count, 1)
  const sweep = out.calls[0]
  assert.equal(sweep.method, "PATCH")
  assert.match(sweep.url, /status=eq\.queued/)
  assert.match(sweep.url, /processing_started_at\.lt\.2026-12-10T11:45:00\.000Z/)
  assert.deepEqual(sweep.body, { status: "failed", error_message: "stale_claim", next_retry_at: null })
  const cartLost = out.calls.find((c: { url: string; body: { status?: string } | null }) =>
    c.url.includes("/abandoned_carts") && c.body?.status === "lost")
  assert.ok(cartLost, "cart finalized")
  assert.match(cartLost.url, /status=eq\.pending/)
  assert.equal(out.calls.some((c: { body: { status?: string } | null }) => c.body?.status === "pending"), false)
})

test("missing processing_started_at column: sweep is skipped and the retry claim still works", () => {
  const out = run(`
    const missing = () => json({ code: "PGRST204", message: "Could not find the 'processing_started_at' column of 'messages'" }, 400)
    globalThis.__restStub = (call) => {
      if (call.url.includes("/messages") && call.method === "PATCH") {
        if (call.url.includes("processing_started_at") || call.body?.processing_started_at) return missing()
        if (call.body?.status === "queued") return json([{ id: "m1" }])
      }
      if (call.url.includes("/messages") && call.method === "GET") {
        return json([{ id: "m1", cart_id: "cart-1", phone: "+447700900123", attempt_count: 1 }])
      }
      if (call.url.includes("/abandoned_carts") && call.method === "GET") {
        return json({ id: "cart-1", status: "pending", customer_name: "Asha", checkout_url: "https://shop.test/c" })
      }
      return json([])
    }
    const { processDueRetries } = await load("./lib/services/recovery-dispatch.ts")
    const out = await processDueRetries({ limit: 1 })
    console.log("RESULT:" + JSON.stringify({ out, graph: calls.filter((c) => c.url.includes("graph.facebook.com")).length }))
  `)
  assert.equal(out.out.staleClaims, 0)
  assert.equal(out.graph, 1)
  assert.equal(out.out.results[0].outcome, "sent")
})
