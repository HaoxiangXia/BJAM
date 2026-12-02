export interface NumberCommitSpec {
  min?: number
  max?: number
  precision?: number
}

export function formatNumberInput(value: number, precision?: number): string {
  if (!Number.isFinite(value)) return '0'
  if (precision !== undefined && precision >= 0) {
    const fixed = value.toFixed(precision)
    return fixed === '-0' || fixed === '-0.' + '0'.repeat(precision)
      ? (0).toFixed(precision)
      : fixed
  }
  return Object.is(value, -0) ? '0' : String(value)
}

export function normalizeCommittedNumber(
  rawText: string,
  spec: NumberCommitSpec = {},
): number | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return null

  let val = parsed
  if (spec.min !== undefined && val < spec.min) val = spec.min
  if (spec.max !== undefined && val > spec.max) val = spec.max

  if (spec.precision !== undefined && spec.precision >= 0) {
    const factor = Math.pow(10, spec.precision)
    val = Math.round(val * factor) / factor
  }
  return Object.is(val, -0) ? 0 : val
}

