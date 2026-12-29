<script setup lang="ts">
import { computed } from 'vue'
import { useSlicerStore } from '../stores/slicerStore'
import { UiTelemetryStrip } from './ui'
import type { UiTelemetryItem } from './ui'

const store = useSlicerStore()

const shortcutHint = computed(() => {
  if (store.layOnFaceActive) return '点击高亮平面贴底 · Esc 退出选择底面'
  if (store.gizmoMode === 'translate') return '拖动选框/模型 水平平移 · 拖动箭头 单轴移动 · Esc 取消'
  if (store.gizmoMode === 'rotate') return '拖动刻度盘 5°吸附 · 盘外拖动 自由旋转 · Esc 取消'
  return 'F 选底面 · ↑/↓ 切层 · 滚轮缩放'
})

const leftItems = computed<UiTelemetryItem[]>(() => [{ value: shortcutHint.value }])

const sliceProgressPct = computed(() =>
  Math.min(100, Math.max(0, Math.round((store.sliceJob?.progress ?? 0) * 100))),
)

const centerItems = computed<UiTelemetryItem[]>(() => {
  if (store.uploadState.uploading) {
    return [{ value: `正在导入 ${store.uploadState.progressPct}%` }]
  }
  if (store.slicingInProgress) {
    return [
      { value: `切片中 ${sliceProgressPct.value}%` },
      {
        value: `${store.sliceJob?.completed_layers ?? 0} / ${store.sliceJob?.total_layers ?? 0} 层`,
      },
    ]
  }
  if (store.exportingSlice) {
    return [{ value: '正在导出切片包...' }]
  }
  if (store.exportError) {
    return [{ value: `导出失败：${store.exportError}` }]
  }
  if (!store.uploadedModel) {
    return [
      { value: '未生成切片' },
      { value: '拖入 .STL / .STEP 模型开始排版' },
    ]
  }
  if (store.boundsBlocked) {
    return [{ value: '模型超出打印缸范围' }, { value: '请调整排版参数' }]
  }
  if (store.shellThicknessBlocked) {
    return [{ value: '壳体厚度非层厚整数倍' }, { value: '请调整顶层厚/底层厚' }]
  }
  if (store.sliceError) {
    return [{ value: `切片失败：${store.sliceError}` }]
  }
  const exportedName = store.lastExportPath?.split(/[/\\]/).pop()
  const exportMessage = exportedName ? `已导出 ${exportedName}` : null
  if (store.clipPreviewEnabled && store.hasCompletedSlice) {
    const job = store.sliceJob
    const zText = store.currentLayerZMm === null ? '—' : `${store.currentLayerZMm.toFixed(2)} mm`
    return [
      {
        value: `当前层 ${store.currentLayerIndex + 1} / ${job?.total_layers ?? 0} (Z: ${zText})`,
      },
      ...(exportMessage ? [{ value: exportMessage }] : []),
      { value: '1-bit 位图切片' },
      { value: `${job?.image_width_px ?? 0} × ${job?.image_height_px ?? 0} px` },
    ]
  }
  if (store.hasCompletedSlice && !store.sliceDirty) {
    return [
      { value: `已生成 ${store.sliceJob?.total_layers ?? 0} 层切片` },
      { value: exportMessage ?? '按 P 开启剖切预览' },
    ]
  }
  return [
    { value: '待切片' },
    { value: `预估 ${store.sliceEstimates.estimatedLayers} 层` },
    { value: `${store.sliceParams.layer_height_um} μm` },
    { value: `${store.sliceParams.dpi} DPI` },
  ]
})

const systemStatus = computed(() => {
  if (store.uploadState.uploading) return '导入中'
  if (store.slicingInProgress) return '切片中'
  if (store.exportingSlice) return '导出中'
  if (store.exportError) return '导出失败'
  if (!store.uploadedModel) return '待导入'
  if (store.boundsBlocked) return '越界'
  if (store.shellThicknessBlocked) return '参数错误'
  if (store.sliceError) return '切片失败'
  if (store.layerLoadError) return '图层加载失败'
  if (store.hasCompletedSlice && !store.sliceDirty) return '就绪'
  return '待切片'
})

const rightItems = computed<UiTelemetryItem[]>(() => [
  { label: '图层缓存', value: `${store.cacheCount}/${store.cacheCapacity}` },
  { value: systemStatus.value },
])
</script>

<template>
  <footer class="status-bar" aria-label="应用状态栏">
    <div class="status-left">
      <UiTelemetryStrip :items="leftItems" compact />
    </div>
    <div class="status-center" :title="centerItems.map((item) => item.value).join(' | ')">
      <UiTelemetryStrip :items="centerItems" compact />
    </div>
    <div class="status-right">
      <UiTelemetryStrip :items="rightItems" compact />
    </div>
  </footer>
</template>

<style scoped>
.status-bar {
  height: var(--statusbar-height);
  flex: 0 0 var(--statusbar-height);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.8fr) minmax(0, 1fr);
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  overflow: hidden;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-secondary);
  line-height: 1;
  pointer-events: none;
}

.status-left,
.status-center,
.status-right {
  min-width: 0;
  display: flex;
  align-items: center;
  overflow: hidden;
}

.status-left {
  justify-content: flex-start;
}

.status-center {
  justify-content: center;
  pointer-events: auto;
}

.status-center :deep(.tabular-nums) {
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-right {
  justify-content: flex-end;
}

.status-left :deep(.ui-telemetry),
.status-center :deep(.ui-telemetry),
.status-right :deep(.ui-telemetry) {
  max-width: 100%;
  overflow: hidden;
}

.status-left :deep(.ui-telemetry-item),
.status-center :deep(.ui-telemetry-item),
.status-right :deep(.ui-telemetry-item) {
  min-width: 0;
  overflow: hidden;
}
</style>
