/**
 * Direct Meta WhatsApp Cloud API client — replaces lib/services/twilio-whatsapp.ts.
 *
 * No BSP (Twilio/Gupshup/Interakt) in the loop. Sends straight to
 * graph.facebook.com using the production number's Phone Number ID
 * and a permanent System User access token.
 *
 * Required env vars (Vercel → Environment Variables):
 *   WHATSAPP_ACCESS_TOKEN      permanent System User token (Business Settings → System Users)
 *   WHATSAPP_PHONE_NUMBER_ID   from Meta app → Use case → WhatsApp → Production setup
 *   WHATSAPP_API_VERSION       optional, defaults to "v22.0"
 *   WHATSAPP_TEMPLATE_LANG     optional template language code, defaults to "en"
 */

import { e164ToWhatsAppRecipient, maskPhone, toE164 } from '@/lib/phone'
import { redactSecrets } from '@/lib/services/redact-secrets'
import { checkWhatsAppOptOut } from '@/lib/services/whatsapp-opt-out'
import { WHATSAPP_OPT_OUT_CHECK_FAILED, WHATSAPP_OPTED_OUT_ERROR } from '@/lib/whatsapp/opt-out'
import { WHATSAPP_SEND_OUTCOME_UNKNOWN } from '@/lib/recovery-retry-policy'

/**
 * Abort a Graph send after this long. Generous on purpose: Graph is usually
 * fast, and every timeout is an unknown outcome (see
 * WHATSAPP_SEND_OUTCOME_UNKNOWN), so a short budget would drop real sends.
 */
export const WHATSAPP_REQUEST_TIMEOUT_MS = 20_000

function cleanEnv(value?: string | null): string {
    return (value ?? '').replace(/['"]/g, '').trim()
  }

  /** Header-safe token: drop quotes, spaces, and newlines. Null when still unusable. */
  function accessTokenForHeader(value?: string | null): string | null {
    const token = (value ?? '').replace(/['"]/g, '').replace(/\s/g, '')
    if (!token || !/^[\x21-\x7E]+$/.test(token)) return null
    return token
  }
  
  /**
   * Template language for recovery sends: WHATSAPP_TEMPLATE_LANG (e.g. "en_US",
   * "en_IN"), falling back to "en". Must match the language the template was
   * approved in on Meta, otherwise Graph rejects the send.
   */
  export function whatsAppTemplateLanguage(): string {
    return cleanEnv(process.env.WHATSAPP_TEMPLATE_LANG) || 'en'
  }

  const PLACEHOLDER_PATTERNS = [
    /^\[.*\]$/,
    /\[PASTE/i,
    /your_/i,
    /placeholder/i,
    /\.\.\./,
  ]
  
  export function isPlaceholderCredential(value?: string | null): boolean {
    const normalized = cleanEnv(value)
    if (!normalized) return true
    return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized))
  }
  
  export function hasWhatsAppCredentials(): boolean {
    const token = cleanEnv(process.env.WHATSAPP_ACCESS_TOKEN)
    const phoneNumberId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID)
    return !isPlaceholderCredential(token) && !isPlaceholderCredential(phoneNumberId)
  }
  
  /** Safe presence check for logs — never prints secret values. */
  export function getWhatsAppCredentialDiagnostics() {
    const token = cleanEnv(process.env.WHATSAPP_ACCESS_TOKEN)
    const phoneNumberId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID)
    const apiVersion = cleanEnv(process.env.WHATSAPP_API_VERSION) || 'v22.0'
  
    return {
      WHATSAPP_ACCESS_TOKEN: token
        ? { present: true, length: token.length }
        : { present: false },
      WHATSAPP_PHONE_NUMBER_ID: phoneNumberId
        ? { present: true, value: phoneNumberId }
        : { present: false },
      apiVersion,
      endpoint: phoneNumberId
        ? `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`
        : null,
    }
  }
  
  /** E.164 digits (no "+"), or null when the country can't be determined. Never assumes a default country. */
  export function normalizePhoneDigits(phone: string): string | null {
    const result = toE164(phone)
    return result.ok ? e164ToWhatsAppRecipient(result.e164) : null
  }

  function isPlaceholderPhoneDigits(digits: string): boolean {
    return /^1?555\d{0,7}$/.test(digits) || digits.includes('5551212')
  }

  /** Resolve a phone to a Graph API recipient, or the reason it can't be messaged. */
  export function resolveWhatsAppRecipient(
    phone: string
  ): { ok: true; to: string } | { ok: false; error: 'phone_missing' | 'phone_invalid' | 'phone_country_unknown' } {
    const result = toE164(phone)
    if (!result.ok) {
      const error =
        result.reason === 'country_unknown'
          ? 'phone_country_unknown'
          : result.reason === 'missing'
            ? 'phone_missing'
            : 'phone_invalid'
      return { ok: false, error }
    }
    const to = e164ToWhatsAppRecipient(result.e164)
    if (isPlaceholderPhoneDigits(to)) return { ok: false, error: 'phone_invalid' }
    return { ok: true, to }
  }

  /** True when the number is a real E.164 mobile Meta can message. */
  export function isValidWhatsAppPhone(phone: string): boolean {
    return resolveWhatsAppRecipient(phone).ok
  }

  /**
   * Meta's Graph API wants bare digits, no "+" and no "whatsapp:" prefix
   * (unlike Twilio's `whatsapp:+E164` format).
   */
  export function formatWhatsAppRecipient(phone: string): string | null {
    return normalizePhoneDigits(phone)
  }
  
  export function formatCartValue(cartValue: number, currency = 'USD'): string {
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currency.toUpperCase(),
      }).format(cartValue)
    } catch {
      return `${currency.toUpperCase()} ${cartValue.toFixed(2)}`
    }
  }
  
  /** Normalize customer name for templates — Guest/missing → friendly fallback. */
  export function resolveRecoveryCustomerName(name?: string | null): string {
    const trimmed = name?.trim()
    if (!trimmed) return 'there'
    if (/^(guest|unknown|n\/?a|null|undefined)$/i.test(trimmed)) return 'there'
    return trimmed
  }
  
  export function formatAbandonedCartItemSummary(items?: unknown[] | null): string {
    if (!Array.isArray(items) || items.length === 0) return 'saved cart items'
    const summary = items
      .slice(0, 3)
      .map((item) => {
        const row = item as { title?: string; name?: string; quantity?: number }
        return `${row.title || row.name || 'item'} x${row.quantity || 1}`
      })
      .join(', ')
    return summary || 'saved cart items'
  }
  
  export type WhatsAppSendResult = {
    success: boolean
    /**
     * True when the request timed out after it was sent: Meta may have
     * accepted the message. error is WHATSAPP_SEND_OUTCOME_UNKNOWN; do not
     * retry blindly.
     */
    outcomeUnknown?: boolean
    messageId?: string | null
    status?: string | null
    error?: string | null
    to?: string | null
    templateName?: string | null
  }
  
  export type SendWhatsAppOptions = {
    /** Approved template name in WhatsApp Manager (required for business-initiated messages). */
    templateName: string
    languageCode?: string
    /** Positional body variables — index 0 fills {{1}}, index 1 fills {{2}}, etc. */
    bodyVariables?: string[]
    /** Graph request timeout; defaults to WHATSAPP_REQUEST_TIMEOUT_MS. */
    requestTimeoutMs?: number
  }
  
  /**
   * Build the {{1}}, {{2}} template variables for the abandoned-cart template.
   * {{1}} = customer name, {{2}} = checkout/recovery link.
   */
  export function buildAbandonedCartTemplateVariables({
    customerName,
    checkoutUrl,
  }: {
    customerName?: string | null
    checkoutUrl: string
  }): string[] {
    return [resolveRecoveryCustomerName(customerName), checkoutUrl]
  }
  
  /**
   * Send any approved WhatsApp template. Opt-out check, E.164 validation and
   * masked logging live in sendWhatsAppMessage — this only names the template.
   * Abandoned-cart recovery keeps using sendRecoveryTemplate.
   */
  export function sendNamedWhatsAppTemplate(
    toPhone: string,
    templateName: string,
    options: Omit<SendWhatsAppOptions, 'templateName'> = {}
  ): Promise<WhatsAppSendResult> {
    return sendWhatsAppMessage(toPhone, { ...options, templateName })
  }

  /**
   * Send a WhatsApp template message via the Meta Cloud API directly.
   * Drop-in replacement for sendTwilioWhatsAppMessage — same call shape,
   * but always uses an approved template (Meta requires this for
   * business-initiated messages outside the 24h customer-service window).
   */
  export async function sendWhatsAppMessage(
    toPhone: string,
    options: SendWhatsAppOptions
  ): Promise<WhatsAppSendResult> {
    const diagnostics = getWhatsAppCredentialDiagnostics()
    console.log('🔐 WhatsApp credential diagnostics (production-safe):', diagnostics)
  
    if (!hasWhatsAppCredentials()) {
      console.error(
        '❌ WhatsApp credentials missing or placeholder. Check Vercel env for WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID.'
      )
      return { success: false, error: 'WhatsApp credentials missing or placeholder' }
    }
  
    const recipient = resolveWhatsAppRecipient(toPhone)
    if (!recipient.ok) {
      console.warn('⚠️ WhatsApp send skipped — destination phone not sendable:', {
        reason: recipient.error,
        phone: maskPhone(toPhone),
      })
      return { success: false, error: recipient.error, to: null }
    }

    const optOut = await checkWhatsAppOptOut(recipient.to)
    if (optOut === 'opted_out') {
      console.warn('⚠️ WhatsApp send skipped — recipient opted out:', { phone: maskPhone(toPhone) })
      return { success: false, error: WHATSAPP_OPTED_OUT_ERROR, to: null }
    }
    if (optOut === 'error') {
      return { success: false, error: WHATSAPP_OPT_OUT_CHECK_FAILED, to: null }
    }
  
    if (!options.templateName) {
      return { success: false, error: 'Missing templateName — Meta requires an approved template' }
    }
  
    const to = recipient.to
    const token = accessTokenForHeader(process.env.WHATSAPP_ACCESS_TOKEN)
    if (!token) {
      return { success: false, error: 'WHATSAPP_ACCESS_TOKEN invalid format' }
    }
    const phoneNumberId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID)
    const apiVersion = cleanEnv(process.env.WHATSAPP_API_VERSION) || 'v22.0'
    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`
    const requestTimeoutMs =
      typeof options.requestTimeoutMs === 'number' &&
      Number.isFinite(options.requestTimeoutMs) &&
      options.requestTimeoutMs > 0
        ? Math.floor(options.requestTimeoutMs)
        : WHATSAPP_REQUEST_TIMEOUT_MS
  
    const components = options.bodyVariables?.length
      ? [
          {
            type: 'body',
            parameters: options.bodyVariables.map((text) => ({ type: 'text', text })),
          },
        ]
      : undefined
  
    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: options.templateName,
        language: { code: cleanEnv(options.languageCode) || whatsAppTemplateLanguage() },
        ...(components ? { components } : {}),
      },
    }
  
    console.log('Meta WhatsApp API request', {
      to: maskPhone(to),
      templateName: options.templateName,
      componentCount: components?.length ?? 0,
    })
  
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
  
      const data = await response.json()
  
      if (!response.ok) {
        const metaError = data?.error
        const metaMessage = redactSecrets(
          typeof metaError?.message === 'string' ? metaError.message : ''
        )
        console.error('❌ Meta WhatsApp API error response:', {
          httpStatus: response.status,
          type: metaError?.type ?? null,
          code: metaError?.code ?? null,
          message: metaMessage,
        })
        return {
          success: false,
          error: metaMessage || `HTTP ${response.status}`,
          to,
          templateName: options.templateName,
        }
      }
  
      const messageId = data?.messages?.[0]?.id ?? null
      console.log('Meta WhatsApp API response', {
        messageId,
        contactCount: Array.isArray(data?.contacts) ? data.contacts.length : 0,
      })
  
      return {
        success: true,
        messageId,
        status: 'sent',
        to,
        templateName: options.templateName,
      }
    } catch (err: unknown) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        // The body may already be with Meta, so this is not a clean failure.
        console.error('❌ Meta WhatsApp API request timed out — outcome unknown, not retrying:', {
          to: maskPhone(to),
          templateName: options.templateName,
          timeoutMs: requestTimeoutMs,
        })
        return {
          success: false,
          outcomeUnknown: true,
          error: WHATSAPP_SEND_OUTCOME_UNKNOWN,
          to,
          templateName: options.templateName,
          status: 'unknown',
        }
      }
      const message = redactSecrets(err instanceof Error ? err.message : String(err))
      console.error('❌ Meta WhatsApp API request failed:', {
        name: err instanceof Error ? err.name : 'Error',
        message,
      })
      return {
        success: false,
        error: message,
        to,
        templateName: options.templateName,
        status: 'failed',
      }
    }
  }