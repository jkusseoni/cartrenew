import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Env is read at send time, but some modules freeze config at import, so each
// scenario runs in a child process with fetch stubbed before app modules load.
const PRELUDE = `
  const graphBodies = []
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
  globalThis.__graph = async () => json({ messages: [{ id: "wamid.test" }], contacts: [{}] })
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input)
    if (url.includes("graph.facebook.com")) {
      graphBodies.push(JSON.parse(init.body))
      return globalThis.__graph(init)
    }
    return json([])
  }
  const load = async (file) => {
    const mod = await import(file)
    return { ...(mod.default ?? {}), ...mod }
  }
`

function runChild(script: string, env: Record<string, string | undefined> = {}) {
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: "http://supabase.test",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role",
    WHATSAPP_ACCESS_TOKEN: "test-access-token",
    WHATSAPP_PHONE_NUMBER_ID: "1234567890",
    WHATSAPP_TEMPLATE_LANG: undefined,
    ...env,
  }
  for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key]
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", `${PRELUDE}\n${script}`],
    { cwd: root, env: childEnv as NodeJS.ProcessEnv, encoding: "utf8" }
  )
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"))
  assert.ok(line, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(line.slice("RESULT:".length))
}

const LANGUAGE_SCENARIO = `
  const { sendRecoveryTemplate, sendNamedTemplate } = await load("./lib/services/recovery-dispatch.ts")
  const { sendWhatsAppMessage } = await load("./lib/services/whatsapp-meta.ts")
  await sendRecoveryTemplate({ phone: "+447700900123", customerName: "Asha", checkoutUrl: "https://shop.test/cart" })
  await sendNamedTemplate({ phone: "+447700900123", templateName: "other_template" })
  await sendWhatsAppMessage("+447700900123", { templateName: "abandoned_cart_reminder" })
  await sendWhatsAppMessage("+447700900123", { templateName: "abandoned_cart_reminder", languageCode: "es" })
  console.log("RESULT:" + JSON.stringify(graphBodies.map((b) => b.template.language.code)))
`

test("WHATSAPP_TEMPLATE_LANG sets the template language; explicit languageCode still wins", () => {
  assert.deepEqual(runChild(LANGUAGE_SCENARIO, { WHATSAPP_TEMPLATE_LANG: "en_IN" }), ["en_IN", "en_IN", "en_IN", "es"])
})

test("template language defaults to en when WHATSAPP_TEMPLATE_LANG is unset", () => {
  assert.deepEqual(runChild(LANGUAGE_SCENARIO), ["en", "en", "en", "es"])
})

test("a Graph timeout is an unknown outcome, never retried", () => {
  const out = runChild(`
    globalThis.__graph = (init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason))
    })
    const { sendWhatsAppMessage } = await load("./lib/services/whatsapp-meta.ts")
    const { decideAfterAttempt } = await load("./lib/recovery-retry-policy.ts")
    // AbortSignal.timeout's timer is unref'd; keep the child alive until it fires.
    const keepAlive = setTimeout(() => {}, 5_000)
    const result = await sendWhatsAppMessage("+447700900123", { templateName: "abandoned_cart_reminder", requestTimeoutMs: 50 })
    clearTimeout(keepAlive)
    console.log("RESULT:" + JSON.stringify({ result, decision: decideAfterAttempt(false, result.error, 1) }))
  `)
  assert.equal(out.result.success, false)
  assert.equal(out.result.outcomeUnknown, true)
  assert.equal(out.result.error, "whatsapp_send_outcome_unknown")
  assert.deepEqual(out.decision, { kind: "failed", reason: "whatsapp_send_outcome_unknown" })
})

test("the Graph send carries a 20s abort signal by default", () => {
  const out = runChild(`
    let hasSignal = false
    globalThis.__graph = async (init) => {
      hasSignal = init.signal instanceof AbortSignal
      return json({ messages: [{ id: "wamid.test" }], contacts: [{}] })
    }
    const { sendWhatsAppMessage, WHATSAPP_REQUEST_TIMEOUT_MS } = await load("./lib/services/whatsapp-meta.ts")
    const result = await sendWhatsAppMessage("+447700900123", { templateName: "abandoned_cart_reminder" })
    console.log("RESULT:" + JSON.stringify({ success: result.success, hasSignal, timeout: WHATSAPP_REQUEST_TIMEOUT_MS }))
  `)
  assert.deepEqual(out, { success: true, hasSignal: true, timeout: 20_000 })
})

test("past the run deadline the cron claims nothing and sends nothing", () => {
  const out = runChild(`
    const restCalls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url ?? String(input)
      if (url.includes("/rest/v1/")) restCalls.push((init.method || "GET") + " " + new URL(url).pathname)
      if (url.includes("/rest/v1/abandoned_carts") && (init.method || "GET") === "GET") {
        return json([{ id: "cart-1", store_id: "s1", customer_phone: "+447700900123", customer_name: "Asha", checkout_url: "https://shop.test/c" }])
      }
      if (url.includes("/rest/v1/messages") && (init.method || "GET") === "GET") {
        return json(url.includes("next_retry_at") ? [{ id: "m1", cart_id: "cart-2", phone: "+447700900124", attempt_count: 1 }] : [])
      }
      return realFetch(input, init)
    }
    const { processDueRetries, processFirstAttempts, withRecoveryRunDeadline } = await load("./lib/services/recovery-dispatch.ts")
    const out = await withRecoveryRunDeadline(Date.now() - 1, async () => ({
      retries: await processDueRetries({ limit: 5 }),
      first: await processFirstAttempts({ limit: 5 }),
    }))
    console.log("RESULT:" + JSON.stringify({ ...out, graph: graphBodies.length, writes: restCalls.filter((c) => !c.startsWith("GET")) }))
  `)
  assert.equal(out.graph, 0)
  assert.deepEqual(out.retries.results, [])
  assert.deepEqual(out.first, [{ id: "cart-1", cartId: "cart-1", outcome: "skipped", reason: "run_deadline_reached" }])
  // Only the stale-claim and expiry sweeps write; no claim on messages or carts.
  assert.deepEqual(out.writes, ["PATCH /rest/v1/messages", "PATCH /rest/v1/messages"])
})
