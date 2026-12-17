export interface UiAxisField {
  key: string
  prefix: string
  value: number
  min?: number
  max?: number
  step?: number
  precision?: number
  suffix?: string
}

export interface UiAxisCommitPayload {
  key: string
  value: number
}

export interface UiSegmentedOption {
  label: string
  value: string | number
  disabled?: boolean
}

export type UiButtonVariant = 'primary' | 'toggle' | 'icon' | 'danger'

export interface UiTelemetryStatus {
  tone: 'ready' | 'busy' | 'warning' | 'error'
  text: string
}

export interface UiTelemetryItem {
  label?: string
  value: string
}
