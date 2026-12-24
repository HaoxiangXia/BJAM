import * as THREE from 'three'
import type { DisplayOptions, Vec3 } from '../types/slicer'
import type { Packed1BitTextureMeta } from '../utils/layerCache'
import type { ModelRig } from './ModelRig'
import { disposeObjectHierarchy } from './SceneManager'

const SLICE_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const SLICE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform sampler2D uTexture;
  uniform float uHasTexture;
  uniform float uPackedMode;
  uniform vec3 uPackedSize;
  uniform float uMirrorX;
  uniform float uMirrorY;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;

  void main() {
    if (uHasTexture < 0.5) discard;
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    if (uMirrorX > 0.5) uv.x = 1.0 - uv.x;
    if (uMirrorY > 0.5) uv.y = 1.0 - uv.y;
    float sampleVal;
    if (uPackedMode > 0.5) {
      float px = clamp(floor(uv.x * uPackedSize.x), 0.0, uPackedSize.x - 1.0);
      float py = clamp(floor(uv.y * uPackedSize.y), 0.0, uPackedSize.y - 1.0);
      float byteCol = floor(px * 0.125) + 1.0;
      float bitIndex = 7.0 - mod(px, 8.0);
      vec2 packedUv = vec2((byteCol + 0.5) / uPackedSize.z, (py + 0.5) / uPackedSize.y);
      float byteVal = floor(texture2D(uTexture, packedUv).r * 255.0 + 0.5);
      sampleVal = mod(floor((byteVal + 0.5) / exp2(bitIndex)), 2.0);
    } else {
      sampleVal = texture2D(uTexture, uv).r;
    }
    if (sampleVal < 0.5) discard;
    gl_FragColor = vec4(uColor, uOpacity);
  }
`

export const SLICE_COLOR_NORMAL = 0x3b82f6
export const SLICE_COLOR_INVERTED = 0x60a5fa

export interface SliceClipState {
  enabled: boolean
  zMm: number | null
  bedSize: Vec3
  rasterWidthMm: number
  rasterHeightMm: number
  texture: THREE.Texture | null
  display: DisplayOptions
}

/**
 * Manages 3D real-time clipping plane (Plane((0,0,-1), z)),
 * optional upper ghost silhouette (~10% opacity), and high-contrast ShaderMaterial
 * slice texture overlay with NearestFilter, non-jet discard, polygonOffset anti-z-fighting,
 * and instant UV mirroring and polarity colors.
 */
export class SliceClipPreview {
  readonly group = new THREE.Group()

  private readonly rig: ModelRig
  private readonly lowerClipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0)
  private readonly lowerClipPlanes = [this.lowerClipPlane]
  private readonly upperGhostClipPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0)
  private readonly shaderMaterial: THREE.ShaderMaterial
  private sliceQuad: THREE.Mesh | null = null
  private borderLoop: THREE.Line | null = null
  private currentBedX = 0
  private currentBedY = 0
  private currentRasterWidth = 0
  private currentRasterHeight = 0

  constructor(scene: THREE.Scene, rig: ModelRig) {
    this.rig = rig
    this.shaderMaterial = new THREE.ShaderMaterial({
      vertexShader: SLICE_VERTEX_SHADER,
      fragmentShader: SLICE_FRAGMENT_SHADER,
      uniforms: {
        uTexture: { value: null },
        uHasTexture: { value: 0.0 },
        uPackedMode: { value: 0.0 },
        uPackedSize: { value: new THREE.Vector3(1, 1, 1) },
        uMirrorX: { value: 0.0 },
        uMirrorY: { value: 0.0 },
        uColor: { value: new THREE.Color(SLICE_COLOR_NORMAL) },
        uOpacity: { value: 0.98 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    })

    this.group.visible = false
    this.group.renderOrder = 4
    scene.add(this.group)
  }

  update(state: SliceClipState): void {
    // Both the shader's UV flips and the placed model reflect around the padded
    // raster center. Its dimensions can differ from the physical bed size.
    this.rig.setPreviewMirror(
      state.rasterWidthMm,
      state.rasterHeightMm,
      state.enabled && state.display.mirror_x,
      state.enabled && state.display.mirror_y,
    )

    if (!state.enabled || state.zMm === null) {
      this.group.visible = false
      this.shaderMaterial.uniforms.uTexture.value = null
      this.rig.setClipPlanes(null)
      this.rig.setGhostVisible(false, null)
      return
    }

    const z = state.zMm
    this.lowerClipPlane.normal.set(0, 0, -1)
    this.lowerClipPlane.constant = z
    this.upperGhostClipPlane.normal.set(0, 0, 1)
    this.upperGhostClipPlane.constant = -z

    this.rig.setClipPlanes(this.lowerClipPlanes)
    this.rig.setGhostVisible(state.display.ghost_enabled, this.upperGhostClipPlane)

    this.ensurePlaneGeometry(state.bedSize.x, state.bedSize.y, state.rasterWidthMm, state.rasterHeightMm)

    const overlayZ = z + 0.01
    if (this.sliceQuad) {
      this.sliceQuad.position.set(state.rasterWidthMm / 2, state.rasterHeightMm / 2, overlayZ)
    }
    if (this.borderLoop) {
      this.borderLoop.position.set(0, 0, overlayZ)
    }

    // Update shader uniforms locally in 0 ms (never triggers backend re-slice)
    if (state.texture) {
      this.shaderMaterial.uniforms.uTexture.value = state.texture
      this.shaderMaterial.uniforms.uHasTexture.value = 1.0
      const packed = state.texture.userData?.packed1Bit as Packed1BitTextureMeta | undefined
      if (packed) {
        this.shaderMaterial.uniforms.uPackedMode.value = 1.0
        ;(this.shaderMaterial.uniforms.uPackedSize.value as THREE.Vector3).set(
          packed.width,
          packed.height,
          packed.stride,
        )
      } else {
        this.shaderMaterial.uniforms.uPackedMode.value = 0.0
      }
    } else {
      this.shaderMaterial.uniforms.uTexture.value = null
      this.shaderMaterial.uniforms.uHasTexture.value = 0.0
      this.shaderMaterial.uniforms.uPackedMode.value = 0.0
    }

    this.shaderMaterial.uniforms.uMirrorX.value = state.display.mirror_x ? 1.0 : 0.0
    this.shaderMaterial.uniforms.uMirrorY.value = state.display.mirror_y ? 1.0 : 0.0
    const isInverted = state.display.polarity === 'black_jet'
    ;(this.shaderMaterial.uniforms.uColor.value as THREE.Color).setHex(
      isInverted ? SLICE_COLOR_INVERTED : SLICE_COLOR_NORMAL,
    )

    this.group.visible = true
  }

  private ensurePlaneGeometry(bedX: number, bedY: number, rasterWidth: number, rasterHeight: number): void {
    if (
      this.sliceQuad &&
      Math.abs(this.currentBedX - bedX) < 1e-6 &&
      Math.abs(this.currentBedY - bedY) < 1e-6 &&
      this.currentRasterWidth === rasterWidth &&
      this.currentRasterHeight === rasterHeight
    ) {
      return
    }

    while (this.group.children.length > 0) {
      const child = this.group.children[0]
      this.group.remove(child)
      if (child !== this.sliceQuad) {
        disposeObjectHierarchy(child)
      } else {
        this.sliceQuad.geometry.dispose()
      }
    }

    this.currentBedX = bedX
    this.currentBedY = bedY
    this.currentRasterWidth = rasterWidth
    this.currentRasterHeight = rasterHeight

    const planeGeo = new THREE.PlaneGeometry(rasterWidth, rasterHeight)
    this.sliceQuad = new THREE.Mesh(planeGeo, this.shaderMaterial)
    this.sliceQuad.renderOrder = 4
    this.group.add(this.sliceQuad)

    // Subtle dashed chamber reference frame at current Z so the highlighted part cross-section stands out
    const borderPts = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(bedX, 0, 0),
      new THREE.Vector3(bedX, bedY, 0),
      new THREE.Vector3(0, bedY, 0),
      new THREE.Vector3(0, 0, 0),
    ]
    const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts)
    const borderMat = new THREE.LineDashedMaterial({
      color: 0x566273,
      transparent: true,
      opacity: 0.35,
      dashSize: 5,
      gapSize: 4,
    })
    this.borderLoop = new THREE.Line(borderGeo, borderMat)
    this.borderLoop.computeLineDistances()
    this.borderLoop.renderOrder = 3
    this.group.add(this.borderLoop)
  }

  dispose(): void {
    while (this.group.children.length > 0) {
      const child = this.group.children[0]
      this.group.remove(child)
      if (child === this.sliceQuad) {
        this.sliceQuad.geometry.dispose()
      } else {
        disposeObjectHierarchy(child)
      }
    }
    this.sliceQuad = null
    this.borderLoop = null
    this.shaderMaterial.dispose()
  }
}
