/**
 * Retry policy for WhatsApp recovery sends (pure — no DB access).
 */

/** Total Graph API attempts per recovery message, including the first. */
export const MAX_SEND_ATTEMPTS = 3

/** Reminders older than this are not (re)sent — a late cart reminder is spam. */
export const RECOVERY_SEND_MAX_AGE_MS = 72 * 60 * 60 * 1000

/** A cart must remain inactive for this long before its first reminder. */
export const RECOVERY_INACTIVITY_MS = 60 * 60 * 1000

const BASE_RETRY_DELAY_MS = 5 * 60 * 1000

/**
 * The Graph request timed out after it was sent: Meta may or may not have
 * accepted (and billed) the message. Never auto-retried, so a slow Graph
 * response can't turn into a duplicate billable send. Rows carrying this
 * error are the ones to reconcile by hand if needed.
 */
export const WHATSAPP_SEND_OUTCOME_UNKNOWN = 'whatsapp_send_outcome_unknown'

/**
 * Errors that are not retried: bad/unknown phone, recipient opted out, or a
 * send whose outcome is unknown (retrying could deliver a duplicate).
 */
const PERMANENT_SEND_ERRORS = new Set([
  'phone_missing',
  'phone_invalid',
  'phone_country_unknown',
  'whatsapp_opted_out',
  WHATSAPP_SEND_OUTCOME_UNKNOWN,
])

export function isPermanentSendError(error: string | null | undefined): boolean {
  return !!error && PERMANENT_SEND_ERRORS.has(error)
}

/** Delay before the next attempt after `attemptsMade` attempts: 5 min, then 15 min. */
export function retryDelayMs(attemptsMade: number): number {
  return BASE_RETRY_DELAY_MS * 3 ** Math.max(0, attemptsMade - 1)
}

export function isTooOldToSend(createdAt: string | null | undefined, now = Date.now()): boolean {
  const created = createdAt ? Date.parse(createdAt) : NaN
  return Number.isFinite(created) && now - created > RECOVERY_SEND_MAX_AGE_MS
}

export function nextRecoveryAt(now = Date.now()): string {
  return new Date(now + RECOVERY_INACTIVITY_MS).toISOString()
}

/** Row form of the first-attempt schedule rule. Null means not yet scheduled. */
export function isRecoveryScheduleDue(
  scheduledMessageAt: string | null | undefined,
  now = Date.now()
): boolean {
  if (scheduledMessageAt == null) return true
  const at = Date.parse(scheduledMessageAt)
  return Number.isFinite(at) && at <= now
}

/**
 * PostgREST filter for first attempts. Null schedules are legacy rows that
 * predate scheduling and should remain eligible.
 */
export function dueRecoveryScheduleFilter(now = Date.now()): string {
  return `scheduled_message_at.is.null,scheduled_message_at.lte.${new Date(now).toISOString()}`
}

export type SendOutcomeDecision =
  | { kind: 'sent' }
  | { kind: 'retry'; nextRetryAt: string }
  | { kind: 'failed'; reason: string }

/** Decide what to record after an attempt (attemptsMade includes this one). */
export function decideAfterAttempt(
  accepted: boolean,
  error: string | null | undefined,
  attemptsMade: number,
  now = Date.now()
): SendOutcomeDecision {
  if (accepted) return { kind: 'sent' }
  const reason = error || 'send_failed'
  if (isPermanentSendError(reason) || attemptsMade >= MAX_SEND_ATTEMPTS) {
    return { kind: 'failed', reason }
  }
  return { kind: 'retry', nextRetryAt: new Date(now + retryDelayMs(attemptsMade)).toISOString() }
}
