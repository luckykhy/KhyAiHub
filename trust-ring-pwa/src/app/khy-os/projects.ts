import { storage } from '@/shared/lib/storage'

export interface ProjectFile {
  path: string
  content: string
  updatedAt: number
}

export interface ProjectSnapshot {
  id: string
  at: number
  note: string
  files: ProjectFile[]
}

export interface Project {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  files: ProjectFile[]
  snapshots: ProjectSnapshot[]
}

const PROJECTS_KEY = 'khy-os.projects.v1'
const ACTIVE_KEY = 'khy-os.projects.active.v1'
export const PROJECTS_CHANGED_EVENT = 'khy-os:projects-changed'

const STARTER_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '  <head>',
  '    <meta charset="UTF-8" />',
  '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  '    <title>Khy Mobile Project</title>',
  '  </head>',
  '  <body>',
  '    <h1>Khy Mobile Project</h1>',
  '    <p>在项目工作台里编辑这个页面，然后点“预览”。</p>',
  '  </body>',
  '</html>',
].join('\n')

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function emitChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT))
}

function readAll(): Project[] {
  const raw = storage.get<Project[]>(PROJECTS_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is Project =>
      !!item &&
      typeof item === 'object' &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      Array.isArray(item.files) &&
      Array.isArray(item.snapshots),
  )
}

function writeAll(projects: Project[]): void {
  storage.set(PROJECTS_KEY, projects)
  emitChanged()
}

export function normalizeProjectPath(input: string): string | null {
  const path = input.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/')
  if (!path || path.length > 120) return null
  if (path.split('/').some((part) => part === '..' || part === '.' || part === '')) return null
  if (!/^[A-Za-z0-9._\-/\u4e00-\u9fa5 ]+$/.test(path)) return null
  return path
}

export function listProjects(): Project[] {
  return readAll().sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getProject(id: string): Project | null {
  return readAll().find((item) => item.id === id) ?? null
}

export function getActiveProjectId(): string {
  return storage.get<string>(ACTIVE_KEY, '')
}

export function setActiveProjectId(id: string): void {
  if (id) storage.set(ACTIVE_KEY, id)
  else storage.remove(ACTIVE_KEY)
}

export function createProject(name: string): Project {
  const now = Date.now()
  const project: Project = {
    id: newId('proj'),
    name: name.trim().slice(0, 32) || '未命名项目',
    createdAt: now,
    updatedAt: now,
    files: [{ path: 'index.html', content: STARTER_HTML, updatedAt: now }],
    snapshots: [],
  }
  writeAll([project, ...readAll()])
  setActiveProjectId(project.id)
  return project
}

export function updateProject(id: string, patch: Partial<Pick<Project, 'name'>>): Project | null {
  let updated: Project | null = null
  const next = readAll().map((project) => {
    if (project.id !== id) return project
    updated = {
      ...project,
      ...patch,
      name: patch.name ? patch.name.trim().slice(0, 32) || project.name : project.name,
      updatedAt: Date.now(),
    }
    return updated
  })
  writeAll(next)
  return updated
}

export function deleteProject(id: string): void {
  writeAll(readAll().filter((project) => project.id !== id))
  if (getActiveProjectId() === id) setActiveProjectId('')
}

export function saveProjectFile(projectId: string, pathInput: string, content: string): { ok: true; path: string } | { ok: false; message: string } {
  const path = normalizeProjectPath(pathInput)
  if (!path) return { ok: false, message: '文件路径无效：仅支持相对路径，不能包含 .. 或特殊符号。' }
  const now = Date.now()
  let found = false
  const next = readAll().map((project) => {
    if (project.id !== projectId) return project
    found = true
    const exists = project.files.some((file) => file.path === path)
    const files = exists
      ? project.files.map((file) => (file.path === path ? { ...file, content, updatedAt: now } : file))
      : [...project.files, { path, content, updatedAt: now }]
    return { ...project, files, updatedAt: now }
  })
  if (!found) return { ok: false, message: '项目不存在或已被删除。' }
  writeAll(next)
  return { ok: true, path }
}

export function deleteProjectFile(projectId: string, path: string): boolean {
  let removed = false
  const next = readAll().map((project) => {
    if (project.id !== projectId) return project
    const files = project.files.filter((file) => file.path !== path)
    if (files.length !== project.files.length) removed = true
    return { ...project, files, updatedAt: Date.now() }
  })
  if (removed) writeAll(next)
  return removed
}

export function renameProjectFile(projectId: string, oldPath: string, newPathInput: string): { ok: true; path: string } | { ok: false; message: string } {
  const newPath = normalizeProjectPath(newPathInput)
  if (!newPath) return { ok: false, message: '新路径无效：仅支持相对路径。' }
  const project = getProject(projectId)
  if (!project) return { ok: false, message: '项目不存在。' }
  if (newPath !== oldPath && project.files.some((file) => file.path === newPath)) {
    return { ok: false, message: '目标路径已存在同名文件。' }
  }
  const now = Date.now()
  const next = readAll().map((item) => {
    if (item.id !== projectId) return item
    return {
      ...item,
      files: item.files.map((file) => (file.path === oldPath ? { ...file, path: newPath, updatedAt: now } : file)),
      updatedAt: now,
    }
  })
  writeAll(next)
  return { ok: true, path: newPath }
}

export function saveSnapshot(projectId: string, note: string): ProjectSnapshot | null {
  const project = getProject(projectId)
  if (!project) return null
  const snapshot: ProjectSnapshot = {
    id: newId('snap'),
    at: Date.now(),
    note: note.trim().slice(0, 40) || '手动快照',
    files: project.files.map((file) => ({ ...file })),
  }
  const next = readAll().map((item) =>
    item.id === projectId
      ? { ...item, snapshots: [snapshot, ...item.snapshots].slice(0, 20), updatedAt: Date.now() }
      : item,
  )
  writeAll(next)
  return snapshot
}

export function restoreSnapshot(projectId: string, snapshotId: string): boolean {
  const project = getProject(projectId)
  const snapshot = project?.snapshots.find((item) => item.id === snapshotId)
  if (!snapshot) return false
  const now = Date.now()
  const next = readAll().map((item) =>
    item.id === projectId
      ? { ...item, files: snapshot.files.map((file) => ({ ...file, updatedAt: now })), updatedAt: now }
      : item,
  )
  writeAll(next)
  return true
}

export function deleteSnapshot(projectId: string, snapshotId: string): void {
  const next = readAll().map((item) =>
    item.id === projectId
      ? { ...item, snapshots: item.snapshots.filter((snap) => snap.id !== snapshotId), updatedAt: Date.now() }
      : item,
  )
  writeAll(next)
}

export function projectPrompt(project: Project): string {
  const paths = project.files.map((file) => file.path).join('、')
  return `我正在手机项目工作台「${project.name}」里工作，项目文件：${paths || '（暂无文件）'}。请帮我看下下一步该怎么改，我会把改动贴回工作台。`
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function zipDate(date: Date): { time: number; date: number } {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

/** 生成无压缩 ZIP（store），用于项目导出；不依赖第三方库。 */
export function buildProjectZip(project: Project): Blob {
  const encoder = new TextEncoder()
  const { time, date } = zipDate(new Date())
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0

  for (const file of project.files) {
    const name = encoder.encode(file.path)
    const data = encoder.encode(file.content)
    const crc = crc32(data)
    const local = new Uint8Array(30 + name.length)
    const view = new DataView(local.buffer)
    view.setUint32(0, 0x04034b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 0x0800, true)
    view.setUint16(8, 0, true)
    view.setUint16(10, time, true)
    view.setUint16(12, date, true)
    view.setUint32(14, crc, true)
    view.setUint32(18, data.length, true)
    view.setUint32(22, data.length, true)
    view.setUint16(26, name.length, true)
    view.setUint16(28, 0, true)
    local.set(name, 30)
    chunks.push(local, data)

    const dir = new Uint8Array(46 + name.length)
    const dirView = new DataView(dir.buffer)
    dirView.setUint32(0, 0x02014b50, true)
    dirView.setUint16(4, 20, true)
    dirView.setUint16(6, 20, true)
    dirView.setUint16(8, 0x0800, true)
    dirView.setUint16(10, 0, true)
    dirView.setUint16(12, time, true)
    dirView.setUint16(14, date, true)
    dirView.setUint32(16, crc, true)
    dirView.setUint32(20, data.length, true)
    dirView.setUint32(24, data.length, true)
    dirView.setUint16(28, name.length, true)
    dirView.setUint16(30, 0, true)
    dirView.setUint16(32, 0, true)
    dirView.setUint16(34, 0, true)
    dirView.setUint16(36, 0, true)
    dirView.setUint32(38, 0, true)
    dirView.setUint32(42, offset, true)
    dir.set(name, 46)
    central.push(dir)
    offset += local.length + data.length
  }

  const centralSize = central.reduce((sum, item) => sum + item.length, 0)
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(4, 0, true)
  endView.setUint16(6, 0, true)
  endView.setUint16(8, project.files.length, true)
  endView.setUint16(10, project.files.length, true)
  endView.setUint32(12, centralSize, true)
  endView.setUint32(16, offset, true)
  endView.setUint16(20, 0, true)

  const parts = [...chunks, ...central, end]
  const total = parts.reduce((sum, item) => sum + item.length, 0)
  const output = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    output.set(part, cursor)
    cursor += part.length
  }
  return new Blob([output], { type: 'application/zip' })
}
