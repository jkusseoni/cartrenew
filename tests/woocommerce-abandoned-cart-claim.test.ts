import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// In-memory Supabase REST + Graph stub. The cart claim honours the same
// filters as Postgres would (status=eq.pending, processing_started_at null or
// stale), so only one concurrent claimant wins.
const CHILD = `
  const state = { claimedAt: null, cartStatus: "pending", messages: [], graph: 0 }
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
  const tick = () => new Promise((r) => setTimeout(r, 5))
  globalThis.fetch = async (input, init = {}) => {
    const url = decodeURIComponent(typeof input === "string" ? input : input.url ?? String(input))
    const method = (init.method || "GET").toUpperCase()
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null
    await tick()
    if (url.includes("graph.facebook.com")) {
      state.graph += 1
      return json({ messages: [{ id: "wamid." + state.graph }] })
    }
    if (url.includes("/rest/v1/stores")) {
      return json({ id: "store-1", api_key: "key-1", billing_status: "active" })
    }
    if (url.includes("/rest/v1/abandoned_carts")) {
      if (method === "GET") return json({ id: "cart-1", status: state.cartStatus })
      if (method === "PATCH" && body && "processing_started_at" in body) {
        const free = state.claimedAt === null
        if (state.cartStatus !== "pending" || !free) return json([])
        state.claimedAt = body.processing_started_at
        return json([{ id: "cart-1" }])
      }
      if (method === "PATCH" && body?.status === "messaged" && state.cartStatus === "pending") {
        state.cartStatus = "messaged"
      }
      return json([])
    }
    if (url.includes("/rest/v1/messages")) {
      if (method === "POST") {
        state.messages.push(body)
        return json({ id: "m" + state.messages.length }, 201)
      }
      if (method === "GET") return json(state.messages.map((_, i) => ({ id: "m" + (i + 1) })))
      return json([])
    }
    return json([])
  }
  const mod = await import("./app/api/woocommerce/abandoned-cart/route.ts")
  const { POST } = { ...(mod.default ?? {}), ...mod }
  const { NextRequest } = await import("next/server")
  const post = async () => {
    const res = await POST(new NextRequest("http://localhost/api/woocommerce/abandoned-cart", {
      method: "POST",
      headers: { authorization: "Bearer key-1", "content-type": "application/json" },
      body: JSON.stringify({
        store_id: "store-1",
        cart_key: "abc",
        phone_number: "+447700900123",
        checkout_url: "https://shop.test/checkout",
        cart_total: 10,
        cart_contents: [],
      }),
    }))
    return { status: res.status, body: await res.json() }
  }
`

function runChild(script: string) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `${CHILD}\n${script}`], {
    cwd: root,
    env: {
      ...process.env,
      NEXT_PUBLIC_APP_NAME: "CartRenew",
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

test("concurrent POSTs for one cart send exactly one WhatsApp message", () => {
  const out = runChild(`
    const responses = await Promise.all([post(), post(), post()])
    console.log("RESULT:" + JSON.stringify({ responses, graph: state.graph, messages: state.messages.length }))
  `)
  assert.equal(out.graph, 1)
  assert.equal(out.messages, 1)
  const statuses = out.responses.map((r: { body: { status: string } }) => r.body.status).sort()
  assert.deepEqual(statuses, ["already_sent", "already_sent", "sent"])
  for (const r of out.responses) assert.equal(r.status, 200)
})

test("a cart already claimed by the cron is not dispatched by the route", () => {
  const out = runChild(`
    state.claimedAt = new Date().toISOString()
    const response = await post()
    console.log("RESULT:" + JSON.stringify({ response, graph: state.graph }))
  `)
  assert.deepEqual(out.response, { status: 200, body: { status: "already_sent" } })
  assert.equal(out.graph, 0)
})
