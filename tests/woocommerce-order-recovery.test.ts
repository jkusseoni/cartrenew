import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideOrderRecovery,
  parseOrderReport,
  recoveredRevenue,
  wooExternalCartKey,
} from '../lib/woocommerce/order-recovery'

const STORE = '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b'

test('external key matches the one /abandoned-cart stores', () => {
  assert.equal(wooExternalCartKey(STORE, 'user_7'), `woocommerce:${STORE}:user_7`)
})

test('a messaged cart is a recovered sale', () => {
  assert.deepEqual(decideOrderRecovery('messaged'), { action: 'mark_recovered', countAsRecovered: true })
})

test('a pending cart is closed but not credited', () => {
  assert.deepEqual(decideOrderRecovery('pending'), { action: 'mark_recovered', countAsRecovered: false })
})

test('recovered, lost and opted_out carts are left alone', () => {
  assert.deepEqual(decideOrderRecovery('recovered'), { action: 'ignore', reason: 'already_recovered' })
  assert.deepEqual(decideOrderRecovery('lost'), { action: 'ignore', reason: 'closed' })
  assert.deepEqual(decideOrderRecovery('opted_out'), { action: 'ignore', reason: 'closed' })
})

test('revenue prefers the order total and falls back to the cart value', () => {
  assert.equal(recoveredRevenue('1499.50', 1200), 1499.5)
  assert.equal(recoveredRevenue(0, '1200'), 1200)
  assert.equal(recoveredRevenue(null, null), 0)
  assert.equal(recoveredRevenue('abc', -5), 0)
})

test('parseOrderReport accepts the plugin body', () => {
  assert.deepEqual(
    parseOrderReport({ store_id: STORE, cart_key: 'session_abc', order_id: 812, order_total: '999.00' }),
    { storeId: STORE, cartKey: 'session_abc', orderId: '812', orderTotal: 999 }
  )
})

test('parseOrderReport rejects missing or malformed fields', () => {
  assert.equal(parseOrderReport(null), null)
  assert.equal(parseOrderReport({ store_id: 'not-a-uuid', cart_key: 'a', order_id: 1 }), null)
  assert.equal(parseOrderReport({ store_id: STORE, cart_key: '', order_id: 1 }), null)
  assert.equal(parseOrderReport({ store_id: STORE, cart_key: 'a' }), null)
  assert.equal(
    parseOrderReport({ store_id: STORE, cart_key: 'a', order_id: 1, order_total: 'x' })?.orderTotal,
    null
  )
})
