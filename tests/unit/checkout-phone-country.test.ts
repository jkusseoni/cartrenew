import assert from 'node:assert/strict'
import test from 'node:test'

import { extractCheckoutPhone, normalizeCheckoutPhone } from '../../lib/whatsapp/checkout-consent'
import { toE164 } from '../../lib/phone'

const customerOf = (payload: Record<string, unknown>) =>
  (payload.customer as Record<string, unknown> | undefined) ?? {}

test('national shipping phone uses the shipping country (CartRenew)', () => {
  const payload = { shipping_address: { phone: '(415) 555-2671', country_code: 'US' } }
  const phone = extractCheckoutPhone(payload, customerOf(payload), { isDefaultBrand: true })
  assert.equal(phone, '+14155552671')
  assert.deepEqual(toE164(phone), { ok: true, e164: '+14155552671' })
})

test('national billing phone uses the billing country, dropping the trunk 0', () => {
  const payload = {
    shipping_address: { country_code: 'US' },
    billing_address: { phone: '07700 900123', country_code: 'GB' },
  }
  assert.equal(
    extractCheckoutPhone(payload, customerOf(payload), { isDefaultBrand: true }),
    '+447700900123'
  )
})

test('Pingza SMS opt-in phone falls back to the shipping, then billing country', () => {
  const shipping = {
    sms_marketing_phone: '098765 43210',
    shipping_address: { phone: '+919800000009', country_code: 'IN' },
    billing_address: { country_code: 'US' },
  }
  assert.equal(
    extractCheckoutPhone(shipping, customerOf(shipping), { isDefaultBrand: false }),
    '+919876543210'
  )

  const billingOnly = { sms_marketing_phone: '4155552671', billing_address: { country_code: 'us' } }
  assert.equal(
    extractCheckoutPhone(billingOnly, customerOf(billingOnly), { isDefaultBrand: false }),
    '+14155552671'
  )
})

test('phones with a country prefix are kept; unknown countries stay raw', () => {
  const international = {
    sms_marketing_phone: '+91 98000 00002',
    shipping_address: { country_code: 'US' },
  }
  assert.equal(
    extractCheckoutPhone(international, customerOf(international), { isDefaultBrand: false }),
    '+919800000002'
  )

  const noCountry = { phone: '0412 345 678' }
  assert.equal(
    extractCheckoutPhone(noCountry, customerOf(noCountry), { isDefaultBrand: false }),
    '0412 345 678'
  )
  assert.equal(normalizeCheckoutPhone('0412 345 678', 'ZZ'), '0412 345 678')
})

test('Italian numbers keep their leading 0', () => {
  assert.equal(normalizeCheckoutPhone('06 1234 5678', 'IT'), '+390612345678')
  assert.equal(normalizeCheckoutPhone('312 345 6789', 'IT'), '+393123456789')
})
