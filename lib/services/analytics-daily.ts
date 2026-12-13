import { supabaseAdmin } from '@/lib/supabase'

/**
 * Adds one recovered cart and its revenue to today's analytics_daily row for
 * the store. Mirrors the Shopify webhook's counter so WooCommerce sales show
 * in the same dashboard totals.
 */
export async function recordRecoveredCart(
  storeId: string,
  revenue: number,
  attempt = 1
): Promise<void> {
  const today = new Date().toISOString().split('T')[0]

  const { data: existing, error: readError } = await supabaseAdmin
    .from('analytics_daily')
    .select('id, carts_recovered, revenue_recovered')
    .eq('store_id', storeId)
    .eq('date', today)
    .maybeSingle()

  if (readError) {
    console.error('analytics_daily read failed', readError)
    return
  }

  if (existing) {
    const { error } = await supabaseAdmin
      .from('analytics_daily')
      .update({
        carts_recovered: (Number(existing.carts_recovered) || 0) + 1,
        revenue_recovered: (Number(existing.revenue_recovered) || 0) + revenue,
      })
      .eq('id', existing.id)
    if (error) console.error('analytics_daily update failed', error)
    return
  }

  const { error } = await supabaseAdmin.from('analytics_daily').insert({
    store_id: storeId,
    date: today,
    carts_recovered: 1,
    revenue_recovered: revenue,
  })
  // Two sales on the first event of the day can race on (store_id, date):
  // the loser re-reads the row the winner created and adds to it.
  if (error?.code === '23505' && attempt === 1) {
    return recordRecoveredCart(storeId, revenue, 2)
  }
  if (error) console.error('analytics_daily insert failed', error)
}
