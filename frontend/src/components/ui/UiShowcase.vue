<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import {
  UiButton,
  UiJoinedAxisInput,
  UiNumberInput,
  UiSection,
  UiSegmented,
  UiTelemetryStrip,
} from './index'
import type {
  UiAxisCommitPayload,
  UiAxisField,
  UiSegmentedOption,
  UiTelemetryItem,
  UiTelemetryStatus,
} from './types'

const colorTokens = [
  { name: 'canvas', variable: '--bg-canvas' },
  { name: 'shell', variable: '--bg-shell' },
  { name: 'card', variable: '--bg-card' },
  { name: 'input', variable: '--bg-input' },
  { name: 'hover', variable: '--bg-hover' },
  { name: 'hud', variable: '--bg-hud' },
  { name: 'accent', variable: '--accent-primary' },
  { name: 'ready', variable: '--status-ready' },
  { name: 'warning', variable: '--status-warning' },
  { name: 'danger', variable: '--status-danger' },
]

const borderTokens = [
  '--border-subtle',
  '--border-divider',
  '--border-control',
  '--border-focus',
]

const radiusTokens = [
  '--radius-none',
  '--radius-xs',
  '--radius-sm',
  '--radius-md',
]

const typeScale = [
  { label: 'Title 14', variable: '--font-size-title' },
  { label: 'Section 13', variable: '--font-size-section' },
  { label: 'Body 12', variable: '--font-size-body' },
  { label: 'Caption 11', variable: '--font-size-caption' },
]

const positionAxes = ref<UiAxisField[]>([
  { key: 'x', prefix: 'X', value: 0, step: 1, precision: 1 },
  { key: 'y', prefix: 'Y', value: 0, step: 1, precision: 1 },
  { key: 'z', prefix: 'Z', value: 0, step: 1, precision: 1 },
])

const rotationAxes = ref<UiAxisField[]>([
  { key: 'x', prefix: 'X', value: 0, min: -180, max: 180, step: 15, precision: 0 },
  { key: 'y', prefix: 'Y', value: 0, min: -180, max: 180, step: 15, precision: 0 },
  { key: 'z', prefix: 'Z', value: 0, min: -180, max: 180, step: 15, precision: 0 },
])

const shrinkageAxes = ref<UiAxisField[]>([
  { key: 'x', prefix: 'Sx', value: 1.18, min: 0.5, max: 2, step: 0.01, precision: 2 },
  { key: 'y', prefix: 'Sy', value: 1.18, min: 0.5, max: 2, step: 0.01, precision: 2 },
  { key: 'z', prefix: 'Sz', value: 1.22, min: 0.5, max: 2, step: 0.01, precision: 2 },
])

const disabledAxes = ref<UiAxisField[]>([
  { key: 'x', prefix: 'X', value: 0, step: 1, precision: 1 },
  { key: 'y', prefix: 'Y', value: 0, step: 1, precision: 1 },
  { key: 'z', prefix: 'Z', value: 0, step: 1, precision: 1 },
])

const layerHeight = ref(100)
const dpi = ref<number | string>(600)
const polarity = ref<string | number>('white_jet')
const toggleActive = ref(true)
const iconActive = ref(true)

const polarityOptions: UiSegmentedOption[] = [
  { label: '白=喷射', value: 'white_jet' },
  { label: '黑=喷射', value: 'black_jet' },
]

const dpiOptions: UiSegmentedOption[] = [
  { label: '300', value: 300 },
  { label: '600', value: 600 },
  { label: '1200', value: 1200 },
]

const topStatus: UiTelemetryStatus = { tone: 'ready', text: '就绪' }
const topItems: UiTelemetryItem[] = [
  { value: '1500 层' },
  { value: '100 μm' },
  { value: '600 DPI' },
]

const compactStatus: UiTelemetryStatus = { tone: 'busy', text: '切片中 64%' }
const compactItems: UiTelemetryItem[] = [
  { label: '图层缓存', value: '18/30' },
  { label: '状态', value: '运行中' },
]

function updateAxis(axes: UiAxisField[], payload: UiAxisCommitPayload) {
  const axis = axes.find((item) => item.key === payload.key)
  if (axis) axis.value = payload.value
}

onMounted(async () => {
  await nextTick()
  if (typeof document !== 'undefined') {
    document.querySelector<HTMLInputElement>('.showcase-focus input')?.focus()
  }
})
</script>

<template>
  <div class="showcase-page">
    <header class="showcase-header">
      <div class="showcase-heading">
        <span class="showcase-kicker">BJAM // OS</span>
        <h1>UI Foundation · Phase 1–3</h1>
      </div>
      <span class="showcase-meta tabular-nums">TOKENS / 6 ATOMS / LIVE SHOWCASE</span>
    </header>

    <main class="showcase-grid">
      <section class="showcase-panel">
        <h2>Tokens &amp; 字号</h2>
        <div class="swatch-grid">
          <div v-for="token in colorTokens" :key="token.variable" class="swatch">
            <span
              class="swatch-chip"
              :style="{ background: `var(${token.variable})` }"
            />
            <span class="swatch-name">{{ token.name }}</span>
          </div>
        </div>
        <div class="token-row">
          <span
            v-for="token in borderTokens"
            :key="token"
            class="border-token"
            :style="{ borderColor: `var(${token})` }"
          >
            {{ token.replace('--border-', '') }}
          </span>
        </div>
        <div class="token-row radius-row">
          <span
            v-for="token in radiusTokens"
            :key="token"
            class="radius-token"
            :style="{ borderRadius: `var(${token})` }"
          >
            {{ token.replace('--radius-', '') }}
          </span>
        </div>
        <div class="type-scale">
          <span
            v-for="item in typeScale"
            :key="item.variable"
            :style="{ fontSize: `var(${item.variable})` }"
          >
            {{ item.label }}
          </span>
        </div>
      </section>

      <section class="showcase-panel">
        <h2>UiSection</h2>
        <UiSection title="模型变换">
          <template #extra>3 轴</template>
          <div class="demo-line">位置 (mm)</div>
          <div class="demo-line">旋转 (°)</div>
        </UiSection>
        <UiSection title="打印缸尺寸" :default-open="false">
          <div class="demo-line">成型空间 (mm)</div>
        </UiSection>
      </section>

      <section class="showcase-panel">
        <h2>UiJoinedAxisInput</h2>
        <UiJoinedAxisInput
          label="位置 (mm)"
          :axes="positionAxes"
          @commit="(payload) => updateAxis(positionAxes, payload)"
        />
        <UiJoinedAxisInput
          label="旋转 (°)"
          :axes="rotationAxes"
          @commit="(payload) => updateAxis(rotationAxes, payload)"
        />
        <div class="showcase-focus">
          <UiJoinedAxisInput
            label="烧结收缩补偿 · 聚焦"
            :axes="shrinkageAxes"
            @commit="(payload) => updateAxis(shrinkageAxes, payload)"
          />
        </div>
        <UiJoinedAxisInput label="禁用态" :axes="disabledAxes" disabled />
      </section>

      <section class="showcase-panel">
        <h2>UiNumberInput</h2>
        <UiNumberInput
          label="层厚"
          :model-value="layerHeight"
          unit="μm"
          :min="20"
          :max="500"
          :step="10"
          :precision="0"
          @commit="layerHeight = $event"
        />
        <UiNumberInput label="切片总数" :model-value="1500" unit="层" readonly />
        <UiNumberInput label="统一缩放" :model-value="100" unit="%" />
        <UiNumberInput label="禁用输入" :model-value="100" unit="mm" disabled />
      </section>

      <section class="showcase-panel">
        <h2>UiSegmented</h2>
        <div class="demo-label">喷射极性 · 2 选</div>
        <UiSegmented v-model="polarity" :options="polarityOptions" />
        <div class="demo-label">分辨率 · 3 选</div>
        <UiSegmented v-model="dpi" :options="dpiOptions" />
        <div class="demo-label">禁用态</div>
        <UiSegmented v-model="dpi" :options="dpiOptions" disabled />
      </section>

      <section class="showcase-panel">
        <h2>UiButton</h2>
        <div class="button-row">
          <span class="demo-label">primary</span>
          <UiButton variant="primary">开始切片</UiButton>
          <UiButton variant="primary" disabled>禁用</UiButton>
        </div>
        <div class="button-row">
          <span class="demo-label">toggle</span>
          <UiButton variant="toggle">默认</UiButton>
          <UiButton variant="toggle" :active="toggleActive">激活</UiButton>
          <UiButton variant="toggle" disabled>禁用</UiButton>
        </div>
        <div class="button-row">
          <span class="demo-label">icon</span>
          <UiButton variant="icon" title="默认图标">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 8h10M8 3v10" />
            </svg>
          </UiButton>
          <UiButton variant="icon" :active="iconActive" title="激活图标">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 8h10M8 3v10" />
            </svg>
          </UiButton>
          <UiButton variant="icon" disabled title="禁用图标">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 8h10M8 3v10" />
            </svg>
          </UiButton>
        </div>
        <div class="button-row">
          <span class="demo-label">danger</span>
          <UiButton variant="danger">取消切片</UiButton>
          <UiButton variant="danger" disabled>禁用</UiButton>
        </div>
      </section>

      <section class="showcase-panel">
        <h2>UiTelemetryStrip</h2>
        <div class="telemetry-block">
          <span class="demo-label">顶栏常规态</span>
          <UiTelemetryStrip :status="topStatus" :items="topItems" />
        </div>
        <div class="telemetry-block">
          <span class="demo-label">底栏紧凑态</span>
          <UiTelemetryStrip :status="compactStatus" :items="compactItems" compact />
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.showcase-page {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-canvas);
  color: var(--text-primary);
}

.showcase-header {
  height: 48px;
  flex: 0 0 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-shell);
}

.showcase-heading {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.showcase-kicker {
  color: var(--accent-primary);
  font-family: var(--font-mono);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.showcase-heading h1 {
  margin: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--font-size-title);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.showcase-meta {
  flex-shrink: 0;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--font-size-micro);
}

.showcase-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  align-content: start;
  gap: 12px;
  padding: 12px;
  overflow: auto;
}

.showcase-panel {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-shell);
  box-shadow: var(--shadow-card);
}

.showcase-panel h2 {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--font-size-section);
  font-weight: 600;
}

.swatch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.swatch {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.swatch-chip {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-xs);
}

.swatch-name {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--font-size-micro);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.token-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.border-token,
.radius-token {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 52px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--border-control);
  color: var(--text-secondary);
  font-size: var(--font-size-micro);
}

.border-token {
  border-width: 2px;
  background: var(--bg-input);
}

.radius-token {
  background: var(--bg-card);
}

.type-scale {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: var(--text-secondary);
  line-height: 1.1;
}

.demo-line {
  color: var(--text-secondary);
  font-size: var(--font-size-body);
}

.demo-label {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: 1.2;
}

.showcase-focus {
  padding: 0;
}

.button-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.button-row .demo-label {
  width: 46px;
  flex-shrink: 0;
}

.button-row svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
}

.telemetry-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

@media (max-width: 1180px) {
  .showcase-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
</style>
