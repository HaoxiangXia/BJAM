import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../api/client'
import { captureTransforms, CommandHistory, transformPatch } from '../../engine/commandHistory'
import { computeProjectDigest, createProjectDocument } from '../../engine/projectDocument'
import { deserializeProjectFile, serializeProjectFile } from '../../engine/projectFile'
import { useSlicerStore } from '../../stores/slicerStore'
import type { ProjectDocument, UploadedModel } from '../../types/slicer'

function model(id = 'mdl_a'): UploadedModel {
  return {
    model_id: id, filename: `${id}.step`, format: 'step',
    preview_mesh_url: `/api/models/${id}/mesh.glb`,
    raw_extents_mm: [8, 6, 4], triangle_count: 12, is_watertight: true,
    cached: true, candidate_faces: [
      { id: 0, normal: [0, 0, 1], centroid: [0, 0, 2], area: 24, triangles: [[-4,-3,2,4,-3,2,4,3,2]] },
    ], warnings: [], volume_mm3: 192,
  }
}

function initialProject() {
  const doc = createProjectDocument()
  doc.assets.mdl_a = model()
  doc.plates[0].instances.push({
    id: 'inst_1', modelId: 'mdl_a', label: '#1', visible: true, groupId: null,
    transform: {
      position_mm: { x: 80, y: 90, z: 2 }, rotation_deg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 }, shrinkage: { x: 1, y: 1, z: 1 },
    },
  })
  return doc
}

function setup() {
  setActivePinia(createPinia())
  const store = useSlicerStore()
  expect(store.importProjectFile(serializeProjectFile(initialProject()))).toBe(true)
  return store
}
type Store = ReturnType<typeof setup>
const digest = (store: Store) => computeProjectDigest(store.projectDocument)

function drag(store: Store, dx: number, angle = 0) {
  const { position_mm, rotation_deg } = store.transform
  store.beginGizmoTransform()
  store.syncTransformFromGizmo(
    { ...position_mm, x: position_mm.x + dx }, { ...rotation_deg, z: rotation_deg.z + angle },
  )
  store.finishGizmoTransform(angle ? 'rotate' : 'translate')
}

function groupPair(store: Store) {
  store.cloneSelectedInstance()
  store.toggleSelectInstance(store.instances[0].id)
  expect(store.groupSelectedInstances()).toBe(true)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CommandHistory and V4 sidebar ownership', () => {
  it('limits headless history to 50 patches and invalidates redo on branching', () => {
    const doc = initialProject()
    const plate = doc.plates[0]
    const history = new CommandHistory()
    for (let step = 0; step < 55; step++) {
      const before = captureTransforms(plate.instances)
      plate.instances[0].transform.position_mm.x++
      const patch = transformPatch(plate, before)
      expect(patch.transforms).toHaveLength(1)
      expect(patch.added).toHaveLength(0)
      history.record(patch)
    }
    for (let step = 0; step < 50; step++) history.undo(doc)
    expect(history.canUndo).toBe(false)
    expect(plate.instances[0].transform.position_mm.x).toBe(85)
    expect(history.canRedo).toBe(true)
    const before = captureTransforms(plate.instances)
    plate.instances[0].transform.position_mm.y = 42
    history.record(transformPatch(plate, before))
    expect(history.canRedo).toBe(false)
  })

  it('reserves IDs assigned by V4 consumers before cloning or copying a plate', () => {
    setActivePinia(createPinia())
    const store = useSlicerStore()
    store.uploadedModel = model()
    store.instances = initialProject().plates[0].instances
    store.selectInstance('inst_1')
    store.cloneSelectedInstance()
    expect(store.instances.map((item) => item.id)).toEqual(['inst_1', 'inst_2'])
    const id = store.createPlate()!
    store.switchPlate('plate_1')
    expect(store.copySelectedToPlate(id)).toBe(true)
    expect(store.plates[1].instances[0].id).toBe('inst_3')
  })

  it('P1-5 keeps the original hidden and at X=31 across undo/redo of a copy', () => {
    const store = setup()
    store.cloneSelectedInstance()
    const [original, copy] = store.instances
    store.toggleInstanceVisibility(original.id)
    store.selectInstance(original.id)
    store.setPositionAxis('x', 31)
    store.undoTransform()
    expect(store.instances).toHaveLength(1)
    expect(store.instances[0]).toBe(original)
    expect(store.instances[0].visible).toBe(false)
    expect(store.transform.position_mm.x).toBe(31)
    store.redoTransform()
    expect(store.instances[0].visible).toBe(false)
    expect(store.instances[0].transform.position_mm.x).toBe(31)
    expect(store.instances[1].id).toBe(copy.id)
  })

  it('protects later absolute values even at an old endpoint and after undo', () => {
    const store = setup()
    drag(store, 10)
    drag(store, 10)
    store.setPositionAxis('x', 90)
    expect(store.canUndo).toBe(false)
    drag(store, -5)
    store.setPositionAxis('y', 34)
    store.setShrinkageAxis('x', 1.2)
    store.toggleInstanceVisibility(store.instances[0].id)
    store.undoTransform()
    expect(store.transform.position_mm).toEqual({ x: 90, y: 34, z: 2 })
    expect(store.transform.shrinkage.x).toBe(1.2)
    expect(store.instances[0].visible).toBe(false)
    store.setPositionAxis('x', 22)
    expect(store.canRedo).toBe(false)
    store.redoTransform()
    expect(store.transform.position_mm.x).toBe(22)
  })

  it('retains edits to a detached copy on redo, and visibility through regrouping', () => {
    const store = setup()
    groupPair(store)
    store.toggleGroupVisibility(store.instances[0].groupId)
    store.setPositionAxis('y', 55)
    store.undoTransform()
    store.undoTransform()
    store.redoTransform()
    store.redoTransform()
    expect(store.instances.map((item) => item.visible)).toEqual([false, false])
    expect(store.instances.map((item) => item.transform.position_mm.y)).toEqual([55, 55])
    expect(store.canUngroupSelected).toBe(true)
  })
})

describe('Multi-plate project bridge', () => {
  it('isolates settings and plate contents, cancels a gesture and restores a removed plate', () => {
    const store = setup()
    const original = store.activePlateId
    groupPair(store)
    const saved = digest(store)
    store.beginGizmoTransform()
    store.syncTransformFromGizmo({ ...store.transform.position_mm, x: 10 }, { ...store.transform.rotation_deg })
    const second = store.createPlate()!
    expect(store.instances).toHaveLength(0)
    expect(store.uploadedModel).toBeNull()
    store.setBuildVolume({ x: 444 })
    store.updateSliceParam('dpi', 300)
    store.setMirrorAxis('mirror_y', true)
    expect(store.switchPlate(original)).toBe(true)
    expect(store.instances).toHaveLength(2)
    expect(store.selectedInstanceIds).toHaveLength(2)
    expect(store.buildVolume.x).toBe(200)
    expect(store.sliceParams.dpi).toBe(600)
    expect(store.displayOptions.mirror_y).toBe(false)
    expect(store.removePlate(second)).toBe(true)
    expect(digest(store)).toBe(saved)
    expect(store.removePlate(original)).toBe(false)
    store.undoTransform()
    expect(store.switchPlate(second)).toBe(true)
    expect(store.buildVolume.x).toBe(444)
    expect(store.sliceParams.dpi).toBe(300)
    expect(store.displayOptions.mirror_y).toBe(true)
    expect(store.removePlate(second)).toBe(true)
    expect(store.activePlateId).toBe(original)
    store.undoTransform()
    expect(store.activePlateId).toBe(second)
    store.redoTransform()
    expect(store.activePlateId).toBe(original)
  })

  it('restores the latest tab on redo when switching after deleting the active plate', () => {
    const store = setup()
    const first = store.activePlateId
    const second = store.createPlate()!
    const third = store.createPlate()!
    store.removePlate(third)
    expect(store.activePlateId).toBe(second)
    store.switchPlate(first)
    const end = digest(store)
    store.undoTransform()
    expect(store.activePlateId).toBe(third)
    store.redoTransform()
    expect(digest(store)).toBe(end)
  })

  it('copies a complete group plus a loose part and undoes only the target insertion', () => {
    const store = setup()
    const original = store.activePlateId
    const target = store.createPlate()!
    store.switchPlate(original)
    groupPair(store)
    store.clearSelection()
    store.selectInstance(store.instances[0].id)
    store.cloneSelectedInstance()
    store.ungroupSelectedInstances()
    store.selectInstance(store.instances[2].id)
    store.toggleSelectInstance(store.instances[0].id)
    const source = store.activePlate
    expect(store.copySelectedToPlate(target)).toBe(true)
    expect(store.activePlateId).toBe(original)
    expect(source.instances).toHaveLength(4)
    const copied = store.plates[1].instances
    expect(copied).toHaveLength(3)
    expect(copied[0].groupId).toBeTruthy()
    expect(copied[0].groupId).toBe(copied[1].groupId)
    expect(copied[2].groupId).toBeNull()
    expect(copied[0].groupId).not.toBe(source.instances[0].groupId)
    expect(copied[0].transform).not.toBe(source.instances[0].transform)
    expect(copied[0].transform).toEqual(source.instances[0].transform)
    expect(copied.every((i) => !source.instances.some((o) => i.id === o.id))).toBe(true)
    store.setPositionAxis('y', 50)
    store.toggleGroupVisibility(source.instances[0].groupId)
    store.switchPlate(target)
    store.undoTransform()
    expect(store.instances).toHaveLength(0)
    expect(store.groups).toEqual({})
    expect(store.uploadedModel).toBeNull()
    expect(source.instances[0].visible).toBe(false)
    expect(source.instances[0].transform.position_mm.y).toBe(50)
    store.redoTransform()
    expect(store.instances).toEqual(copied)
    expect(store.uploadedModel?.model_id).toBe('mdl_a')
  })

  it('rejects invalid destinations, a partly fitting group and capacity overflow atomically', () => {
    const store = setup()
    const source = store.activePlateId
    const target = store.createPlate()!
    store.setBuildVolume({ x: 86 })
    store.switchPlate(source)
    groupPair(store)
    const before = digest(store)
    for (const id of [source, 'missing', target]) {
      expect(store.copySelectedToPlate(id)).toBe(false)
      expect(digest(store)).toBe(before)
    }
    expect(store.projectError).toContain('超出')
    expect(store.plates[1].nextGroupSeq).toBe(1)
    store.plates[1].instances = Array.from({ length: 199 }, (_, i) => ({
      ...store.instances[0], id: `filler_${i}`, groupId: null,
    }))
    const full = digest(store)
    expect(store.copySelectedToPlate(target)).toBe(false)
    expect(store.projectError).toContain('200')
    expect(digest(store)).toBe(full)
    store.undoTransform()
    expect(store.canGroupSelected).toBe(true)
  })

  it('preserves other plates and shared model resources when replacing the active model', async () => {
    const store = setup()
    const source = store.activePlateId
    const target = store.createPlate()!
    vi.spyOn(api, 'openModelByPath').mockResolvedValueOnce(model('mdl_b')).mockResolvedValueOnce(model('mdl_c'))
    await store.handleOpenLocalPath('/b.step')
    await store.handleOpenLocalPath('/c.step', { append: false })
    expect(Object.keys(store.modelsById).sort()).toEqual(['mdl_a', 'mdl_c'])
    store.switchPlate(source)
    expect(store.uploadedModel?.model_id).toBe('mdl_a')
    store.undoTransform()
    expect(store.activePlateId).toBe(source)
    store.switchPlate(target)
    expect(store.uploadedModel?.model_id).toBe('mdl_b')
    store.redoTransform()
    expect(store.uploadedModel?.model_id).toBe('mdl_c')
  })
})

describe('schema 1 project files', () => {
  it('round-trips ordered plates, metadata and transforms independent of map insertion order', () => {
    const store = setup()
    const source = store.activePlateId
    groupPair(store)
    const target = store.createPlate()!
    store.updateSliceParam('infill_pattern', 'gyroid')
    store.switchPlate(source)
    expect(store.copySelectedToPlate(target)).toBe(true)
    const raw = store.exportProjectFile()
    const before = digest(store)
    const parsed = deserializeProjectFile(raw)
    expect(computeProjectDigest(parsed)).toBe(before)
    expect(computeProjectDigest(Object.fromEntries(Object.entries(parsed).reverse()) as ProjectDocument)).toBe(before)
    store.removePlate(target)
    expect(store.importProjectFile(raw)).toBe(true)
    expect(digest(store)).toBe(before)
    expect(store.canUndo || store.canRedo).toBe(false)
    store.cloneSelectedInstance()
    expect(() => deserializeProjectFile(store.exportProjectFile())).not.toThrow()
    expect(store.createPlate()).not.toBe(target)
  })

  it('writes the serialized document through a desktop file handle and treats cancel as a no-op', async () => {
    const store = setup()
    const write = vi.fn()
    const close = vi.fn()
    const picker = vi.fn()
      .mockResolvedValueOnce({ createWritable: async () => ({ write, close }) })
      .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
    vi.stubGlobal('document', { createElement: vi.fn() })
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, showSaveFilePicker: picker })
    const file = store.exportProjectFile()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(write).toHaveBeenCalledWith(file)
    expect(picker.mock.calls[0][0].suggestedName).toMatch(/\.bjam$/)
    store.exportProjectFile()
    await Promise.resolve()
    await Promise.resolve()
    expect(store.projectError).toBeNull()
    expect(write).toHaveBeenCalledOnce()
  })

  it('rejects malformed files without dropping the current document, selection or history', () => {
    const store = setup()
    groupPair(store)
    const original = store.projectDocument
    const raw = store.exportProjectFile()
    const before = digest(store)
    const selected = [...store.selectedInstanceIds]
    const invalid = [
      '{', 'null', '[]', '{}', raw.replace('"schemaVersion":1', '"schemaVersion":2'),
      raw.replace('"x":80', '"x":1e999'), raw.replace('"groupId":"group_1"', '"groupId":"missing"'),
      raw.replace('"modelId":"mdl_a"', '"modelId":"unknown"'),
      raw.replace('"id":"inst_2"', '"id":"inst_1"'),
      raw.replace('"activePlateId":"plate_1"', '"activePlateId":"none"'),
      raw.replace('"nextGroupSeq":2', '"nextGroupSeq":1'),
      raw.replace('"dpi":600', '"dpi":-3'), raw.replace('"grid"', '"bad"'),
      raw.replace('"visible":true', '"visible":0'),
      raw.replace('/api/models/mdl_a/mesh.glb', 'https://invalid.example/mesh.glb'),
      raw.replace('"normal":[0,0,1]', '"normal":[0]'),
      raw.replace('"shrinkage":{"x":1', '"shrinkage":{"x":0'),
      raw.replace('"assets":{', '"assets":{"__proto__":{},'),
      raw.replace('"plates":[', '"plates":[null,'),
    ]
    for (const broken of invalid) {
      expect(broken).not.toBe(raw)
      expect(() => deserializeProjectFile(broken)).toThrow()
      expect(store.importProjectFile(broken)).toBe(false)
      expect(store.projectError).toBeTruthy()
      expect(store.projectDocument).toBe(original)
      expect(digest(store)).toBe(before)
      expect(store.selectedInstanceIds).toEqual(selected)
    }
    store.undoTransform()
    expect(store.canGroupSelected).toBe(true)
  })
})

function randomInt(seed: number) {
  let state = seed
  return (count: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state * count / 0x100000000)
  }
}

describe('deterministic project history', () => {
  it.each(Array.from({ length: 100 }, (_, i) => i + 1))('replays seed %i', (seed) => {
    const store = setup()
    const pick = randomInt(seed)
    const start = digest(store)
    // Exercise every required command family even on short/unlucky sequences.
    drag(store, 1 + pick(10))
    drag(store, 0, 5 + pick(80))
    groupPair(store)
    const source = store.activePlateId
    const second = store.createPlate()!
    store.switchPlate(source)
    expect(store.copySelectedToPlate(second)).toBe(true)
    expect(store.ungroupSelectedInstances()).toBe(true)

    // At most one recorded command per iteration, plus the seven above.
    for (let step = 0; step < 33; step++) {
      const nonempty = store.plates.filter((p) => p.instances.length)
      if (!store.instances.length || pick(5) === 0) store.switchPlate(nonempty[pick(nonempty.length)].id)
      const list = store.instances
      store.selectInstance(list[pick(list.length)].id)
      const others = store.plates.filter((p) => p.id !== store.activePlateId)
      const target = others[pick(others.length)]
      const selected = store.selectedInstanceIds.length
      switch (pick(11)) {
        case 0:
          if (list.length + selected <= 20) store.cloneSelectedInstance(2 + pick(3))
          break
        case 1:
          if (selected === 1) drag(store, 0, 5 + pick(90))
          else {
            store.beginGizmoTransform()
            store.syncGroupRotationFromGizmo('z', 5 + pick(45))
            store.finishGizmoTransform('rotate')
          }
          break
        case 2:
          store.toggleSelectInstance(list[pick(list.length)].id)
          store.groupSelectedInstances()
          break
        case 3:
          store.ungroupSelectedInstances()
          break
        case 4:
          if (store.plates.length < 5) store.createPlate()
          break
        case 5:
          if (target && target.instances.length + selected <= 20) store.copySelectedToPlate(target.id)
          break
        case 6:
          if (store.activePlateId !== source && pick(2)) store.removePlate(store.activePlateId)
          else if (target && target.id !== source) store.removePlate(target.id)
          break
        case 7:
          store.removeSelectedInstances()
          break
        case 8:
          store.autoArrangeInstances(1 + pick(5))
          break
        default:
          drag(store, pick(2) ? 1 + pick(4) : -1 - pick(4))
      }
    }
    const end = digest(store)
    expect(end).not.toBe(start)
    expect(computeProjectDigest(deserializeProjectFile(serializeProjectFile(store.projectDocument)))).toBe(end)
    let steps = 0
    while (store.canUndo && steps < 50) {
      store.undoTransform()
      steps++
    }
    expect(steps).toBeGreaterThanOrEqual(7)
    expect(steps).toBeLessThanOrEqual(40)
    expect(store.canUndo).toBe(false)
    expect(digest(store)).toBe(start)
    for (let i = 0; i < steps; i++) store.redoTransform()
    expect(store.canRedo).toBe(false)
    expect(digest(store)).toBe(end)
  })
})
