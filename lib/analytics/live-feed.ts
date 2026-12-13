export type AbandonedCartFeedRow = {
  id: string
  customer_name: string | null
  cart_value: number | string | null
  status: string | null
  created_at: string
  items?: unknown
}

export type LiveFeedItem = {
  id: string
  customerName: string
  cartValue: number
  status: string
  createdAt: string
  channel: string
  itemsSummary?: string
}

export const LIVE_FEED_LIMIT = 20

function summarizeItems(items: unknown): string | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined
  const first = items[0] as { title?: unknown; name?: unknown; quantity?: unknown } | null
  const title =
    first && typeof first.title === 'string'
      ? first.title
      : first && typeof first.name === 'string'
        ? first.name
        : null
  const count = items.length
  const label = `${count} Item${count === 1 ? '' : 's'}`
  if (!title) return label
  const qty = typeof first?.quantity === 'number' ? first.quantity : 1
  return `${label} (${title} x${qty}${count > 1 ? '...' : ''})`
}

/** Map a real abandoned_carts row to the dashboard's Recovery Stream row. */
export function toLiveFeedItem(row: AbandonedCartFeedRow): LiveFeedItem {
  const name = typeof row.customer_name === 'string' ? row.customer_name.trim() : ''
  const value = Number(row.cart_value ?? 0)
  return {
    id: row.id,
    customerName: name || 'Guest checkout',
    cartValue: Number.isFinite(value) ? value : 0,
    status: (row.status || 'pending').toUpperCase(),
    createdAt: row.created_at,
    // abandoned_carts has no channel column; don't claim one we can't see.
    channel: '—',
    itemsSummary: summarizeItems(row.items),
  }
}
