import { numericError } from "../../../shared/validate.ts"

const GIB = 1024 ** 3

export type QuotaUnit = "GB" | "TB"

const quotaScale = (unit: QuotaUnit) => GIB * (unit === "TB" ? 1024 : 1)
const bandwidthScale = (unit: string) => (unit === "Gbps" ? 1000 : 1)

/**
 * The byte allowance a quota field means. NaN for text that is not a number and
 * for a positive amount below one byte, which would otherwise save as 0 (unlimited).
 */
export function quotaBytes(text: string, unit: QuotaUnit): number {
  if (text.trim() === "") return NaN
  const amount = Number(text)
  const bytes = Math.round(amount * quotaScale(unit))
  return amount > 0 && bytes === 0 ? NaN : bytes
}

/**
 * A stored byte allowance in a unit: the shortest decimal that saves back to the
 * same bytes. Both units are powers of two, so forty decimals are always exact.
 */
export function quotaText(bytes: number, unit: QuotaUnit): string {
  const amount = bytes / quotaScale(unit)
  if (!Number.isSafeInteger(bytes) || bytes < 0) return String(amount)
  for (let digits = 0; digits < 40; digits++) {
    const text = amount.toFixed(digits)
    if (quotaBytes(text, unit) === bytes) return text
  }
  return amount.toFixed(40)
}

/** The quota text after a unit switch: the same bytes, or the text untouched when it has no exact byte count. */
export function switchQuotaUnit(text: string, from: QuotaUnit, to: QuotaUnit): string {
  const bytes = quotaBytes(text, from)
  return from === to || !Number.isSafeInteger(bytes) || bytes < 0 ? text : quotaText(bytes, to)
}

export const bandwidthError = (text: string, unit: string) =>
  numericError(text, { max: 1000000 / bandwidthScale(unit), step: "any", required: true })

/** The bandwidth a field means in Mbps, or NaN while the field shows an error. */
export function bandwidthMbps(text: string, unit: string): number {
  return bandwidthError(text, unit) ? NaN : Number(text) * bandwidthScale(unit)
}

/**
 * The bandwidth field after a unit switch. Valid text is converted so the
 * bandwidth stays `value`; refused text is kept and read again in the new unit.
 */
export function switchBandwidthUnit(text: string, value: number, from: string, to: string): { text: string; value: number } {
  if (bandwidthError(text, from)) return { text, value: bandwidthMbps(text, to) }
  const next = String(value / bandwidthScale(to))
  return { text: next, value: bandwidthError(next, to) ? NaN : value }
}
