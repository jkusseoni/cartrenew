import assert from 'node:assert/strict'
import test from 'node:test'

// Pingza skips per-shop webhook registration, keeping this test to the store write.
process.env.NEXT_PUBLIC_APP_NAME = 'Pingza'
process.env.SHOPIFY_API_KEY = 'test-client-id'
process.env.SHOPIFY_API_SECRET = 'test-client-secret'

type Row = Record<string, unknown>

test('duplicate store insert saves the exchanged token on the winning row', async (t) => {
  const { installShopifyStoreFromSessionToken } = await import('@/lib/shopify/token-exchange')
  const { supabaseAdmin } = await import('@/lib/supabase')
  const { prisma } = await import('@/lib/prisma')

  const shop = 'race-shop.myshopify.com'
  // Inserted by a concurrent request/webhook after our lookup, without a token.
  const store: Row = {
    id: 'store-raced',
    shopify_domain: shop,
    shopify_access_token: null,
    billing_status: 'active',
  }
  const updates: Row[] = []
  let lookups = 0

  const originalFrom = supabaseAdmin.from
  const originalFetch = globalThis.fetch
  const originalFindUnique = prisma.merchant.findUnique
  ;(prisma.merchant as unknown as { findUnique: unknown }).findUnique = async () => ({ id: 'm-1' })
  ;(supabaseAdmin as unknown as { from: unknown }).from = () => {
    let action: 'lookup' | 'insert' | 'update' = 'lookup'
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      insert: () => ((action = 'insert'), query),
      update: (patch: Row) => {
        action = 'update'
        updates.push(patch)
        Object.assign(store, patch)
        return query
      },
      maybeSingle: async () => {
        if (action === 'insert') return { data: null, error: { code: '23505', message: 'duplicate' } }
        if (action === 'update') return { data: { id: store.id }, error: null }
        lookups += 1
        return { data: null, error: null }
      },
    }
    return query
  }
  globalThis.fetch = (async () =>
    Response.json({
      access_token: 'fresh-offline-token',
      expires_in: 3600,
      refresh_token: 'fresh-refresh-token',
      refresh_token_expires_in: 7776000,
    })) as typeof fetch

  t.after(() => {
    ;(supabaseAdmin as unknown as { from: unknown }).from = originalFrom
    globalThis.fetch = originalFetch
    ;(prisma.merchant as unknown as { findUnique: unknown }).findUnique = originalFindUnique
  })

  const result = await installShopifyStoreFromSessionToken(shop, 'session-token')

  assert.equal(lookups, 1)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.storeId, 'store-raced')
  assert.equal(updates.length, 1)
  assert.equal(store.shopify_access_token, 'fresh-offline-token')
  assert.equal(store.shopify_refresh_token, 'fresh-refresh-token')
  assert.equal(store.billing_status, 'active')
})
