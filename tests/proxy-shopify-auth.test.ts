import assert from "node:assert/strict"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Runs the real proxy (clerkMiddleware included) in a production-mode child so
// skipClerk is off. A fake dev-instance key is enough: no session cookie means
// no network call, and auth.protect() redirects to sign-in.
function runProxy(appName: string, urls: string[]) {
  const script = `
    const { NextRequest } = await import("next/server.js")
    const mod = await import("./proxy.ts")
    const proxy = typeof mod.default === "function" ? mod.default : mod.default.default
    const out = {}
    for (const u of ${JSON.stringify(urls)}) {
      const res = await proxy(new NextRequest(new URL(u, "https://app.example")), { waitUntil() {} })
      const loc = res.headers.get("location")
      out[u] = { status: res.status, location: loc ? new URL(loc).pathname : null }
    }
    console.log("RESULT:" + JSON.stringify(out))
  `
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "production",
      SKIP_CLERK: "",
      NEXT_PUBLIC_SKIP_CLERK: "",
      NEXT_PUBLIC_APP_NAME: appName,
      CLERK_TELEMETRY_DISABLED: "1",
      CLERK_SECRET_KEY: "sk_test_fake",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("example.clerk.accounts.dev$").toString("base64")}`,
    },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"))
  assert.ok(line, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(line.slice("RESULT:".length)) as Record<string, { status: number; location: string | null }>
}

const protectedUrls = [
  "/en/admin",
  "/en/admin?host=attacker",
  "/en/admin?shop=proof-store.myshopify.com",
  "/en/dashboard/admin/stores?shop=proof-store.myshopify.com&host=x",
  "/en/settings?host=x",
]

for (const appName of ["CartRenew", "Pingza"]) {
  test(`${appName}: Shopify query params do not bypass Clerk on protected pages`, () => {
    const res = runProxy(appName, protectedUrls)
    for (const u of protectedUrls) {
      assert.equal(res[u].status, 307, u)
      assert.equal(res[u].location, "/en/sign-in", u)
    }
  })

  test(`${appName}: embedded Shopify entry paths still skip Clerk`, () => {
    const res = runProxy(appName, [
      "/app?shop=proof-store.myshopify.com&host=abc",
      "/shopify?shop=proof-store.myshopify.com&host=abc",
      "/?shop=proof-store.myshopify.com&host=abc",
      "/en/pricing?host=abc",
    ])
    assert.equal(res["/app?shop=proof-store.myshopify.com&host=abc"].status, 200)
    assert.equal(res["/shopify?shop=proof-store.myshopify.com&host=abc"].location, "/app")
    assert.equal(res["/?shop=proof-store.myshopify.com&host=abc"].location, "/app")
    assert.equal(res["/en/pricing?host=abc"].status, 200)
  })
}
