import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { toLiveFeedItem } from '../lib/analytics/live-feed'

test('maps a real abandoned cart row', () => {
  const item = toLiveFeedItem({
    id: 'abc',
    customer_name: 'Priya',
    cart_value: '1299.50',
    status: 'recovered',
    created_at: '2026-12-13T03:00:00Z',
    items: [{ title: 'Kurta', quantity: 2 }, { title: 'Scarf' }],
  })
  assert.equal(item.customerName, 'Priya')
  assert.equal(item.cartValue, 1299.5)
  assert.equal(item.status, 'RECOVERED')
  assert.equal(item.itemsSummary, '2 Items (Kurta x2...)')
  assert.equal(item.channel, '—')
})

test('missing name and status fall back safely', () => {
  const item = toLiveFeedItem({
    id: 'x',
    customer_name: null,
    cart_value: null,
    status: null,
    created_at: '2026-12-13T03:00:00Z',
  })
  assert.equal(item.customerName, 'Guest checkout')
  assert.equal(item.cartValue, 0)
  assert.equal(item.status, 'PENDING')
  assert.equal(item.itemsSummary, undefined)
})

test('sample names only live behind the development check', () => {
  const src = readFileSync(new URL('../app/api/analytics/route.ts', import.meta.url), 'utf8')
  assert.ok(!src.includes('FALLBACK_ANALYTICS'))
  const helper = src.slice(src.indexOf('function noStorePayload'), src.indexOf('async function loadLiveFeed'))
  assert.ok(helper.includes("process.env.NODE_ENV === 'development'"))
  assert.ok(helper.includes('liveFeed: [] as LiveFeedItem[]'))
})
