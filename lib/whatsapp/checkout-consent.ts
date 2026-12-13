/**
 * WhatsApp opt-in from a Shopify checkout webhook.
 *
 * checkouts/create and checkouts/update carry `buyer_accepts_sms_marketing`
 * (the "Text me with news and offers" checkbox) and `sms_marketing_phone`
 * (the number entered for it) at the top level. Shopify has no WhatsApp
 * checkout checkbox, so Pingza treats this SMS marketing opt-in as the
 * shopper's consent to a WhatsApp reminder. Only a real boolean counts; a
 * missing field returns undefined so a later update does not wipe a stored
 * value.
 */

import { callingCodeForCountry, countryKeepsLeadingZero } from "@/lib/phone-country"
import { toE164 } from "@/lib/phone"

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asPhoneString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return null
}

type PhoneCandidate = [value: unknown, countryCode: unknown]

function firstPhone(candidates: PhoneCandidate[]): string | null {
  for (const [value, countryCode] of candidates) {
    const phone = asPhoneString(value)
    if (phone) return normalizeCheckoutPhone(phone, countryCode)
  }
  return null
}

/**
 * E.164 when the number already carries its country, or when `countryCode`
 * (ISO alpha-2 of the address it came from) supplies one. Otherwise the raw
 * value is returned unchanged and the send path rejects it as before.
 */
export function normalizeCheckoutPhone(phone: string, countryCode: unknown): string {
  const direct = toE164(phone)
  if (direct.ok) return direct.e164
  if (direct.reason !== "country_unknown") return phone

  const callingCode = callingCodeForCountry(countryCode)
  if (!callingCode) return phone

  const digits = phone.replace(/\D/g, "")
  const result =
    countryKeepsLeadingZero(countryCode) && digits.startsWith("0")
      ? toE164(`+${callingCode}${digits}`)
      : toE164(phone, { callingCode })
  return result.ok ? result.e164 : phone
}

export function readCheckoutSmsMarketingConsent(
  payload: Record<string, unknown>
): boolean | undefined {
  const value = payload.buyer_accepts_sms_marketing
  return typeof value === "boolean" ? value : undefined
}

/**
 * CartRenew: shipping phone, customer phone, checkout phone, billing phone,
 * default address phone.
 * Pingza: the SMS opt-in phone and contact phones first. The shipping phone is
 * for delivery, so it is the last fallback.
 *
 * National-format numbers are converted to E.164 with the calling code of the
 * address they came from; phones without an address (SMS opt-in, contact,
 * customer) use the shipping, then billing, then default address country.
 */
export function extractCheckoutPhone(
  payload: Record<string, unknown>,
  customer: Record<string, unknown>,
  { isDefaultBrand }: { isDefaultBrand: boolean }
): string | null {
  const billing = asRecord(payload.billing_address)
  const shipping = asRecord(payload.shipping_address)
  const defaultAddress = asRecord(customer.default_address)

  // Phones not attached to an address borrow the shopper's address country.
  const fallbackCountry =
    shipping?.country_code ?? billing?.country_code ?? defaultAddress?.country_code

  if (isDefaultBrand) {
    return firstPhone([
      [shipping?.phone, shipping?.country_code],
      [customer.phone, fallbackCountry],
      [payload.phone, fallbackCountry],
      [billing?.phone, billing?.country_code],
      [defaultAddress?.phone, defaultAddress?.country_code],
    ])
  }

  return firstPhone([
    [payload.sms_marketing_phone, fallbackCountry],
    [payload.phone, fallbackCountry],
    [customer.phone, fallbackCountry],
    [billing?.phone, billing?.country_code],
    [defaultAddress?.phone, defaultAddress?.country_code],
    [shipping?.phone, shipping?.country_code],
  ])
}
