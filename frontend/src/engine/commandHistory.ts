import type { ModelTransform, PlateGroup, PlateInstance, UploadedModel, Vec3 } from '../types/slicer'
import {
  cloneTransformOf, MAX_PLATE_INSTANCES, type PlateDocument, type ProjectDocument,
} from './projectDocument'

type Change<T> = { before: T; after: T }
type Entry<T> = { id: string } & Change<T | undefined>
type IndexedInstance = { index: number; instance: PlateInstance }
type TransformChange = Change<number> & {
  id: string
  field: keyof ModelTransform
  axis: keyof Vec3
}

export interface CommandPatch {
  apply(doc: ProjectDocument): void
  revert(doc: ProjectDocument): void
}

function updateEntries<T>(
  target: Record<string, T>,
  entries: Entry<T>[],
  direction: 'before' | 'after',
) {
  for (const entry of entries) {
    const value = entry[direction]
    if (value === undefined) delete target[entry.id]
    else target[entry.id] = value
  }
}

// Insertions and removals transfer ownership of the instance itself. When an
// inserted item is hidden/edited, undo detaches it and redo reattaches it as is.
// Surviving instances are addressed by ID and patched one field at a time.
export class PlatePatch implements CommandPatch {
  readonly added: IndexedInstance[] = []
  readonly removed: IndexedInstance[] = []
  readonly labels: Array<{ id: string } & Change<string>> = []
  readonly memberships: Array<{ id: string } & Change<PlateInstance['groupId']>> = []
  readonly groups: Entry<PlateGroup>[] = []
  readonly assets: Entry<UploadedModel>[] = []
  nextGroupSeq?: Change<number>
  transforms: TransformChange[] = []

  constructor(readonly plateId: string) {}

  get affectsSlice() {
    return Boolean(this.added.length || this.removed.length || this.transforms.length)
  }

  get empty() {
    return !this.affectsSlice && !this.groups.length && !this.memberships.length &&
      !this.labels.length && !this.assets.length && !this.nextGroupSeq
  }

  apply(doc: ProjectDocument) { this.write(doc, 'after') }
  revert(doc: ProjectDocument) { this.write(doc, 'before') }

  private write(doc: ProjectDocument, direction: 'before' | 'after') {
    const plate = doc.plates.find((p) => p.id === this.plateId)
    if (!plate) throw new Error('命令对应的打印盘不存在')
    const remove = direction === 'after' ? this.removed : this.added
    const insert = direction === 'after' ? this.added : this.removed
    const byId = new Map(plate.instances.map((item) => [item.id, item]))
    // Validate the entire command before the first write, including a redo.
    if (plate.instances.length + insert.length - remove.length > MAX_PLATE_INSTANCES ||
        remove.some(({ instance }) => !byId.has(instance.id)) ||
        insert.some(({ instance }) => byId.has(instance.id)) ||
        [...this.labels, ...this.memberships, ...this.transforms].some(({ id }) => !byId.has(id))) {
      throw new Error('盘面已改变，无法应用该命令')
    }
    if (remove.length || insert.length) {
      const removed = new Set(remove.map(({ instance }) => instance.id))
      const next = plate.instances.filter((item) => !removed.has(item.id))
      for (const { index, instance } of insert) next.splice(index, 0, instance)
      plate.instances = next
    }
    for (const change of this.labels) byId.get(change.id)!.label = change[direction]
    for (const change of this.memberships) byId.get(change.id)!.groupId = change[direction]
    for (const change of this.transforms) {
      const vector = byId.get(change.id)!.transform[change.field]
      vector[change.axis] = change[direction]
    }
    updateEntries(plate.groups, this.groups, direction)
    updateEntries(doc.assets, this.assets, direction)
    if (this.nextGroupSeq) plate.nextGroupSeq = this.nextGroupSeq[direction]
  }
}

export function captureTransforms(targets: PlateInstance[]) {
  return targets.map(({ id, modelId, transform }) => ({
    id, modelId, transform: cloneTransformOf(transform),
  }))
}

export function transformPatch(
  plate: PlateDocument,
  before: ReturnType<typeof captureTransforms>,
): PlatePatch {
  const patch = new PlatePatch(plate.id)
  const current = new Map(plate.instances.map((inst) => [inst.id, inst.transform]))
  for (const { id, transform } of before) {
    const next = current.get(id)
    if (!next) throw new Error('变换目标不存在')
    for (const field of ['position_mm', 'rotation_deg', 'scale', 'shrinkage'] as const) {
      for (const axis of ['x', 'y', 'z'] as const) {
        if (transform[field][axis] === next[field][axis]) continue
        patch.transforms.push({ id, field, axis, before: transform[field][axis], after: next[field][axis] })
      }
    }
  }
  return patch
}

// Structural edits only need the old order, labels and group links. Groups
// are immutable records. No vertex, asset, visibility or transform snapshots.
export function captureStructure(plate: PlateDocument) {
  return {
    items: plate.instances.map((instance, index) => ({
      instance, index, label: instance.label, groupId: instance.groupId,
    })),
    groups: { ...plate.groups },
    nextGroupSeq: plate.nextGroupSeq,
  }
}

export function structurePatch(
  plate: PlateDocument,
  before: ReturnType<typeof captureStructure>,
): PlatePatch {
  const patch = new PlatePatch(plate.id)
  const oldIds = new Set(before.items.map(({ instance }) => instance.id))
  const newIds = new Set(plate.instances.map((item) => item.id))
  for (const { index, instance, label, groupId } of before.items) {
    const { id } = instance
    if (!newIds.has(id)) {
      patch.removed.push({ index, instance })
      continue
    }
    if (label !== instance.label) patch.labels.push({ id, before: label, after: instance.label })
    if (groupId !== instance.groupId) {
      patch.memberships.push({ id, before: groupId, after: instance.groupId })
    }
  }
  plate.instances.forEach((instance, index) => {
    if (!oldIds.has(instance.id)) patch.added.push({ index, instance })
  })
  for (const id of new Set([...Object.keys(before.groups), ...Object.keys(plate.groups)])) {
    if (before.groups[id] === plate.groups[id]) continue
    patch.groups.push({ id, before: before.groups[id], after: plate.groups[id] })
  }
  if (before.nextGroupSeq !== plate.nextGroupSeq) {
    patch.nextGroupSeq = { before: before.nextGroupSeq, after: plate.nextGroupSeq }
  }
  return patch
}

export class PlateListPatch implements CommandPatch {
  constructor(
    readonly kind: 'create' | 'remove',
    readonly plate: PlateDocument,
    private readonly index: number,
    private fallbackId: string,
    private activate: boolean,
  ) {}

  apply(doc: ProjectDocument) { this.write(doc, this.kind === 'create') }
  revert(doc: ProjectDocument) { this.write(doc, this.kind === 'remove') }

  private write(doc: ProjectDocument, insert: boolean) {
    const index = doc.plates.findIndex((p) => p.id === this.plate.id)
    if (insert) {
      if (index !== -1) throw new Error('打印盘 ID 重复')
      doc.plates.splice(this.index, 0, this.plate)
      if (this.activate) {
        // A non-history tab switch may have happened after the deletion.
        // Redo must return to that tab, not the original neighbour.
        this.fallbackId = doc.activePlateId
        doc.activePlateId = this.plate.id
      }
    } else {
      if (index < 0 || doc.plates.length <= 1) throw new Error('工程至少保留一张打印盘')
      this.activate = doc.activePlateId === this.plate.id
      if (this.activate) doc.activePlateId = this.fallbackId
      doc.plates.splice(index, 1)
    }
  }
}

// Build the whole transfer off-document. The source and target remain untouched
// if even the last member fails validation. Groups are local to each plate.
export function copyToPlatePatch(
  doc: ProjectDocument, targetId: string, selectedIds: string[],
  fits: (item: PlateInstance, plate: PlateDocument) => boolean,
  allocateId: () => string,
): PlatePatch {
  const source = doc.plates.find((plate) => plate.id === doc.activePlateId)
  const target = doc.plates.find((plate) => plate.id === targetId)
  if (!source || !target || source === target) throw new Error('请选择另一张打印盘')
  const ids = new Set(selectedIds)
  const selected = source.instances.filter((item) => ids.has(item.id))
  if (!ids.size || selected.length !== ids.size) throw new Error('请选择有效的模型或组合')
  const grouped = new Set(selected.map((item) => item.groupId).filter(Boolean))
  const items = source.instances.filter((item) => ids.has(item.id) || (item.groupId && grouped.has(item.groupId)))
  if (target.instances.length + items.length > MAX_PLATE_INSTANCES) {
    throw new Error(`目标盘最多支持 ${MAX_PLATE_INSTANCES} 件模型`)
  }
  for (const item of items) {
    if (!doc.assets[item.modelId]) throw new Error('缺少模型资源')
    if (!fits(item, target)) throw new Error(`${item.label} 超出目标盘成型空间，请先调整位置或尺寸`)
  }
  const patch = new PlatePatch(targetId)
  const usedIds = new Set(doc.plates.flatMap((plate) => plate.instances.map((item) => item.id)))
  let seq = target.nextGroupSeq
  const remap = new Map<string, string>()
  for (const item of items) {
    let groupId: string | null = null
    if (item.groupId) {
      if (!remap.has(item.groupId)) {
        while (target.groups[`group_${seq}`] || source.groups[`group_${seq}`]) seq++
        const id = `group_${seq}`
        remap.set(item.groupId, id)
        patch.groups.push({ id, before: undefined, after: { id, label: `组合 ${seq++}` } })
      }
      groupId = remap.get(item.groupId)!
    }
    const index = target.instances.length + patch.added.length
    const id = allocateId()
    if (usedIds.has(id)) throw new Error('复制失败，实例 ID 重复')
    usedIds.add(id)
    patch.added.push({
      index,
      instance: {
        id, label: `#${index + 1}`, modelId: item.modelId, groupId,
        visible: true, transform: cloneTransformOf(item.transform),
      },
    })
  }
  if (seq !== target.nextGroupSeq) patch.nextGroupSeq = { before: target.nextGroupSeq, after: seq }
  return patch
}

export class CommandHistory {
  private past: CommandPatch[] = []
  private future: CommandPatch[] = []

  get canUndo() { return this.past.length > 0 }
  get canRedo() { return this.future.length > 0 }

  clear() {
    this.past = []
    this.future = []
  }

  execute(doc: ProjectDocument, patch: CommandPatch) {
    patch.apply(doc)
    this.record(patch)
  }

  // Gestures already applied to the live document only need recording.
  record(patch: CommandPatch) {
    if (patch instanceof PlatePatch && patch.empty) return
    this.past = [...this.past.slice(-49), patch]
    this.future = []
  }

  undo(doc: ProjectDocument) {
    const patch = this.past.at(-1)
    if (!patch) return
    patch.revert(doc)
    this.past = this.past.slice(0, -1)
    this.future = [...this.future, patch]
    return patch
  }

  redo(doc: ProjectDocument) {
    const patch = this.future.at(-1)
    if (!patch) return
    patch.apply(doc)
    this.future = this.future.slice(0, -1)
    this.past = [...this.past, patch]
    return patch
  }

  // A later absolute sidebar assignment owns that coordinate, even if its
  // value coincides with one of the older endpoints (A -> B -> C -> B).
  rebase(edit: PlatePatch) {
    if (!edit.transforms.length) return
    const key = (t: TransformChange) => `${t.id}/${t.field}/${t.axis}`
    const protectedFields = new Set(edit.transforms.map(key))
    const keep = (patch: CommandPatch) => {
      if (!(patch instanceof PlatePatch) || patch.plateId !== edit.plateId) return true
      patch.transforms = patch.transforms.filter((t) => !protectedFields.has(key(t)))
      return !patch.empty
    }
    this.past = this.past.filter(keep)
    this.future = this.future.filter(keep)
  }
}
