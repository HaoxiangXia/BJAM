<script setup lang="ts">
import { onMounted } from 'vue'
import ParamSidebar from './components/ParamSidebar.vue'
import SliceViewer2D from './components/SliceViewer2D.vue'
import TopHeader from './components/TopHeader.vue'
import Viewport3D from './components/Viewport3D.vue'
import { useSlicerState } from './composables/useSlicerState'

const state = useSlicerState()

onMounted(() => {
  void state.checkHealth()
})
</script>

<template>
  <div class="app-shell">
    <TopHeader
      :health="state.health.value"
      :health-loading="state.healthLoading.value"
      :health-error="state.healthError.value"
      :uploaded-model="state.uploadedModel.value"
      :uploading="state.uploadState.uploading"
      :view-mode="state.viewMode.value"
      :has-completed-slice="state.hasCompletedSlice.value"
      @upload-file="state.handleModelUpload"
      @update:view-mode="(m) => (state.viewMode.value = m)"
      @refresh-health="state.checkHealth"
    />

    <main class="workspace-main">
      <div class="stage-area" :class="`mode-${state.viewMode.value}`">
        <!-- In split mode, 2D Slice Inspector takes primary left pane per PRD §3.5 -->
        <section
          v-show="state.viewMode.value === '2d' || state.viewMode.value === 'split'"
          class="pane pane-2d"
        >
          <SliceViewer2D
            :slice-job="state.sliceJob.value"
            :build-volume="state.buildVolume"
            :current-layer-index="state.currentLayerIndex.value"
            :current-layer-meta="state.currentLayerMeta.value"
            :current-layer-z-mm="state.currentLayerZMm.value"
            @update:current-layer-index="state.setLayerIndex"
          />
        </section>

        <section
          v-show="state.viewMode.value === '3d' || state.viewMode.value === 'split'"
          class="pane pane-3d"
        >
          <Viewport3D
            :build-volume="state.buildVolume"
            :uploaded-model="state.uploadedModel.value"
            :transform="state.transform"
            :world-bounds="state.worldBounds.value"
            :auto-drop="state.autoDrop.value"
            :is-out-of-bounds="Boolean(state.boundsValidation.value && !state.boundsValidation.value.isValid)"
            :gizmo-mode="state.gizmoMode.value"
            :slice-plane-z-mm="state.currentLayerZMm.value"
            :show-slice-plane="state.hasCompletedSlice.value"
            :upload-state="state.uploadState"
            @update:gizmo-mode="(m) => (state.gizmoMode.value = m)"
            @gizmo-transform="state.syncTransformFromGizmo"
            @mesh-loaded="state.onPreviewMeshLoaded"
            @upload-file="state.handleModelUpload"
            @clear-upload-error="state.clearUploadError"
          />
        </section>
      </div>

      <ParamSidebar
        :has-model="Boolean(state.uploadedModel.value)"
        :build-volume="state.buildVolume"
        :selected-preset-id="state.selectedPresetId.value"
        :auto-drop="state.autoDrop.value"
        :transform="state.transform"
        :bottom-z="state.bottomZ.value"
        :bounds-validation="state.boundsValidation.value"
        :slice-params="state.sliceParams"
        :slice-estimates="state.sliceEstimates.value"
        :slice-dirty="state.sliceDirty.value"
        :slice-job="state.sliceJob.value"
        :slice-error="state.sliceError.value"
        :slicing-in-progress="state.slicingInProgress.value"
        :can-start-slice="state.canStartSlice.value"
        @apply-preset="state.applyBuildVolumeDimensions"
        @set-build-volume-axis="(axis, val) => state.setBuildVolume({ [axis]: val })"
        @set-auto-drop="state.setAutoDrop"
        @set-position-axis="state.setPositionAxis"
        @set-bottom-z="state.setBottomZ"
        @set-rotation-deg="state.setRotationDeg"
        @set-uniform-scale-pct="state.setUniformScalePct"
        @set-shrinkage-axis="state.setShrinkageAxis"
        @apply-shrinkage-preset="state.applyShrinkagePreset"
        @center-and-drop="state.centerAndDrop"
        @reset-transform="state.resetTransform"
        @update-slice-param="state.updateSliceParam"
        @start-slice="state.startSlice"
        @cancel-slice="state.cancelSlice"
      />
    </main>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.workspace-main {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.stage-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.pane {
  min-width: 0;
  min-height: 0;
  height: 100%;
}

.stage-area.mode-3d .pane-3d,
.stage-area.mode-2d .pane-2d {
  flex: 1;
}

.stage-area.mode-split .pane-2d {
  flex: 1.25;
  border-right: 1px solid var(--border-machined);
}

.stage-area.mode-split .pane-3d {
  flex: 1;
}
</style>
