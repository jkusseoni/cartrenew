/**
 * Pure helpers for counting a WooCommerce order as a recovered sale.
 *
 * The plugin reports a paid order only when that shopper's cart was handed to
 * CartRenew earlier. The server then decides whether the cart can still be
 * marked recovered and whether the sale belongs on the merchant's dashboard.
 */

export type ServerCartStatus = 'pending' | 'messaged' | 'recovered' | 'lost' | 'opted_out' | string

export function wooExternalCartKey(storeId: string, cartKey: string): string {
  return `woocommerce:${storeId}:${cartKey}`
}

export type OrderRecoveryDecision =
  /** Mark the cart recovered. `countAsRecovered` says whether a WhatsApp message went out first. */
  | { action: 'mark_recovered'; countAsRecovered: boolean }
  /** Nothing to change: already recovered, or the cart is in a final state. */
  | { action: 'ignore'; reason: 'already_recovered' | 'closed' }

/**
 * pending  → the cart was received but no message went out (trial cap, bad
 *            phone, waiting to send). Marking it recovered stops a reminder
 *            from reaching someone who already paid, but the sale is not
 *            credited to CartRenew.
 * messaged → a WhatsApp reminder was accepted before the order: a recovered sale.
 */
export function decideOrderRecovery(status: ServerCartStatus): OrderRecoveryDecision {
  if (status === 'messaged') return { action: 'mark_recovered', countAsRecovered: true }
  if (status === 'pending') return { action: 'mark_recovered', countAsRecovered: false }
  if (status === 'recovered') return { action: 'ignore', reason: 'already_recovered' }
  return { action: 'ignore', reason: 'closed' }
}

/** Prefer the order's real total; fall back to the cart value the plugin sent earlier. */
export function recoveredRevenue(orderTotal: unknown, cartValue: unknown): number {
  const total = Number(orderTotal)
  if (Number.isFinite(total) && total > 0) return Math.round(total * 100) / 100
  const fallback = Number(cartValue)
  return Number.isFinite(fallback) && fallback > 0 ? Math.round(fallback * 100) / 100 : 0
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type OrderReport = {
  storeId: string
  cartKey: string
  orderId: string
  orderTotal: number | null
}

/** Validates the plugin's JSON body. Returns null when a required field is missing or malformed. */
export function parseOrderReport(body: unknown): OrderReport | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const storeId = typeof b.store_id === 'string' ? b.store_id.trim() : ''
  const cartKey = typeof b.cart_key === 'string' ? b.cart_key.trim() : ''
  const orderIdRaw = b.order_id
  const orderId =
    typeof orderIdRaw === 'number' || typeof orderIdRaw === 'string' ? String(orderIdRaw).trim() : ''
  if (!UUID_RE.test(storeId)) return null
  if (!cartKey || cartKey.length > 191) return null
  if (!orderId || orderId.length > 64) return null
  const total = Number(b.order_total)
  return {
    storeId,
    cartKey,
    orderId,
    orderTotal: Number.isFinite(total) && total >= 0 ? total : null,
  }
}
