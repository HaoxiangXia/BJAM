import { INFILL_PATTERNS } from '../types/slicer'
import { MAX_PLATE_INSTANCES, type ProjectDocument } from './projectDocument'

type Fields = Record<string, unknown>

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`工程文件中的${field}无效`)
}

function record(value: unknown, field: string): asserts value is Fields {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), field)
}

function fields(value: unknown, field: string, required: string[], optional: string[] = []): asserts value is Fields {
  record(value, field)
  for (const key of required) check(Object.hasOwn(value, key), `${field}.${key}`)
  for (const key of Object.keys(value)) {
    check(required.includes(key) || optional.includes(key), `${field}的未知字段`)
  }
}

function text(value: unknown, field: string): asserts value is string {
  check(typeof value === 'string' && value.trim().length > 0, field)
}

function id(value: unknown, field: string): asserts value is string {
  text(value, field)
  check(/^[a-zA-Z0-9_-]+$/.test(value) && !(value in Object.prototype), field)
}

function number(value: unknown, field: string, min = -Infinity, max = Infinity): asserts value is number {
  check(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max, field)
}

function vector(value: unknown, field: string, min?: number, max?: number) {
  fields(value, field, ['x', 'y', 'z'])
  for (const axis of ['x', 'y', 'z']) number(value[axis], field, min, max)
}

function tuple(value: unknown, field: string, length = 3, min?: number) {
  check(Array.isArray(value) && value.length === length, field)
  for (const n of value) number(n, field, min)
}

function validateAsset(key: string, asset: unknown) {
  id(key, '模型 ID')
  fields(asset, '模型', [
    'model_id', 'filename', 'format', 'preview_mesh_url', 'raw_extents_mm',
    'triangle_count', 'is_watertight', 'cached', 'candidate_faces', 'warnings',
  ], ['volume_mm3'])
  check(asset.model_id === key, '模型引用')
  text(asset.filename, '模型文件名')
  text(asset.format, '模型格式')
  check(['stl', 'step', 'stp'].includes(asset.format.toLowerCase()), '模型格式')
  // Never let an imported document direct the GLB loader to another host/path.
  check(asset.preview_mesh_url === `/api/models/${key}/mesh.glb`, '模型缓存地址')
  tuple(asset.raw_extents_mm, '模型尺寸', 3, 0)
  number(asset.triangle_count, '三角面数', 1)
  check(Number.isSafeInteger(asset.triangle_count), '三角面数')
  check(typeof asset.is_watertight === 'boolean' && typeof asset.cached === 'boolean', '模型标记')
  if (asset.volume_mm3 !== undefined) number(asset.volume_mm3, '体积', 0)
  check(Array.isArray(asset.warnings) && asset.warnings.every((s) => typeof s === 'string'), '模型警告')
  check(Array.isArray(asset.candidate_faces), '候选底面')
  const faceIds = new Set<number>()
  for (const face of asset.candidate_faces) {
    fields(face, '候选底面', ['id', 'normal', 'centroid', 'area', 'triangles'])
    number(face.id, '候选面 ID', 0)
    check(Number.isSafeInteger(face.id) && !faceIds.has(face.id), '候选面 ID')
    faceIds.add(face.id)
    number(face.area, '候选面面积', 0)
    tuple(face.normal, '候选面法向')
    tuple(face.centroid, '候选面中心')
    check(Array.isArray(face.triangles), '候选面三角形')
    for (const triangle of face.triangles) tuple(triangle, '候选面三角形', 9)
  }
}

function validateSettings(params: unknown, display: unknown) {
  fields(params, '切片参数', [
    'layer_height_um', 'dpi', 'wall_thickness_mm', 'top_thickness_mm', 'bottom_thickness_mm',
    'infill_density_pct', 'infill_pattern', 'infill_line_width_mm',
  ])
  number(params.layer_height_um, '层厚', 20, 500)
  number(params.dpi, 'DPI', 50, 2400)
  check(Number.isInteger(params.dpi), 'DPI')
  // A project can be saved mid-edit. As in the sidebar, incompatible shell
  // multiples block slicing until corrected, without losing the user's work.
  for (const key of ['wall_thickness_mm', 'top_thickness_mm', 'bottom_thickness_mm']) {
    number(params[key], key, 0, 50)
  }
  number(params.infill_density_pct, '填充密度', 0, 100)
  number(params.infill_line_width_mm, '填充线宽', 0.05, 10)
  check(INFILL_PATTERNS.some((pattern) => pattern === params.infill_pattern), '填充图案')
  fields(display, '显示选项', ['polarity', 'mirror_x', 'mirror_y', 'ghost_enabled'])
  check(display.polarity === 'white_jet' || display.polarity === 'black_jet', '喷射极性')
  for (const key of ['mirror_x', 'mirror_y', 'ghost_enabled']) check(typeof display[key] === 'boolean', key)
}

function validateProject(value: unknown): asserts value is ProjectDocument {
  record(value, '工程结构')
  if (value.schemaVersion !== 1) throw new Error('不支持此工程版本（需要 schemaVersion 1）')
  fields(value, '工程', ['schemaVersion', 'activePlateId', 'plates', 'assets'])
  record(value.assets, '模型资源')
  for (const [key, asset] of Object.entries(value.assets)) validateAsset(key, asset)
  check(Array.isArray(value.plates) && value.plates.length > 0, '打印盘列表')
  const plateIds = new Set<string>()
  const instanceIds = new Set<string>()
  for (const plate of value.plates) {
    fields(plate, '打印盘', [
      'id', 'name', 'buildVolume', 'instances', 'groups', 'nextGroupSeq', 'sliceParams', 'displayOptions',
    ])
    id(plate.id, '打印盘 ID')
    check(!plateIds.has(plate.id), '打印盘 ID（重复）')
    plateIds.add(plate.id)
    text(plate.name, '打印盘名称')
    vector(plate.buildVolume, '打印缸尺寸', 10, 2000)
    validateSettings(plate.sliceParams, plate.displayOptions)
    record(plate.groups, '组合列表')
    number(plate.nextGroupSeq, '下一组合编号', 1, Number.MAX_SAFE_INTEGER - MAX_PLATE_INSTANCES)
    check(Number.isSafeInteger(plate.nextGroupSeq), '下一组合编号')
    const counts = new Map<string, number>()
    for (const [key, group] of Object.entries(plate.groups)) {
      id(key, '组合 ID')
      fields(group, '组合', ['id', 'label'])
      check(group.id === key, '组合引用')
      text(group.label, '组合名称')
      if (/^group_\d+$/.test(key)) check(Number(key.slice(6)) < plate.nextGroupSeq, '下一组合编号')
      counts.set(key, 0)
    }
    check(Array.isArray(plate.instances) && plate.instances.length <= MAX_PLATE_INSTANCES, '盘面实例列表')
    for (const item of plate.instances) {
      fields(item, '实例', ['id', 'modelId', 'label', 'transform'], ['groupId', 'visible'])
      id(item.id, '实例 ID')
      check(!instanceIds.has(item.id), '实例 ID（重复）')
      instanceIds.add(item.id)
      text(item.label, '实例名称')
      id(item.modelId, '模型 ID')
      check(Object.hasOwn(value.assets, item.modelId), '实例引用（缺少模型资源）')
      if (item.visible !== undefined) check(typeof item.visible === 'boolean', '实例显隐')
      if (item.groupId != null) {
        id(item.groupId, '组合 ID')
        check(counts.has(item.groupId), '实例组合引用')
        counts.set(item.groupId, counts.get(item.groupId)! + 1)
      }
      const tr = item.transform
      fields(tr, '变换', ['position_mm', 'rotation_deg', 'scale', 'shrinkage'])
      vector(tr.position_mm, '位置')
      vector(tr.rotation_deg, '旋转')
      vector(tr.scale, '缩放', 0.01, 10)
      vector(tr.shrinkage, '烧结补偿', 0.5, 2)
    }
    for (const count of counts.values()) check(count >= 2, '组合成员数')
  }
  id(value.activePlateId, '活动盘 ID')
  check(plateIds.has(value.activePlateId), '活动盘引用')
}

export function serializeProjectFile(doc: ProjectDocument): string {
  validateProject(doc)
  return JSON.stringify(doc)
}

export function deserializeProjectFile(rawJson: string): ProjectDocument {
  let value: unknown
  try {
    value = JSON.parse(rawJson)
  } catch {
    throw new Error('无法解析 .bjam 工程文件，JSON 格式错误或文件已损坏')
  }
  validateProject(value)
  return value
}
