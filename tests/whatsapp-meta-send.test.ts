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
