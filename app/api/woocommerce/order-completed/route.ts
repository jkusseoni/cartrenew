// app/api/woocommerce/order-completed/route.ts
//
// The "CartRenew for WooCommerce" plugin (0.1.5+) calls this when an order is
// paid for a cart it handed to CartRenew earlier. We mark that cart recovered
// so no further reminder goes out, and when a WhatsApp reminder was sent
// before the order, we count the sale on the merchant's dashboard.
//
// Auth: Authorization: Bearer <api_key>, checked against stores.api_key for
// the store_id in the body (same as /abandoned-cart).
// Idempotent: a second report for the same cart changes nothing.

import { NextRequest, NextResponse } from 'next/server'
import { brand } from '@/lib/brand'
import { legacyCommerceRouteEnabled } from '@/lib/privacy/legacy-commerce'
import { supabaseAdmin } from '@/lib/supabase'
import { recordRecoveredCart } from '@/lib/services/analytics-daily'
import { apiKeysMatch } from '@/lib/woocommerce/store-owner'
import {
  decideOrderRecovery,
  parseOrderReport,
  recoveredRevenue,
  wooExternalCartKey,
} from '@/lib/woocommerce/order-recovery'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  if (!legacyCommerceRouteEnabled(brand.isDefault)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const authHeader = req.headers.get('authorization') || ''
  const apiKey = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : ''
  if (!apiKey) {
    return NextResponse.json(
      { error: 'Missing Authorization: Bearer <api_key> header.' },
      { status: 401 }
    )
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const report = parseOrderReport(body)
  if (!report) {
    return NextResponse.json(
      { error: 'store_id (UUID), cart_key and order_id are required.' },
      { status: 400 }
    )
  }

  const { data: store, error: storeError } = await supabaseAdmin
    .from('stores')
    .select('id, api_key')
    .eq('id', report.storeId)
    .maybeSingle()

  if (storeError || !store) {
    return NextResponse.json({ error: 'Unknown store_id.' }, { status: 404 })
  }
  if (!apiKeysMatch(store.api_key, apiKey)) {
    return NextResponse.json({ error: 'Invalid API key for this store.' }, { status: 401 })
  }

  const { data: cart, error: cartError } = await supabaseAdmin
    .from('abandoned_carts')
    .select('id, status, cart_value')
    .eq('store_id', report.storeId)
    .eq('external_cart_key', wooExternalCartKey(report.storeId, report.cartKey))
    .maybeSingle()

  if (cartError) {
    console.error('CartRenew WooCommerce: order-completed cart lookup failed', cartError)
    return NextResponse.json({ error: 'Lookup failed.' }, { status: 500 })
  }
  // The cart never reached the server (for example the plugin's send failed).
  if (!cart) {
    return NextResponse.json({ status: 'not_found' }, { status: 200 })
  }

  const decision = decideOrderRecovery(cart.status)
  if (decision.action === 'ignore') {
    return NextResponse.json({ status: decision.reason }, { status: 200 })
  }

  // Guarded on the status we read, so two reports racing each other (the
  // plugin's paid hooks can fire twice) only count the sale once.
  const { data: updated, error: updateError } = await supabaseAdmin
    .from('abandoned_carts')
    .update({ status: 'recovered', recovery_completed_at: new Date().toISOString() })
    .eq('id', cart.id)
    .eq('status', cart.status)
    .select('id')
    .maybeSingle()

  if (updateError) {
    console.error('CartRenew WooCommerce: failed to mark cart recovered', updateError)
    return NextResponse.json({ error: 'Update failed.' }, { status: 500 })
  }
  if (!updated) {
    return NextResponse.json({ status: 'already_recovered' }, { status: 200 })
  }

  if (!decision.countAsRecovered) {
    // No reminder went out, so the sale isn't CartRenew's to claim.
    return NextResponse.json({ status: 'closed_without_message' }, { status: 200 })
  }

  const revenue = recoveredRevenue(report.orderTotal, cart.cart_value)
  await recordRecoveredCart(report.storeId, revenue)

  return NextResponse.json({ status: 'recovered', revenue }, { status: 200 })
}
