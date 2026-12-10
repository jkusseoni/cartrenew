import assert from 'node:assert/strict'
import test from 'node:test'

// Pingza brand: phone-less carts stay pending and may still have an email path.
process.env.NEXT_PUBLIC_APP_NAME = 'Pingza'
process.env.NEXT_PUBLIC_APP_URL ||= 'https://app.pingza.test'

type Row = Record<string, unknown>

function cart(id: string, second: number, extra: Row): Row {
  return {
    id,
    store_id: 'store-1',
    customer_phone: null,
    customer_email: null,
    customer_name: null,
    checkout_url: 'https://shop.example/checkout',
    status: 'pending',
    platform: 'shopify',
    sms_marketing_consent: false,
    email_marketing_consent: false,
    processing_started_at: null,
    created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    updated_at: `2026-10-08T10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}.000Z`,
    ...extra,
  }
}

/** Minimal chainable PostgREST stand-in backed by in-memory arrays. */
function fakeFrom(tables: Record<string, Row[]>) {
  return (table: string) => {
    const source = (tables[table] ??= [])
    let op: 'select' | 'insert' | 'update' = 'select'
    let values: Row = {}
    const filters: Array<(row: Row) => boolean> = []
    const orders: Array<{ column: string; ascending: boolean }> = []
    let window: [number, number] | null = null

    const rows = () => {
      let out = source.filter((row) => filters.every((f) => f(row)))
      for (const { column, ascending } of [...orders].reverse()) {
        out = [...out].sort((a, b) => {
          const c = String(a[column]).localeCompare(String(b[column]))
          return ascending ? c : -c
        })
      }
      return window ? out.slice(window[0], window[1] + 1) : out
    }

    const run = async (single = false) => {
      if (op === 'insert') {
        const inserted = { id: `${table}-${source.length + 1}`, ...values }
        source.push(inserted)
        return { data: single ? inserted : [inserted], error: null }
      }
      const matched = rows()
      if (op === 'update') matched.forEach((row) => Object.assign(row, values))
      return { data: single ? matched[0] ?? null : matched, error: null }
    }

    const query: Record<string, unknown> = {
      select: () => query,
      eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), query),
      neq: (column: string, value: unknown) => (filters.push((r) => r[column] !== value), query),
      not: (column: string, operator: string, value: unknown) => {
        if (operator === 'is' && value === null) filters.push((r) => r[column] !== null)
        return query
      },
      in: (column: string, list: unknown[]) => (filters.push((r) => list.includes(r[column])), query),
      gte: () => query,
      lt: () => query,
      or: () => query,
      order: (column: string, options: { ascending: boolean }) => (orders.push({ column, ...options }), query),
      range: (from: number, to: number) => ((window = [from, to]), query),
      limit: (n: number) => ((window = [0, n - 1]), query),
      insert: (row: Row) => ((op = 'insert'), (values = row), query),
      update: (row: Row) => ((op = 'update'), (values = row), query),
      single: () => run(true),
      maybeSingle: () => run(true),
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => run().then(resolve, reject),
    }
    return query
  }
}

test('phone-less pending carts do not use first-attempt slots', async (t) => {
  const { supabaseAdmin } = await import('@/lib/supabase')
  const { brand } = await import('@/lib/brand')
  const { processFirstAttempts } = await import('@/lib/services/recovery-dispatch')
  assert.equal(brand.isDefault, false)

  const carts: Row[] = [
    // A backlog bigger than several pages: WhatsApp consent, no phone, no email consent.
    ...Array.from({ length: 150 }, (_, i) =>
      cart(`missing-${i}`, i, { sms_marketing_consent: true })
    ),
    // Email consent but no phone: must still reach the email path.
    cart('email-only', 200, {
      email_marketing_consent: true,
      customer_email: 'shopper@example.com',
    }),
    // Sendable WhatsApp cart behind the backlog.
    cart('valid', 201, { customer_phone: '+14155552671', sms_marketing_consent: true }),
  ]
  const tables: Record<string, Row[]> = { abandoned_carts: carts, messages: [] }

  const originalFrom = supabaseAdmin.from
  const originalFetch = global.fetch
  const originalEnv = { ...process.env }
  process.env.WHATSAPP_ACCESS_TOKEN = 'EAAtestaccesstoken1234567890'
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456'
  global.fetch = async () =>
    new Response(JSON.stringify({ messages: [{ id: 'wamid.test' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  ;(supabaseAdmin as unknown as { from: unknown }).from = fakeFrom(tables)

  t.after(() => {
    ;(supabaseAdmin as unknown as { from: unknown }).from = originalFrom
    global.fetch = originalFetch
    process.env = originalEnv
  })

  const results = await processFirstAttempts({ limit: 25 })
  const byCart = new Map(results.map((r) => [r.cartId, r]))

  assert.equal(byCart.get('valid')?.outcome, 'sent')
  const emailResult = byCart.get('email-only')
  assert.ok(emailResult, 'email-only cart was processed')
  assert.notEqual(emailResult.reason, 'missing_phone')
  assert.ok(
    carts.find((c) => c.id === 'email-only')?.processing_started_at,
    'email-only cart was claimed for the email path'
  )

  // The backlog stays pending and untouched for when a phone arrives.
  const backlog = carts.filter((c) => String(c.id).startsWith('missing-'))
  assert.ok(backlog.every((c) => c.status === 'pending' && c.processing_started_at === null))
  assert.equal(tables.messages.filter((m) => m.cart_id === 'valid').length, 1)
})
