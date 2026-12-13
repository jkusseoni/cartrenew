/**
 * Shared WhatsApp recovery send bookkeeping.
 *
 * Invariants:
 * - abandoned_carts.status becomes 'messaged' (with message_sent_at) only after
 *   the Graph API accepted the message.
 * - Every Graph attempt has a `messages` row, so Meta status webhooks can map
 *   whatsapp_message_id back to the cart.
 * - A rejected attempt is recorded on the cart (last_send_error /
 *   last_send_failed_at); after the final attempt the cart becomes 'lost'.
 * - Retries are capped at MAX_SEND_ATTEMPTS and never sent for reminders older
 *   than RECOVERY_SEND_MAX_AGE_MS.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { supabaseAdmin } from '@/lib/supabase'
import { maskPhone } from '@/lib/phone'
import { getTrackedRecoveryUrl } from '@/lib/recovery-link'
import { recordAccessAudit } from '@/lib/privacy/access-audit'
import { storedCustomerError } from '@/lib/privacy/sanitize-customer-text'
import { redactSecrets } from '@/lib/services/redact-secrets'
import { brand } from '@/lib/brand'
import { cronFirstChannel, NO_MARKETING_CONSENT } from '@/lib/email/cron-candidate'
import { permanentEmailSkipError } from '@/lib/email/email-skip'
import { deliverPreparedEmail, prepareRecoveryEmail } from '@/lib/email/prepare-recovery-email'
import {
  decideAfterAttempt,
  dueRecoveryScheduleFilter,
  MAX_SEND_ATTEMPTS,
  RECOVERY_SEND_MAX_AGE_MS,
  type SendOutcomeDecision,
} from '@/lib/recovery-retry-policy'
import {
  buildAbandonedCartTemplateVariables,
  resolveWhatsAppRecipient,
  sendNamedWhatsAppTemplate,
  sendWhatsAppMessage,
  type WhatsAppSendResult,
  whatsAppTemplateLanguage,
} from '@/lib/services/whatsapp-meta'
import { WHATSAPP_OPTED_OUT_ERROR } from '@/lib/whatsapp/opt-out'

export const RECOVERY_TEMPLATE_NAME = 'abandoned_cart_reminder'

/** A first-attempt claim older than this is considered abandoned (crashed run). */
const CART_CLAIM_STALE_MS = 15 * 60 * 1000

/**
 * A message 'queued' (claimed for a send) longer than this belongs to a run
 * that died mid-send. Same window as the cart claim.
 */
export const MESSAGE_CLAIM_STALE_MS = 15 * 60 * 1000

export const STALE_CLAIM_ERROR = 'stale_claim'

/** Postgres undefined_column / PostgREST unknown column: migration not applied yet. */
function isMissingColumnError(error: { code?: string | null; message?: string | null }): boolean {
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    /processing_started_at/.test(error.message ?? '')
  )
}

/**
 * PostgREST filter for stale queued rows. Rows claimed by the retry pass
 * carry processing_started_at; rows inserted straight as 'queued' (first
 * attempts, webhook dispatch) have it null and are judged by created_at,
 * which is when their send started.
 */
export function staleQueuedMessageFilter(staleBefore: string): string {
  return [
    `processing_started_at.lt.${staleBefore}`,
    `and(processing_started_at.is.null,created_at.lt.${staleBefore})`,
  ].join(',')
}

/** Max ids per `.in()` filter, keeps PostgREST URLs short. */
const IN_FILTER_CHUNK = 100

/**
 * Run deadline for the cron worker. Scoped with AsyncLocalStorage so the
 * per-item checks (claimCartForFirstAttempt, the retry loop) see it without
 * threading it through every call; outside withRecoveryRunDeadline there is
 * no deadline (webhook and WooCommerce dispatch are unaffected).
 */
const runDeadline = new AsyncLocalStorage<number>()

export const RECOVERY_RUN_DEADLINE_REACHED = 'run_deadline_reached'

class RecoveryRunDeadlineError extends Error {
  constructor() {
    super(RECOVERY_RUN_DEADLINE_REACHED)
    this.name = 'RecoveryRunDeadlineError'
  }
}

export function withRecoveryRunDeadline<T>(deadlineAt: number, fn: () => Promise<T>): Promise<T> {
  return runDeadline.run(deadlineAt, fn)
}

function recoveryRunDeadlineReached(): boolean {
  const deadlineAt = runDeadline.getStore()
  return deadlineAt !== undefined && Date.now() >= deadlineAt
}

function nowIso() {
  return new Date().toISOString()
}

function chunk<T>(values: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
  return out
}

export function sendRecoveryTemplate({
  phone,
  customerName,
  checkoutUrl,
}: {
  phone: string
  customerName?: string | null
  checkoutUrl: string
}): Promise<WhatsAppSendResult> {
  return sendWhatsAppMessage(phone, {
    templateName: RECOVERY_TEMPLATE_NAME,
    languageCode: whatsAppTemplateLanguage(),
    bodyVariables: buildAbandonedCartTemplateVariables({ customerName, checkoutUrl }),
  })
}

/** Send a named template. Does not change abandoned-cart recovery. */
export function sendNamedTemplate({
  phone,
  templateName,
  languageCode = whatsAppTemplateLanguage(),
  bodyVariables = [],
}: {
  phone: string
  templateName: string
  languageCode?: string
  bodyVariables?: string[]
}): Promise<WhatsAppSendResult> {
  return sendNamedWhatsAppTemplate(phone, templateName, { languageCode, bodyVariables })
}

async function markCartEmailSkipped(cartId: string, reason: string) {
  const { error } = await supabaseAdmin
    .from('abandoned_carts')
    .update({
      status: 'skipped',
      last_send_error: storedCustomerError(reason),
      last_send_failed_at: nowIso(),
    })
    .eq('id', cartId)
    .eq('status', 'pending')

  if (error) {
    console.error(`Failed to mark cart ${cartId} skipped:`, redactSecrets(error.message))
  }
}

export async function markCartMessaged(cartId: string, sentAt: string) {
  const { error } = await supabaseAdmin
    .from('abandoned_carts')
    .update({ status: 'messaged', message_sent_at: sentAt })
    .eq('id', cartId)
    .eq('status', 'pending')

  if (error) console.error(`Failed to mark cart ${cartId} messaged:`, error.message)
}

/**
 * Record a rejected/unsendable attempt on carts. `final` moves still-pending
 * carts to 'lost', or 'opted_out' when the recipient opted out. The failure
 * columns are written separately so a missing migration can't block the
 * status change.
 */
export async function recordCartSendFailure(
  cartIds: string | string[],
  reason: string,
  { final }: { final: boolean }
) {
  const ids = Array.from(new Set(Array.isArray(cartIds) ? cartIds : [cartIds])).filter(Boolean)
  const failedAt = nowIso()
  const finalStatus = reason === WHATSAPP_OPTED_OUT_ERROR ? 'opted_out' : 'lost'

  for (const batch of chunk(ids, IN_FILTER_CHUNK)) {
    if (final) {
      const { error } = await supabaseAdmin
        .from('abandoned_carts')
        .update({ status: finalStatus })
        .in('id', batch)
        .eq('status', 'pending')
      if (error) console.error('Failed to mark carts lost after send failure:', error.message)
    }

    const { error } = await supabaseAdmin
      .from('abandoned_carts')
      .update({ last_send_error: storedCustomerError(reason), last_send_failed_at: failedAt })
      .in('id', batch)
    if (error) {
      console.error(
        'Failed to record send failure on carts (is db/migrations/2026-10-02-whatsapp-send-failures.sql applied?):',
        error.message
      )
    }
  }
}

/** Persist one attempt's outcome on the messages row and the cart. */
export async function recordAttemptOutcome({
  messageId,
  cartId,
  attemptsMade,
  accepted,
  whatsappMessageId,
  error,
}: {
  messageId: string
  cartId: string
  attemptsMade: number
  accepted: boolean
  whatsappMessageId?: string | null
  error?: string | null
}): Promise<SendOutcomeDecision> {
  const safeError = error ? storedCustomerError(error) : error
  const decision = decideAfterAttempt(accepted, safeError, attemptsMade)
  const at = nowIso()

  const messageUpdate =
    decision.kind === 'sent'
      ? {
          status: 'sent',
          whatsapp_message_id: whatsappMessageId || null,
          sent_at: at,
          attempt_count: attemptsMade,
          error_message: null,
          next_retry_at: null,
        }
      : decision.kind === 'retry'
        ? {
            status: 'pending',
            error_message: safeError || 'send_failed',
            attempt_count: attemptsMade,
            next_retry_at: decision.nextRetryAt,
          }
        : {
            status: 'failed',
            error_message: decision.reason,
            attempt_count: attemptsMade,
            next_retry_at: null,
          }

  const { error: messageError } = await supabaseAdmin
    .from('messages')
    .update(messageUpdate)
    .eq('id', messageId)
    .in('status', ['queued', 'pending'])
  if (messageError) {
    console.error(`Failed to record attempt outcome on message ${messageId}:`, messageError.message)
  }

  if (decision.kind === 'sent') {
    if (!whatsappMessageId) {
      console.warn(`Graph accepted message for cart ${cartId} without a message id — delivery status can't be tracked`)
    }
    await markCartMessaged(cartId, at)
    void recordAccessAudit({
      shop: null,
      action: 'send',
      actor: 'recovery-dispatch',
      count: 1,
    })
  } else {
    await recordCartSendFailure(cartId, safeError || 'send_failed', { final: decision.kind === 'failed' })
  }

  return decision
}

type CartRow = {
  id: string
  store_id: string
  customer_phone: string | null
  customer_name: string | null
  checkout_url: string | null
  sms_marketing_consent?: boolean | null
  email_marketing_consent?: boolean | null
}

const FIRST_ATTEMPT_CART_COLUMNS = 'id, store_id, customer_phone, customer_name, checkout_url'
/** CartRenew's schema has no consent columns, so only Pingza selects them. */
const CART_CONSENT_COLUMNS = brand.isDefault ? '' : ', sms_marketing_consent, email_marketing_consent'

async function loadCartPlatform(cartId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from('abandoned_carts')
    .select('platform')
    .eq('id', cartId)
    .maybeSingle()
  if (error) return null
  return typeof data?.platform === 'string' ? data.platform : null
}

export type RecoveryRunResult = {
  id: string
  cartId: string
  outcome: 'sent' | 'retry_scheduled' | 'failed' | 'skipped'
  reason?: string | null
}

function outcomeFromDecision(decision: SendOutcomeDecision): RecoveryRunResult['outcome'] {
  return decision.kind === 'sent' ? 'sent' : decision.kind === 'retry' ? 'retry_scheduled' : 'failed'
}

/**
 * Atomically claim a pending cart for its first send (stamps
 * processing_started_at; a claim older than CART_CLAIM_STALE_MS can be
 * taken over). Shared by the cron and the WooCommerce ingest route so they
 * can't both dispatch the same cart. Returns false when another worker holds
 * the claim or the cart is no longer pending; throws on DB errors and, inside
 * withRecoveryRunDeadline, once the run deadline has passed.
 */
export async function claimCartForFirstAttempt(cartId: string): Promise<boolean> {
  // Stop claiming new carts once the run budget is spent; the next cron run
  // picks them up. Thrown (not `false`) so the result says why it was skipped.
  if (recoveryRunDeadlineReached()) throw new RecoveryRunDeadlineError()
  const staleBefore = new Date(Date.now() - CART_CLAIM_STALE_MS).toISOString()
  const { data, error } = await supabaseAdmin
    .from('abandoned_carts')
    .update({ processing_started_at: nowIso() })
    .eq('id', cartId)
    .eq('status', 'pending')
    .or(`processing_started_at.is.null,processing_started_at.lt.${staleBefore}`)
    .select('id')

  if (error) throw new Error(`claim failed for cart ${cartId}: ${error.message}`)
  return (data?.length ?? 0) > 0
}

async function attemptEmailFirst(cart: CartRow): Promise<RecoveryRunResult> {
  if (!(await claimCartForFirstAttempt(cart.id))) {
    return { id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'already_claimed' }
  }
  if (await cartHasMessageRow(cart.id)) {
    return { id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'already_attempted' }
  }

  const prepared = await prepareRecoveryEmail(cart.id)
  if (!prepared.ok) {
    const skipError = !brand.isDefault ? permanentEmailSkipError(prepared.reason) : null
    if (skipError) await markCartEmailSkipped(cart.id, skipError)
    return { id: cart.id, cartId: cart.id, outcome: 'skipped', reason: prepared.reason }
  }

  const { data: messageRow, error: insertError } = await supabaseAdmin
    .from('messages')
    .insert({
      cart_id: cart.id,
      store_id: cart.store_id,
      phone: null,
      email: prepared.email,
      channel: 'email',
      template_name: 'abandoned_cart_email',
      status: 'queued',
      attempt_count: 0,
      next_retry_at: null,
    })
    .select('id')
    .single()

  if (insertError || !messageRow?.id) {
    console.error(
      `Failed to insert email message for cart ${cart.id}:`,
      redactSecrets(insertError?.message ?? '')
    )
    return { id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'message_insert_failed' }
  }

  const send = await deliverPreparedEmail(prepared)
  const decision = await recordAttemptOutcome({
    messageId: messageRow.id,
    cartId: cart.id,
    attemptsMade: 1,
    accepted: send.ok,
    whatsappMessageId: send.ok ? send.id : null,
    error: send.ok ? null : send.error,
  })
  return {
    id: messageRow.id,
    cartId: cart.id,
    outcome: outcomeFromDecision(decision),
    reason: send.ok ? null : send.error ?? null,
  }
}

async function attemptEmailRetry(
  message: PendingMessageRow,
  attemptsSoFar: number
): Promise<RecoveryRunResult> {
  const { data: extra, error: extraError } = await supabaseAdmin
    .from('messages')
    .select('channel, email')
    .eq('id', message.id)
    .maybeSingle()
  if (extraError || extra?.channel !== 'email') {
    await failMessage(message.id, 'email_channel_unavailable', 'queued')
    return {
      id: message.id,
      cartId: message.cart_id,
      outcome: 'skipped',
      reason: extraError ? redactSecrets(extraError.message) : 'email_channel_unavailable',
    }
  }

  const prepared = await prepareRecoveryEmail(message.cart_id)
  if (!prepared.ok) {
    await failMessage(message.id, prepared.reason, 'queued')
    await recordCartSendFailure(message.cart_id, prepared.reason, { final: true })
    return { id: message.id, cartId: message.cart_id, outcome: 'failed', reason: prepared.reason }
  }

  const send = await deliverPreparedEmail(prepared)
  const decision = await recordAttemptOutcome({
    messageId: message.id,
    cartId: message.cart_id,
    attemptsMade: attemptsSoFar + 1,
    accepted: send.ok,
    whatsappMessageId: send.ok ? send.id : null,
    error: send.ok ? null : send.error,
  })
  return {
    id: message.id,
    cartId: message.cart_id,
    outcome: outcomeFromDecision(decision),
    reason: send.ok ? null : send.error ?? null,
  }
}

async function cartHasMessageRow(cartId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('messages')
    .select('id')
    .eq('cart_id', cartId)
    .limit(1)
  if (error) throw new Error(`message lookup failed for cart ${cartId}: ${error.message}`)
  return (data?.length ?? 0) > 0
}

/** Upper bound on pending carts scanned per first-attempt run, in pages. */
const FIRST_ATTEMPT_MAX_PAGES = 5

/**
 * One page of due pending carts (oldest first) minus carts that already have a
 * messages row. CartRenew/WooCommerce carts can only be sent via WhatsApp, so
 * the default brand skips phone-less carts in the query itself; Pingza keeps
 * them because they may still have an email path.
 */
async function loadFirstAttemptPage(
  since: string,
  offset: number,
  pageSize: number
): Promise<{ scanned: number; carts: CartRow[] }> {
  let query = supabaseAdmin
    .from('abandoned_carts')
    .select(FIRST_ATTEMPT_CART_COLUMNS + CART_CONSENT_COLUMNS)
    .eq('status', 'pending')
    .gte('created_at', since)
    .or(dueRecoveryScheduleFilter())
  if (brand.isDefault) query = query.not('customer_phone', 'is', null).neq('customer_phone', '')
  const { data: carts, error } = await query
    .order('updated_at', { ascending: true })
    .order('id', { ascending: true })
    .range(offset, offset + pageSize - 1)

  if (error) throw new Error(`pending cart query failed: ${error.message}`)

  const pending = (carts ?? []) as unknown as CartRow[]
  if (pending.length === 0) return { scanned: 0, carts: [] }

  const attempted = new Set<string>()
  for (const batch of chunk(pending.map((cart) => cart.id), IN_FILTER_CHUNK)) {
    const { data: rows, error: rowsError } = await supabaseAdmin
      .from('messages')
      .select('cart_id')
      .in('cart_id', batch)
    if (rowsError) throw new Error(`message lookup failed: ${rowsError.message}`)
    for (const row of rows ?? []) attempted.add(row.cart_id as string)
  }

  return { scanned: pending.length, carts: pending.filter((row) => !attempted.has(row.id)) }
}

/**
 * First send for recent pending carts that have never been attempted (no
 * messages row). Carts with an existing row are owned by the retry pass.
 *
 * `limit` caps carts that get a send attempt (or a terminal skip). Carts left
 * pending as `skip_missing_phone` do not use a slot, and scanning continues
 * past them (up to FIRST_ATTEMPT_MAX_PAGES pages) so a backlog of phone-less
 * carts cannot starve newer sendable ones.
 */
export async function processFirstAttempts({ limit = 25 } = {}): Promise<RecoveryRunResult[]> {
  const since = new Date(Date.now() - RECOVERY_SEND_MAX_AGE_MS).toISOString()
  const pageSize = limit * 4
  const results: RecoveryRunResult[] = []
  const seen = new Set<string>()
  let used = 0

  for (let page = 0; page < FIRST_ATTEMPT_MAX_PAGES && used < limit; page++) {
    // Offsets can shift as earlier carts leave 'pending'; a cart skipped that
    // way is picked up by the next run, and `seen` guards against repeats.
    const { scanned, carts } = await loadFirstAttemptPage(since, page * pageSize, pageSize)

    for (const cart of carts) {
      if (used >= limit) break
      if (seen.has(cart.id)) continue
      seen.add(cart.id)
      try {
        const phoneText = cart.customer_phone?.trim() ?? ''
        const whatsappConsent = cart.sms_marketing_consent === true
        const whatsappSendable =
          Boolean(phoneText) &&
          resolveWhatsAppRecipient(phoneText).ok &&
          (brand.isDefault || whatsappConsent)
        const platform =
          !brand.isDefault && !whatsappSendable ? await loadCartPlatform(cart.id) : null
        const channel = cronFirstChannel({
          isDefaultBrand: brand.isDefault,
          platform,
          phone: cart.customer_phone,
          whatsappConsent,
          emailConsent: cart.email_marketing_consent === true,
        })
        if (channel === 'skip_missing_phone') {
          // Stays pending (a phone may arrive later) and does not use a slot.
          results.push({ id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'missing_phone' })
          continue
        }
        used++
        if (channel === 'email') {
          results.push(await attemptEmailFirst(cart))
          continue
        }
        if (channel === 'skip_no_consent') {
          await markCartEmailSkipped(cart.id, NO_MARKETING_CONSENT)
          results.push({ id: cart.id, cartId: cart.id, outcome: 'skipped', reason: NO_MARKETING_CONSENT })
          continue
        }

        if (!(await claimCartForFirstAttempt(cart.id))) {
          results.push({ id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'already_claimed' })
          continue
        }

        // The Shopify webhook may have dispatched between our query and claim.
        if (await cartHasMessageRow(cart.id)) {
          results.push({ id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'already_attempted' })
          continue
        }

        const recipient = resolveWhatsAppRecipient(phoneText)
        if (!recipient.ok) {
          console.warn('WhatsApp recovery not sent — phone not sendable', {
            cartId: cart.id,
            reason: recipient.error,
            phone: maskPhone(cart.customer_phone),
          })
          await recordCartSendFailure(cart.id, recipient.error, { final: true })
          results.push({ id: cart.id, cartId: cart.id, outcome: 'failed', reason: recipient.error })
          continue
        }

        const phone = `+${recipient.to}`
        const { data: messageRow, error: insertError } = await supabaseAdmin
          .from('messages')
          .insert({
            cart_id: cart.id,
            store_id: cart.store_id,
            phone,
            template_name: RECOVERY_TEMPLATE_NAME,
            status: 'queued',
            attempt_count: 0,
            next_retry_at: null,
          })
          .select('id')
          .single()

        if (insertError || !messageRow?.id) {
          console.error(`Failed to insert message row for cart ${cart.id}:`, insertError?.message)
          results.push({ id: cart.id, cartId: cart.id, outcome: 'skipped', reason: 'message_insert_failed' })
          continue
        }

        const send = await sendRecoveryTemplate({
          phone,
          customerName: cart.customer_name,
          checkoutUrl: cart.checkout_url || getTrackedRecoveryUrl(cart.id),
        })

        const decision = await recordAttemptOutcome({
          messageId: messageRow.id,
          cartId: cart.id,
          attemptsMade: 1,
          accepted: send.success,
          whatsappMessageId: send.messageId,
          error: send.error,
        })

        results.push({
          id: messageRow.id,
          cartId: cart.id,
          outcome: outcomeFromDecision(decision),
          reason: send.success ? null : redactSecrets(send.error || ''),
        })
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err))
        console.error(`First-attempt recovery failed for cart ${cart.id}:`, message)
        results.push({
          id: cart.id,
          cartId: cart.id,
          outcome: 'skipped',
          reason: message,
        })
      }
    }

    if (scanned < pageSize) break
  }

  return results
}

type PendingMessageRow = {
  id: string
  cart_id: string
  phone: string | null
  attempt_count: number | null
}

type RetryCartRow = {
  id: string
  status: string
  customer_name: string | null
  checkout_url: string | null
  platform?: string | null
  sms_marketing_consent?: boolean | null
}

const NO_WHATSAPP_CONSENT = 'no_whatsapp_consent'
const RETRY_CART_CONSENT_COLUMNS = brand.isDefault ? '' : ', platform, sms_marketing_consent'

async function failMessage(messageId: string, reason: string, fromStatus: 'pending' | 'queued') {
  const safeReason = storedCustomerError(reason)
  const { error } = await supabaseAdmin
    .from('messages')
    .update({ status: 'failed', error_message: safeReason, next_retry_at: null })
    .eq('id', messageId)
    .eq('status', fromStatus)
  if (error) console.error(`Failed to mark message ${messageId} failed:`, error.message)
}

/**
 * Fail messages stuck in 'queued' past MESSAGE_CLAIM_STALE_MS. They are NOT
 * handed back to 'pending': the run may have died after Meta accepted the
 * send, and a retry would be a duplicate billable message. Their carts are
 * finalized like any other failed send. Returns the number of rows failed.
 */
export async function sweepStaleQueuedMessages(now = Date.now()): Promise<number> {
  const staleBefore = new Date(now - MESSAGE_CLAIM_STALE_MS).toISOString()
  const { data, error } = await supabaseAdmin
    .from('messages')
    .update({ status: 'failed', error_message: STALE_CLAIM_ERROR, next_retry_at: null })
    .eq('status', 'queued')
    .or(staleQueuedMessageFilter(staleBefore))
    .select('id, cart_id')

  if (error) {
    // Never block the run on the sweep (e.g. migration not applied yet).
    console.error(
      isMissingColumnError(error)
        ? 'Stale queued sweep skipped — apply db/migrations/2026-12-10-messages-processing-started-at.sql'
        : 'Stale queued sweep failed:',
      redactSecrets(error.message ?? '')
    )
    return 0
  }

  const cartIds = (data ?? []).map((row) => row.cart_id as string)
  if (cartIds.length) {
    console.warn(`Failed ${cartIds.length} message(s) stuck in queued (${STALE_CLAIM_ERROR})`)
    await recordCartSendFailure(cartIds, STALE_CLAIM_ERROR, { final: true })
  }
  return cartIds.length
}

/** pending -> queued for one message; stamps processing_started_at when the column exists. */
async function claimPendingMessage(messageId: string): Promise<boolean> {
  const claim = (update: { status: 'queued'; processing_started_at?: string }) =>
    supabaseAdmin
      .from('messages')
      .update(update)
      .eq('id', messageId)
      .eq('status', 'pending')
      .select('id')

  let { data, error } = await claim({ status: 'queued', processing_started_at: nowIso() })
  if (error && isMissingColumnError(error)) {
    ;({ data, error } = await claim({ status: 'queued' }))
  }
  if (error) throw new Error(error.message)
  return (data?.length ?? 0) > 0
}

/**
 * Retry pending messages whose next_retry_at has passed (capped at
 * MAX_SEND_ATTEMPTS). Pending messages older than the send window are
 * marked failed without sending.
 */
export async function processDueRetries({ limit = 25 } = {}): Promise<{
  expired: number
  /** Messages failed by the stale-claim sweep this run. */
  staleClaims: number
  results: RecoveryRunResult[]
}> {
  const staleClaims = await sweepStaleQueuedMessages()

  const cutoff = new Date(Date.now() - RECOVERY_SEND_MAX_AGE_MS).toISOString()
  const { data: expiredRows, error: expireError } = await supabaseAdmin
    .from('messages')
    .update({ status: 'failed', error_message: 'expired_before_retry', next_retry_at: null })
    .eq('status', 'pending')
    .lt('created_at', cutoff)
    .select('id, cart_id')

  if (expireError) throw new Error(`expiring stale messages failed: ${expireError.message}`)

  const expiredCartIds = (expiredRows ?? []).map((row) => row.cart_id as string)
  if (expiredCartIds.length) {
    await recordCartSendFailure(expiredCartIds, 'expired_before_retry', { final: true })
  }

  const { data: dueRows, error: dueError } = await supabaseAdmin
    .from('messages')
    .select('id, cart_id, phone, attempt_count')
    .eq('status', 'pending')
    .or(`next_retry_at.is.null,next_retry_at.lte.${nowIso()}`)
    .order('next_retry_at', { ascending: true, nullsFirst: true })
    .limit(limit)

  if (dueError) throw new Error(`due retry query failed: ${dueError.message}`)

  const results: RecoveryRunResult[] = []

  for (const message of (dueRows ?? []) as PendingMessageRow[]) {
    // Never start another send past the run budget; the row stays pending.
    if (recoveryRunDeadlineReached()) break
    let claimedForSend = false
    try {
      const attemptsSoFar = message.attempt_count ?? 0

      if (attemptsSoFar >= MAX_SEND_ATTEMPTS) {
        await failMessage(message.id, 'max_attempts_reached', 'pending')
        await recordCartSendFailure(message.cart_id, 'max_attempts_reached', { final: true })
        results.push({ id: message.id, cartId: message.cart_id, outcome: 'failed', reason: 'max_attempts_reached' })
        continue
      }

      if (!(await claimPendingMessage(message.id))) {
        results.push({ id: message.id, cartId: message.cart_id, outcome: 'skipped', reason: 'already_claimed' })
        continue
      }
      claimedForSend = true

      const { data: cart, error: cartError } = await supabaseAdmin
        .from('abandoned_carts')
        .select('id, status, customer_name, checkout_url' + RETRY_CART_CONSENT_COLUMNS)
        .eq('id', message.cart_id)
        .maybeSingle<RetryCartRow>()
      if (cartError) throw new Error(cartError.message)

      if (!cart || cart.status !== 'pending') {
        const reason = `cart_${cart?.status ?? 'missing'}`
        await failMessage(message.id, reason, 'queued')
        results.push({ id: message.id, cartId: message.cart_id, outcome: 'skipped', reason })
        continue
      }

      if (
        message.phone &&
        !brand.isDefault &&
        (cart.platform ?? '').toLowerCase() !== 'woocommerce' &&
        cart.sms_marketing_consent !== true
      ) {
        await failMessage(message.id, NO_WHATSAPP_CONSENT, 'queued')
        claimedForSend = false
        await markCartEmailSkipped(cart.id, NO_WHATSAPP_CONSENT)
        results.push({ id: message.id, cartId: cart.id, outcome: 'skipped', reason: NO_WHATSAPP_CONSENT })
        continue
      }

      if (!message.phone) {
        if (brand.isDefault) {
          await failMessage(message.id, 'missing_phone', 'queued')
          claimedForSend = false
          results.push({ id: message.id, cartId: message.cart_id, outcome: 'skipped', reason: 'missing_phone' })
          continue
        }
        const emailResult = await attemptEmailRetry(message, attemptsSoFar)
        claimedForSend = false
        results.push(emailResult)
        continue
      }

      const send = await sendRecoveryTemplate({
        phone: message.phone,
        customerName: cart.customer_name,
        checkoutUrl: cart.checkout_url || getTrackedRecoveryUrl(cart.id),
      })
      claimedForSend = false

      const decision = await recordAttemptOutcome({
        messageId: message.id,
        cartId: cart.id,
        attemptsMade: attemptsSoFar + 1,
        accepted: send.success,
        whatsappMessageId: send.messageId,
        error: send.error,
      })

      results.push({
        id: message.id,
        cartId: cart.id,
        outcome: outcomeFromDecision(decision),
        reason: send.success ? null : redactSecrets(send.error || ''),
      })
    } catch (err) {
      const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err))
      console.error(`Retry failed for message ${message.id}:`, safeMessage)
      if (claimedForSend) {
        // Nothing was sent yet — hand the row back to the next run.
        await supabaseAdmin
          .from('messages')
          .update({ status: 'pending' })
          .eq('id', message.id)
          .eq('status', 'queued')
      }
      results.push({
        id: message.id,
        cartId: message.cart_id,
        outcome: 'skipped',
        reason: safeMessage,
      })
    }
  }

  return { expired: expiredCartIds.length, staleClaims, results }
}
