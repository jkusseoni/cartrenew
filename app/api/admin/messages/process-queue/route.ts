export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/api-auth'
import { processDueRetries } from '@/lib/services/recovery-dispatch'
import { hasWhatsAppCredentials } from '@/lib/services/whatsapp-meta'

/**
 * Manual trigger for the WhatsApp retry worker. The same worker runs on the
 * /api/cart-recovery cron; this route only exists for admins to drain the
 * queue on demand.
 */
export async function POST(req: Request) {
  try {
    // Admin role (Clerk publicMetadata.role) or ADMIN_PROCESS_SECRET header.
    const unauthorized = await requireAdmin(req)
    if (unauthorized) return unauthorized

    if (!hasWhatsAppCredentials()) {
      return NextResponse.json({ error: 'WhatsApp credentials missing or placeholder' }, { status: 500 })
    }

    const { expired, results } = await processDueRetries({ limit: 50 })
    const successes = results.filter((r) => r.outcome === 'sent').length

    return NextResponse.json({
      processed: results.length,
      expired,
      successes,
      failures: results.length - successes,
      results,
    })
  } catch (err: any) {
    console.error('Queue processing error:', err)
    return NextResponse.json({ error: err?.message || String(err) }, { status: 500 })
  }
}
