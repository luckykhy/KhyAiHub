import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Camera,
  Download,
  Eye,
  FilePlus2,
  FolderKanban,
  Pencil,
  Plus,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react'

import {
  buildProjectZip,
  createProject,
  deleteProject,
  deleteProjectFile,
  deleteSnapshot,
  getProject,
  listProjects,
  projectPrompt,
  PROJECTS_CHANGED_EVENT,
  renameProjectFile,
  restoreSnapshot,
  saveProjectFile,
  saveSnapshot,
  setActiveProjectId,
  type Project,
} from '@/app/khy-os/projects'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Input, Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

function formatTime(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ProjectsPage() {
  usePageTitle('项目工作台')
  const navigate = useNavigate()
  const { toast } = useToast()
  const [projects, setProjects] = useState<Project[]>(() => listProjects())
  const [selectedId, setSelectedId] = useState(() => listProjects()[0]?.id ?? '')
  const [selectedPath, setSelectedPath] = useState('')
  const [draft, setDraft] = useState('')
  const [newProjectOpen, setNewProjectOpen] = useState(false)
  const [projectName, setProjectName] = useState('')
  const [fileDialog, setFileDialog] = useState<'new' | 'rename' | null>(null)
  const [filePathDraft, setFilePathDraft] = useState('')
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  const [snapshotNote, setSnapshotNote] = useState('')
  const [previewOpen, setPreviewOpen] = useState(false)
  const [deleteFileOpen, setDeleteFileOpen] = useState(false)
  const [deleteProjectOpen, setDeleteProjectOpen] = useState(false)
  const [restoreId, setRestoreId] = useState('')

  const refresh = () => setProjects(listProjects())

  useEffect(() => {
    const sync = () => refresh()
    window.addEventListener(PROJECTS_CHANGED_EVENT, sync)
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, sync)
  }, [])

  const project = useMemo(() => projects.find((item) => item.id === selectedId) ?? null, [projects, selectedId])
  const currentFile = project?.files.find((file) => file.path === selectedPath) ?? null
  const previewFile = project?.files.find((file) => file.path === 'index.html') ?? currentFile

  const selectProject = (id: string) => {
    const found = getProject(id)
    setSelectedId(id)
    setActiveProjectId(id)
    setSelectedPath(found?.files[0]?.path ?? '')
    setDraft(found?.files[0]?.content ?? '')
  }

  const selectFile = (path: string) => {
    if (!project) return
    const file = project.files.find((item) => item.path === path)
    setSelectedPath(path)
    setDraft(file?.content ?? '')
  }

  const createNewProject = () => {
    const created = createProject(projectName)
    setProjectName('')
    setNewProjectOpen(false)
    refresh()
    setSelectedId(created.id)
    setSelectedPath(created.files[0]?.path ?? '')
    setDraft(created.files[0]?.content ?? '')
    toast({ title: `已创建项目「${created.name}」` })
  }

  const saveFile = () => {
    if (!project || !selectedPath) return
    const result = saveProjectFile(project.id, selectedPath, draft)
    if (!result.ok) {
      toast({ title: result.message })
      return
    }
    refresh()
    toast({ title: `已保存 ${result.path}` })
  }

  const confirmFileDialog = () => {
    if (!project) return
    if (fileDialog === 'new') {
      const result = saveProjectFile(project.id, filePathDraft, '')
      if (!result.ok) {
        toast({ title: result.message })
        return
      }
      refresh()
      setSelectedPath(result.path)
      setDraft('')
    } else if (fileDialog === 'rename') {
      if (!selectedPath) return
      const result = renameProjectFile(project.id, selectedPath, filePathDraft)
      if (!result.ok) {
        toast({ title: result.message })
        return
      }
      refresh()
      setSelectedPath(result.path)
    }
    setFileDialog(null)
    setFilePathDraft('')
  }

  const confirmDeleteFile = () => {
    if (!project || !selectedPath) return
    deleteProjectFile(project.id, selectedPath)
    const nextFile = project.files.find((file) => file.path !== selectedPath)
    setSelectedPath(nextFile?.path ?? '')
    setDraft(nextFile?.content ?? '')
    setDeleteFileOpen(false)
    refresh()
    toast({ title: '已删除文件' })
  }

  const saveNewSnapshot = () => {
    if (!project) return
    saveSnapshot(project.id, snapshotNote)
    setSnapshotNote('')
    setSnapshotOpen(false)
    refresh()
    toast({ title: '已保存快照' })
  }

  const confirmRestore = () => {
    if (!project || !restoreId) return
    const ok = restoreSnapshot(project.id, restoreId)
    setRestoreId('')
    if (ok) {
      const updated = getProject(project.id)
      setSelectedPath(updated?.files[0]?.path ?? '')
      setDraft(updated?.files[0]?.content ?? '')
      refresh()
      toast({ title: '已恢复到该快照' })
    } else {
      toast({ title: '快照不存在或已删除' })
    }
  }

  const exportProject = () => {
    if (!project) return
    downloadBlob(buildProjectZip(project), `${project.name}.zip`)
    toast({ title: `已导出 ${project.name}.zip` })
  }

  const confirmDeleteProject = () => {
    if (!project) return
    deleteProject(project.id)
    setDeleteProjectOpen(false)
    const next = listProjects()
    setProjects(next)
    const first = next[0]
    setSelectedId(first?.id ?? '')
    setSelectedPath(first?.files[0]?.path ?? '')
    setDraft(first?.files[0]?.content ?? '')
    toast({ title: '已删除项目' })
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <FolderKanban className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">项目工作台</p>
              <Badge tone="primary">本机沙箱</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              在手机上创建项目、编辑文件、保存与恢复快照、隔离预览并导出 ZIP；数据只保存在本机。
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={() => setNewProjectOpen(true)}>
            <Plus className="size-4" aria-hidden />
            新建项目
          </Button>
          <Button variant="secondary" onClick={() => navigate('/abilities')}>
            返回能力
          </Button>
        </div>
      </section>

      {projects.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {projects.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => selectProject(item.id)}
              className={cn(
                'min-h-9 shrink-0 rounded-full border px-3 text-caption',
                item.id === selectedId
                  ? 'border-primary bg-primary/15 font-medium text-primary'
                  : 'border-border bg-surface text-muted-foreground',
              )}
            >
              {item.name} · {item.files.length}
            </button>
          ))}
        </div>
      )}

      {!project ? (
        <section className="rounded-lg border border-border bg-surface p-4">
          <p className="text-body font-medium text-foreground">还没有项目</p>
          <p className="mt-1 text-caption text-muted-foreground">新建一个项目开始编辑，默认会带上一个可预览的 index.html。</p>
          <Button className="mt-3" onClick={() => setNewProjectOpen(true)}>
            <Plus className="size-4" aria-hidden />
            新建项目
          </Button>
        </section>
      ) : (
        <>
          <section className="rounded-lg border border-border bg-surface p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-title font-semibold text-foreground">{project.name}</p>
                <p className="mt-0.5 text-caption text-muted-foreground">
                  {project.files.length} 个文件 · {project.snapshots.length} 个快照 · 更新于 {formatTime(project.updatedAt)}
                </p>
              </div>
              <Button variant="ghost" className="shrink-0 px-3" onClick={() => setDeleteProjectOpen(true)}>
                <Trash2 className="size-4 text-danger" aria-hidden />
              </Button>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setPreviewOpen(true)}>
                <Eye className="size-4" aria-hidden />
                隔离预览
              </Button>
              <Button variant="secondary" onClick={exportProject}>
                <Download className="size-4" aria-hidden />
                导出 ZIP
              </Button>
              <Button variant="secondary" onClick={() => setSnapshotOpen(true)}>
                <Camera className="size-4" aria-hidden />
                保存快照
              </Button>
              <Button
                variant="secondary"
                onClick={() => navigate(`/chat?draft=${encodeURIComponent(projectPrompt(project))}`)}
              >
                <Sparkles className="size-4" aria-hidden />
                交给 AI
              </Button>
            </div>
          </section>

          <section className="rounded-lg border border-border bg-surface p-4">
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-2">
              {project.files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => selectFile(file.path)}
                  className={cn(
                    'min-h-8 shrink-0 rounded-full border px-3 font-mono text-caption',
                    file.path === selectedPath
                      ? 'border-primary bg-primary/15 text-primary'
                      : 'border-border bg-surface-muted text-muted-foreground',
                  )}
                >
                  {file.path}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                className="px-3"
                onClick={() => {
                  setFilePathDraft('')
                  setFileDialog('new')
                }}
              >
                <FilePlus2 className="size-4" aria-hidden />
                新建文件
              </Button>
              <Button
                variant="secondary"
                className="px-3"
                disabled={!selectedPath}
                onClick={() => {
                  setFilePathDraft(selectedPath)
                  setFileDialog('rename')
                }}
              >
                <Pencil className="size-4" aria-hidden />
                重命名
              </Button>
              <Button variant="danger-ghost" className="px-3" disabled={!selectedPath} onClick={() => setDeleteFileOpen(true)}>
                <Trash2 className="size-4" aria-hidden />
                删除文件
              </Button>
            </div>
            {currentFile ? (
              <>
                <Textarea
                  className="mt-3 font-mono"
                  rows={12}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="文件内容"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-caption text-muted-foreground">
                    {selectedPath} · {new Blob([draft]).size} B
                  </span>
                  <Button onClick={saveFile}>
                    <Save className="size-4" aria-hidden />
                    保存
                  </Button>
                </div>
              </>
            ) : (
              <p className="mt-3 text-caption text-muted-foreground">选择或新建一个文件后开始编辑。</p>
            )}
          </section>

          <section className="rounded-lg border border-border bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-body font-medium text-foreground">快照</p>
              <Button variant="secondary" className="px-3" onClick={() => setSnapshotOpen(true)}>
                <Camera className="size-4" aria-hidden />
                保存
              </Button>
            </div>
            {project.snapshots.length === 0 ? (
              <p className="mt-2 text-caption text-muted-foreground">还没有快照。保存快照后可在改坏时恢复。</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {project.snapshots.map((snap) => (
                  <li key={snap.id} className="flex items-center gap-2 rounded-md bg-surface-muted p-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-caption font-medium text-foreground">{snap.note}</p>
                      <p className="mt-0.5 text-caption text-muted-foreground">
                        {formatTime(snap.at)} · {snap.files.length} 个文件
                      </p>
                    </div>
                    <Button variant="secondary" className="shrink-0 px-3" onClick={() => setRestoreId(snap.id)}>
                      恢复
                    </Button>
                    <button
                      type="button"
                      aria-label="删除快照"
                      onClick={() => {
                        deleteSnapshot(project.id, snap.id)
                        refresh()
                        toast({ title: '已删除快照' })
                      }}
                      className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <Dialog
        open={newProjectOpen}
        onClose={() => setNewProjectOpen(false)}
        title="新建项目"
        footer={
          <>
            <Button variant="secondary" onClick={() => setNewProjectOpen(false)}>
              取消
            </Button>
            <Button disabled={!projectName.trim()} onClick={createNewProject}>
              创建
            </Button>
          </>
        }
      >
        <Input
          label="项目名称"
          value={projectName}
          onChange={(event) => setProjectName(event.target.value)}
          placeholder="例如 个人主页"
          maxLength={32}
        />
      </Dialog>

      <Dialog
        open={fileDialog !== null}
        onClose={() => setFileDialog(null)}
        title={fileDialog === 'new' ? '新建文件' : '重命名文件'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setFileDialog(null)}>
              取消
            </Button>
            <Button disabled={!filePathDraft.trim()} onClick={confirmFileDialog}>
              {fileDialog === 'new' ? '创建' : '保存'}
            </Button>
          </>
        }
      >
        <Input
          label="文件路径"
          value={filePathDraft}
          onChange={(event) => setFilePathDraft(event.target.value)}
          placeholder="例如 index.html 或 src/main.js"
          hint="相对项目根目录；不能包含 .."
        />
      </Dialog>

      <Dialog
        open={snapshotOpen}
        onClose={() => setSnapshotOpen(false)}
        title="保存快照"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSnapshotOpen(false)}>
              取消
            </Button>
            <Button onClick={saveNewSnapshot}>保存</Button>
          </>
        }
      >
        <Input
          label="快照说明（可选）"
          value={snapshotNote}
          onChange={(event) => setSnapshotNote(event.target.value)}
          placeholder="例如 改版前"
          maxLength={40}
        />
      </Dialog>

      <Dialog
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="隔离预览"
        description="无脚本、无网络、无原生桥；只渲染静态 HTML"
        footer={<Button onClick={() => setPreviewOpen(false)}>关闭</Button>}
      >
        {previewFile ? (
          <div className="space-y-2">
            <p className="font-mono text-caption text-muted-foreground">{previewFile.path}</p>
            <iframe
              title="项目隔离预览"
              sandbox=""
              srcDoc={previewFile.content}
              className="h-[56dvh] w-full rounded-md border border-border bg-surface"
            />
          </div>
        ) : (
          <p className="text-caption text-muted-foreground">项目里还没有可预览的文件。</p>
        )}
      </Dialog>

      <Dialog
        open={deleteFileOpen}
        onClose={() => setDeleteFileOpen(false)}
        title="删除文件"
        description={`确认删除 ${selectedPath}？此操作不可撤销，可先保存快照。`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteFileOpen(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={confirmDeleteFile}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-caption text-muted-foreground">删除只影响本机项目文件。</p>
      </Dialog>

      <Dialog
        open={!!restoreId}
        onClose={() => setRestoreId('')}
        title="恢复快照"
        description="当前文件会被快照内容覆盖，快照本身保留。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRestoreId('')}>
              取消
            </Button>
            <Button onClick={confirmRestore}>恢复</Button>
          </>
        }
      >
        <p className="text-caption text-muted-foreground">确认恢复到这个快照？</p>
      </Dialog>

      <Dialog
        open={deleteProjectOpen}
        onClose={() => setDeleteProjectOpen(false)}
        title="删除项目"
        description="项目文件与全部快照会一并删除，且无法恢复。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteProjectOpen(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={confirmDeleteProject}>
              删除项目
            </Button>
          </>
        }
      >
        <p className="text-caption text-muted-foreground">确认删除「{project?.name}」？</p>
      </Dialog>
    </div>
  )
}
