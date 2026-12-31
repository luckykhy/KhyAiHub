import { useEffect, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Activity,
  AtSign,
  BookOpen,
  Cable,
  ChevronRight,
  Cloud,
  Copy,
  Eye,
  FileText,
  FolderKanban,
  FolderOpen,
  History,
  Info,
  KeyRound,
  LayoutGrid,
  ListChecks,
  LogIn,
  LogOut,
  Link2,
  Monitor,
  PawPrint,
  Pencil,
  PictureInPicture2,
  Puzzle,
  Radio,
  RefreshCw,
  Server,
  Shield,
  Sparkles,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Unplug,
  UserRound,
  type LucideIcon,
} from 'lucide-react'

import { AVATARS, avatarInitial } from '@/app/components/trust-ring/avatar'
import { AppPicker } from '@/app/components/trust-ring/AppPicker'
import { usePageTitle } from '@/app/layout/PageTitle'
import { bridgeStatusLabel, useBridge } from '@/app/khy-os/bridge'
import { getHostSystemPetState, setHostSystemPet } from '@/app/khy-os/hostProtocol'
import { loadModelConfig } from '@/app/khy-os/modelConfig'
import { loadPetState, PET_CHANGED_EVENT, setPetHidden } from '@/app/khy-os/pet'
import { useKhyHost } from '@/app/khy-os/useKhyHost'
import { useAuth } from '@/shared/auth/AuthProvider'
import { DEFAULT_KHY_HOST_URL, KHY_HOST_ID, khyHostStatusLabel } from '@/app/trust-ring/khyHost'
import { osLabel } from '@/app/trust-ring/platform'
import { DEVICE_TYPES, deviceTypeLabel, getDeviceTypeMeta } from '@/app/trust-ring/services'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import type { DeviceType, PeerDevice } from '@/app/trust-ring/types'
import { invokeNative, isNativeApiAvailable } from '@/shared/bridge'
import { APP_VERSION } from '@/shared/config/app'
import { cn } from '@/shared/lib/cn'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const REVOKE_TITLE = '撤回隐私同意'
const REVOKE_MESSAGE = '撤回同意后，将清空本地数据并退出本应用，再次打开需重新同意隐私政策后方可使用。确认撤回吗？'
const REVOKE_CONFIRM = '确认撤回'
const REVOKE_CANCEL = '取消'

const ROW_CLASS = 'list-row min-h-tap w-full py-3 text-left active:bg-accent'

const KHY_ENDPOINTS_TEXT = [
  'GET  /healthz                       探活（200 {"status":"alive"}）',
  'GET  /api/ready                     就绪（ready / initializing）',
  'GET  /.well-known/agent-card.json   A2A Agent Card（公开发现）',
  'POST /v1/message/send               派发任务（A2A Task）',
  'GET  /v1/tasks/:id                  查询任务',
  'POST /v1/tasks/:id/cancel           取消任务',
  'GET  /api/apps                      主机应用清单（{ "apps": [{ "name", "packageName", "link" }] }）',
  'POST /api/apps                      信任环主动推送本机应用清单（双向主动）',
].join('\n')

function trustRingOrigin(): string {
  if (typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)) return window.location.origin
  return 'https://<信任环页面地址>'
}

function khyEnvSnippet(): string {
  return [
    '# Khy-OS 后端 .env（runtime/node/backend/.env 或 Docker 环境变量）',
    'KHY_HTTP_PORT=13000',
    'KHY_A2A_ENABLED=1',
    'KHY_A2A_EXECUTOR=1',
    `CORS_ALLOWED_ORIGINS=${trustRingOrigin()}`,
    '# 可选：启用后，在信任环主机设置里填写同一个密钥',
    '# KHY_A2A_API_KEY=<随机密钥>',
    '# 可选：反代/端口映射时覆盖 Agent Card 里的地址',
    '# KHY_A2A_PUBLIC_URL=http://<电脑局域网IP>:13000',
  ].join('\n')
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await invokeNative('setClipboardData', { data: text })
    return true
  } catch {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
}

function SettingsGroup({ title, icon: Icon, children }: { title: string; icon?: LucideIcon; children: ReactNode }) {
  return (
    <section>
      <h2 className="flex items-center gap-2 px-1 pb-1.5 pt-3 text-body font-semibold text-foreground">
        {Icon && <Icon className="size-4 shrink-0 text-primary" aria-hidden />}
        {title}
      </h2>
      <div className="overflow-hidden rounded-lg border border-border bg-surface">{children}</div>
    </section>
  )
}

function SettingsLinkRow({
  to,
  icon: Icon,
  label,
  value,
}: {
  to: string
  icon: LucideIcon
  label: string
  value?: string
}) {
  return (
    <Link to={to} className={ROW_CLASS}>
      <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 text-body">{label}</span>
      {value && <span className="shrink-0 text-caption text-muted-foreground">{value}</span>}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  )
}

function SettingsButtonRow({
  icon: Icon,
  label,
  value,
  danger = false,
  onClick,
}: {
  icon: LucideIcon
  label: string
  value?: string
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} className={ROW_CLASS}>
      <Icon className={cn('size-5 shrink-0', danger ? 'text-danger' : 'text-muted-foreground')} aria-hidden />
      <span className={cn('min-w-0 flex-1 text-body', danger && 'text-danger')}>{label}</span>
      {value && <span className="shrink-0 truncate text-caption text-muted-foreground">{value}</span>}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  )
}

function PeerRow({ peer, onRemove }: { peer: PeerDevice; onRemove: (deviceId: string) => void }) {
  const meta = getDeviceTypeMeta(peer.type)
  const Icon = meta.icon
  return (
    <div className="list-row min-h-tap py-3">
      <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body">{peer.name}</p>
        <p className="text-caption text-muted-foreground">
          {meta.label} ·{' '}
          {peer.transport === 'p2p'
            ? 'Wi-Fi 直连'
            : peer.transport === 'ble'
              ? '蓝牙连接'
              : peer.transport === 'host'
                ? 'KhyAiHub 主机'
                : peer.transport === 'cloud'
                  ? '云端同步'
                  : '同浏览器窗口'}
        </p>
      </div>
      {peer.transport !== 'local' && (
        <Button variant="danger-ghost" className="px-3" onClick={() => onRemove(peer.id)}>
          {peer.transport === 'host' || peer.transport === 'cloud' ? '断开' : '移除'}
        </Button>
      )}
    </div>
  )
}

export function SettingsPage() {
  usePageTitle('设置')
  const tr = useTrustRing()
  const auth = useAuth()
  const navigate = useNavigate()
  const { toast } = useToast()
  const { snapshot: bridgeSnapshot } = useBridge()
  const { embedded, caps } = useKhyHost()
  const modelConfig = loadModelConfig()
  const [petHidden, setPetHiddenState] = useState(() => loadPetState().hidden)
  const [systemPetOn, setSystemPetOn] = useState(false)
  const [systemPetBusy, setSystemPetBusy] = useState(false)

  useEffect(() => {
    const sync = () => setPetHiddenState(loadPetState().hidden)
    window.addEventListener(PET_CHANGED_EVENT, sync)
    return () => window.removeEventListener(PET_CHANGED_EVENT, sync)
  }, [])

  useEffect(() => {
    if (!embedded || !caps.systemPet) return
    let cancelled = false
    void getHostSystemPetState().then((state) => {
      if (!cancelled) setSystemPetOn(state.running || state.enabled)
    })
    return () => {
      cancelled = true
    }
  }, [embedded, caps.systemPet])

  const [nicknameOpen, setNicknameOpen] = useState(false)
  const [nicknameDraft, setNicknameDraft] = useState('')
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [avatarDraft, setAvatarDraft] = useState(0)
  const [nameOpen, setNameOpen] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [typeOpen, setTypeOpen] = useState(false)
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [hostOpen, setHostOpen] = useState(false)
  const [hostUrl, setHostUrl] = useState(DEFAULT_KHY_HOST_URL)
  const [hostName, setHostName] = useState('')
  const [hostKey, setHostKey] = useState('')
  const [hostBusy, setHostBusy] = useState(false)
  const [hostError, setHostError] = useState('')
  const [hostGuideOpen, setHostGuideOpen] = useState(false)
  const [appsOpen, setAppsOpen] = useState(false)
  const [hostAppsOpen, setHostAppsOpen] = useState(false)

  const saveNickname = async () => {
    const clean = nicknameDraft.trim()
    if (!clean) {
      toast({ title: '昵称不能为空' })
      return
    }
    try {
      if (auth.user) await auth.updateNickname(clean.slice(0, 32))
      tr.updateAccount({ nickname: clean.slice(0, 32) })
      setNicknameOpen(false)
      toast({ title: '昵称已更新' })
    } catch (error) {
      toast({ title: error instanceof Error ? error.message : '昵称更新失败' })
    }
  }

  const saveAvatar = () => {
    tr.updateAccount({ avatar: avatarDraft })
    setAvatarOpen(false)
    toast({ title: '头像已更新' })
  }

  const saveName = () => {
    const clean = nameDraft.trim()
    if (!clean) {
      toast({ title: '设备名称不能为空' })
      return
    }
    tr.updateDevice({ name: clean.slice(0, 24) })
    setNameOpen(false)
    toast({ title: '设备名称已更新' })
  }

  const saveType = (type: DeviceType) => {
    tr.updateDevice({ type })
    setTypeOpen(false)
    toast({ title: `已切换为${deviceTypeLabel(type)}` })
  }

  const doLogout = async () => {
    setLogoutOpen(false)
    try {
      await auth.signOut()
    } catch {
      // 会话清理失败不阻断本地退出
    }
    tr.logout()
    navigate('/login', { replace: true })
    toast({ title: '已退出登录' })
  }

  const openHostDialog = () => {
    setHostUrl(tr.khyHost?.baseUrl ?? DEFAULT_KHY_HOST_URL)
    setHostName(tr.khyHost?.name && tr.khyHost.name !== 'Khy-OS 主机' ? tr.khyHost.name : '')
    setHostKey(tr.khyHost?.apiKey ?? '')
    setHostError('')
    setHostOpen(true)
  }

  const saveHost = async () => {
    if (!hostUrl.trim()) {
      setHostError('请填写 Khy-OS 主机地址')
      return
    }
    setHostBusy(true)
    setHostError('')
    try {
      const info = await tr.connectKhyHost({ baseUrl: hostUrl, name: hostName, apiKey: hostKey })
      setHostOpen(false)
      toast({
        title: info.status === 'online' ? '已连接 KhyAiHub 主机' : `主机已保存：${khyHostStatusLabel(info.status)}`,
      })
    } catch (error) {
      setHostError(error instanceof Error && error.message ? error.message : '连接失败，请检查主机地址')
    } finally {
      setHostBusy(false)
    }
  }

  const copyGuideText = async (text: string, label: string) => {
    const ok = await copyToClipboard(text)
    toast({ title: ok ? `已复制${label}` : '复制失败，请长按文本手动复制' })
  }

  const handleRevoke = async () => {
    setRevoking(true)
    try {
      const supported = await isNativeApiAvailable('privacy.revoke')
      if (!supported) {
        setRevokeOpen(false)
        toast({ title: '当前环境不支持撤回隐私同意' })
        return
      }
      await tr.wipeLocalData()
      await invokeNative('privacy.revoke')
    } catch {
      toast({ title: '撤回未完成，请重试' })
    } finally {
      setRevoking(false)
      setRevokeOpen(false)
    }
  }

  const account = tr.account
  const selfDevice = tr.selfDevice

  return (
    <div className="page">
      <SettingsGroup title="权限中心" icon={ShieldCheck}>
        <SettingsLinkRow to="/device/permissions" icon={ShieldCheck} label="权限中心" value="系统授权与提权说明" />
        <SettingsButtonRow
          icon={Shield}
          label="所有文件访问 / 通知 / 悬浮窗"
          value="需 Khy 客户端"
          onClick={() => toast({ title: '系统级权限需要在 Khy 客户端内授权' })}
        />
      </SettingsGroup>

      <SettingsGroup title="隐私与合规" icon={Shield}>
        <SettingsLinkRow to="/privacy?doc=privacy_policy" icon={FileText} label="隐私政策" />
        <SettingsLinkRow to="/privacy?doc=permission_list" icon={Shield} label="权限清单" />
        <SettingsLinkRow to="/privacy?doc=collection_list" icon={ListChecks} label="个人信息收集清单" />
        <SettingsButtonRow icon={Trash2} label={REVOKE_TITLE} danger onClick={() => setRevokeOpen(true)} />
      </SettingsGroup>

      {!account && (
        <SettingsGroup title="账号" icon={AtSign}>
          <div className="list-row min-h-tap py-3">
            <AtSign className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-body">局域网模式 · 未登录</p>
              <p className="text-caption text-muted-foreground">免登录即可与局域网设备配对互传，数据仅保存在本机</p>
            </div>
          </div>
          <SettingsButtonRow icon={LogIn} label="登录 khyaihub 账号" onClick={() => navigate('/login')} />
        </SettingsGroup>
      )}

      {account && (
        <SettingsGroup title="账号" icon={AtSign}>
          <div className="list-row min-h-tap py-3">
            <AtSign className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 text-body">khyaihub 账号</span>
            <span className="max-w-[55%] shrink-0 truncate text-caption text-muted-foreground">{account.handle}</span>
          </div>
          <SettingsButtonRow
            icon={UserRound}
            label="昵称"
            value={account.nickname}
            onClick={() => {
              setNicknameDraft(account.nickname)
              setNicknameOpen(true)
            }}
          />
          <SettingsButtonRow
            icon={Pencil}
            label="头像"
            value={AVATARS[account.avatar % AVATARS.length]?.label ?? '天青'}
            onClick={() => {
              setAvatarDraft(account.avatar)
              setAvatarOpen(true)
            }}
          />
          <SettingsButtonRow icon={LogOut} label="退出登录" danger onClick={() => setLogoutOpen(true)} />
        </SettingsGroup>
      )}

      <SettingsGroup title="云同步" icon={Cloud}>
        <div className="list-row min-h-tap py-3">
          <Cloud className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-body">
              {!tr.account
                ? '未登录'
                : tr.cloudSyncState === 'syncing'
                  ? '正在同步…'
                  : tr.cloudSyncState === 'synced'
                    ? '已同步'
                    : tr.cloudSyncState === 'error'
                      ? '同步失败'
                      : '等待同步'}
            </p>
            <p className="text-caption text-muted-foreground">
              {tr.account
                ? `同账号设备 ${tr.cloudDevices.length} 台 · 信任关系 ${tr.cloudLinks.length} 条`
                : '登录 khyaihub 账号后同步设备与信任关系'}
            </p>
          </div>
          {tr.account && (
            <Button
              variant="secondary"
              className="shrink-0 px-3"
              loading={tr.cloudSyncState === 'syncing'}
              onClick={() => void tr.syncCloud()}
            >
              同步
            </Button>
          )}
        </div>
        {tr.cloudError && <p className="px-4 pb-2 text-caption text-danger">{tr.cloudError}</p>}
        <p className="px-4 pb-2 text-caption text-muted-foreground">
          只同步设备名单与信任关系；图片、剪贴板与屏幕内容不上云。
        </p>
      </SettingsGroup>

      {selfDevice && (
        <SettingsGroup title="本机设备" icon={Smartphone}>
          {tr.inKhyClient && (
            <div className="list-row min-h-tap py-3">
              <Link2 className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-body">Khy 客户端内嵌</p>
                <p className="text-caption text-muted-foreground">
                  可读取手机已安装应用并直接打开，自动复用 Khy 客户端的主机配置
                </p>
              </div>
            </div>
          )}
          <SettingsButtonRow
            icon={Smartphone}
            label="设备名称"
            value={selfDevice.name}
            onClick={() => {
              setNameDraft(selfDevice.name)
              setNameOpen(true)
            }}
          />
          <SettingsButtonRow
            icon={Radio}
            label="设备类型"
            value={deviceTypeLabel(selfDevice.type)}
            onClick={() => setTypeOpen(true)}
          />
          <div className="list-row min-h-tap py-3">
            <Monitor className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 text-body">系统</span>
            <span className="shrink-0 text-caption text-muted-foreground">{osLabel(selfDevice.os) || '未识别'}</span>
          </div>
        </SettingsGroup>
      )}

      <SettingsGroup title="会话同步" icon={RefreshCw}>
        <div className="list-row min-h-tap py-3">
          <RefreshCw className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-body">默认同步到：仅本机</p>
            <p className="text-caption text-muted-foreground">跨设备会话同步需要 Khy 客户端宿主与 khyaihub 账号</p>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title="KhyAiHub 主机" icon={Server}>
        {tr.khyHost ? (
          <>
            <div className="list-row min-h-tap py-3">
              <Server className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="truncate text-body">{tr.khyHost.name}</p>
                <p className="truncate text-caption text-muted-foreground">{tr.khyHost.baseUrl}</p>
              </div>
              <span
                className={cn(
                  'shrink-0 rounded-full px-2 py-0.5 text-caption font-medium',
                  tr.khyHostInfo.status === 'online'
                    ? 'bg-primary-soft text-primary'
                    : 'bg-surface-muted text-muted-foreground',
                )}
              >
                {khyHostStatusLabel(tr.khyHostInfo.status)}
              </span>
            </div>
            <p className="px-4 pb-2 text-caption text-muted-foreground">{tr.khyHostInfo.detail}</p>
            {tr.khyHostInfo.checks && (
              <p className="px-4 pb-2 text-caption text-muted-foreground">
                接口：/healthz {tr.khyHostInfo.checks.alive ? '已通' : '未通'} · /api/ready{' '}
                {tr.khyHostInfo.checks.ready ? '已通' : '未通'} · agent-card{' '}
                {tr.khyHostInfo.checks.agentCard ? '已通' : '未通'}
              </p>
            )}
            <SettingsButtonRow
              icon={RefreshCw}
              label="重新探测"
              onClick={() => {
                void tr.refreshKhyHost().then((info) => {
                  toast({ title: `主机状态：${khyHostStatusLabel(info.status)}` })
                })
              }}
            />
            <SettingsButtonRow
              icon={LayoutGrid}
              label="主机应用清单"
              value={
                tr.khyAppsState.status === 'ok'
                  ? `${tr.peerApps[KHY_HOST_ID]?.length ?? 0} 个`
                  : tr.khyAppsState.status === 'idle'
                    ? '未同步'
                    : tr.khyAppsState.status === 'unsupported'
                      ? '未提供接口'
                      : '同步失败'
              }
              onClick={() => setHostAppsOpen(true)}
            />
            {tr.khyAppsState.status !== 'idle' && (
              <p className="px-4 pb-2 text-caption text-muted-foreground">{tr.khyAppsState.detail}</p>
            )}
            <SettingsButtonRow icon={Server} label="主机设置" value="地址 / 密钥" onClick={openHostDialog} />
            <SettingsButtonRow icon={Unplug} label="断开 KhyAiHub 主机" danger onClick={() => tr.disconnectKhyHost()} />
          </>
        ) : (
          <>
            <div className="list-row min-h-tap py-3">
              <Server className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-body">未连接 KhyAiHub 主机</p>
                <p className="text-caption text-muted-foreground">
                  连接电脑上的 Khy-OS 后，它会作为一台可拖动的电脑节点加入信任环
                </p>
              </div>
            </div>
            <SettingsButtonRow icon={Link2} label="连接 KhyAiHub 主机" onClick={openHostDialog} />
          </>
        )}
        <SettingsButtonRow
          icon={BookOpen}
          label="接入说明与接口暴露"
          value="端口 / CORS / A2A"
          onClick={() => setHostGuideOpen(true)}
        />
      </SettingsGroup>

      <SettingsGroup title="Khy-OS 助手" icon={Sparkles}>
        <SettingsLinkRow
          to="/settings/model"
          icon={KeyRound}
          label="模型与 API 配置"
          value={modelConfig.model || '未配置'}
        />
        <SettingsLinkRow
          to="/settings/bridge"
          icon={Cable}
          label="Khy-OS 助手桥"
          value={bridgeStatusLabel(bridgeSnapshot.status)}
        />
        <SettingsLinkRow to="/device/shell" icon={Terminal} label="Shell 提权" value="未接入" />
        <SettingsLinkRow to="/abilities/market" icon={Puzzle} label="插件市场" value="双模式" />
        <SettingsButtonRow
          icon={PawPrint}
          label="桌宠（应用内）"
          value={petHidden ? '已收起' : '显示中'}
          onClick={() => {
            const next = !petHidden
            setPetHiddenState(next)
            setPetHidden(next)
            toast({ title: next ? '已收起桌宠，点左下角品牌标可唤出' : '已唤出桌宠' })
          }}
        />
        <SettingsButtonRow
          icon={PictureInPicture2}
          label="系统桌宠"
          value={embedded && caps.systemPet ? (systemPetOn ? '显示中' : '已关闭') : '需在 Khy 客户端内使用'}
          onClick={() => {
            if (!embedded || !caps.systemPet) {
              toast({ title: '系统桌宠需要 Khy 客户端的悬浮窗能力，当前使用应用内桌宠' })
              return
            }
            if (systemPetBusy) return
            setSystemPetBusy(true)
            const next = !systemPetOn
            void setHostSystemPet(next)
              .then((result) => {
                toast({ title: result.message || (result.ok ? (next ? '已开启系统桌宠' : '已关闭系统桌宠') : '系统桌宠操作失败') })
                return getHostSystemPetState()
              })
              .then((state) => setSystemPetOn(state.running || state.enabled))
              .catch(() => toast({ title: '系统桌宠操作失败' }))
              .finally(() => setSystemPetBusy(false))
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="文件管理器" icon={FolderOpen}>
        <SettingsLinkRow to="/files" icon={FolderOpen} label="文件管理器" value="/khy-os 工作区" />
      </SettingsGroup>

      <SettingsGroup title="跨端与系统" icon={Link2}>
        <SettingsButtonRow
          icon={Cable}
          label="Khy 客户端宿主"
          value={embedded ? '已连接' : '未连接'}
          onClick={() =>
            toast({
              title: embedded
                ? '已连接 Khy 客户端宿主：Shell、权限、出向链路、串流与本地模型将按宿主能力启用'
                : '当前为独立 Web APK；在 Khy 客户端内嵌打开后会自动接通宿主协议',
            })
          }
        />
        <SettingsLinkRow to="/settings/cross-device" icon={Link2} label="跨端互联" value="扫码 / 远控" />
        <SettingsLinkRow to="/settings/vision" icon={Eye} label="视觉与本地模型" value="视觉端点" />
        <SettingsLinkRow to="/abilities/projects" icon={FolderKanban} label="项目工作台" value="本机项目" />
      </SettingsGroup>

      <SettingsGroup title="诊断工具" icon={Activity}>
        <SettingsLinkRow to="/console" icon={Terminal} label="控制台" value="JSON 命令与工具" />
        <SettingsLinkRow to="/device" icon={Smartphone} label="设备控制" value="能力状态与快捷操作" />
      </SettingsGroup>

      <SettingsGroup title="设备与记录" icon={History}>
        <SettingsLinkRow to="/connect" icon={Link2} label="配对另一台设备" value="配对码" />
        <SettingsLinkRow to="/tasks" icon={History} label="流转记录" />
        <SettingsButtonRow icon={LayoutGrid} label="本机应用" value="应用流转" onClick={() => setAppsOpen(true)} />
      </SettingsGroup>

      {(account || tr.guestMode) && (
        <SettingsGroup title="已信任设备" icon={ShieldCheck}>
          {tr.peers.length === 0 ? (
            <p className="px-4 py-3 text-caption text-muted-foreground">
              暂无其他设备。同账号新开窗口或通过配对码连接后，会出现在这里。
            </p>
          ) : (
            tr.peers.map((peer) => (
              <PeerRow
                key={peer.id}
                peer={peer}
                onRemove={(deviceId) => {
                  tr.removePeer(deviceId)
                  toast({ title: '已移除设备' })
                }}
              />
            ))
          )}
        </SettingsGroup>
      )}

      <SettingsGroup title="系统能力" icon={Shield}>
        <SettingsButtonRow
          icon={Smartphone}
          label="无障碍服务"
          value="需 Khy 客户端"
          onClick={() => toast({ title: '无障碍服务需要在 Khy 客户端宿主中开启' })}
        />
        <SettingsButtonRow
          icon={Monitor}
          label="屏幕捕获"
          value="需 Khy 客户端"
          onClick={() => toast({ title: '屏幕捕获需要在 Khy 客户端宿主中授权录屏' })}
        />
        <SettingsButtonRow
          icon={Puzzle}
          label="微信 bot / 任务进度胶囊 / 桥控制悬浮框"
          value="需 Khy 客户端"
          onClick={() => toast({ title: '这些系统级能力需要在 Khy 客户端宿主中配置' })}
        />
      </SettingsGroup>

      <SettingsGroup title="关于" icon={Info}>
        <div className="list-row min-h-tap py-3">
          <Info className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 text-body">版本</span>
          <span className="shrink-0 text-caption text-muted-foreground">{APP_VERSION}</span>
        </div>
        <div className="px-4 py-3">
          <p className="text-body font-medium">Khy 信任环 · Khy-OS 生态</p>
          <p className="mt-1 text-caption text-muted-foreground">
            Khy-OS 是你的 AI 主机：一个终端收拢你的 AI 订阅，手机、平板、电脑围绕它协作。信任环负责把它们连在一起；默认免登录、只在局域网内点对点直连（不远程、不上云），账号、设备与流转记录只保存在本机。Khy-OS 开源仓库：luckykhy/KhyAiHub。
          </p>
        </div>
      </SettingsGroup>

      <Dialog
        open={hostOpen}
        onClose={() => {
          if (!hostBusy) setHostOpen(false)
        }}
        title="连接 KhyAiHub 主机"
        description="连接电脑上运行的 Khy-OS，把它的 A2A 任务面接入信任环"
        footer={
          <>
            <Button variant="secondary" disabled={hostBusy} onClick={() => setHostOpen(false)}>
              取消
            </Button>
            <Button loading={hostBusy} onClick={() => void saveHost()}>
              连接并探测
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            label="主机地址"
            value={hostUrl}
            onChange={(event) => setHostUrl(event.target.value)}
            placeholder={DEFAULT_KHY_HOST_URL}
            hint="Khy-OS 默认端口 13000；可填局域网地址（如 http://192.168.1.10:13000）或 HTTPS 地址"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
          <Input
            label="显示名称（可选）"
            value={hostName}
            onChange={(event) => setHostName(event.target.value)}
            placeholder="Khy-OS 主机"
            maxLength={24}
          />
          <Input
            label="A2A API Key（可选）"
            type="password"
            value={hostKey}
            onChange={(event) => setHostKey(event.target.value)}
            placeholder="Khy-OS 设置了 KHY_A2A_API_KEY 时填写"
            autoComplete="off"
            hint="密钥只保存在本机，不会上传、不会写进二维码或构建产物"
            error={hostError || undefined}
          />
          <p className="text-caption text-muted-foreground">
            信任环通过 Khy-OS 原生 A2A 接口（/.well-known/agent-card.json、/v1/message/send、/v1/tasks/:id）发现主机并派发任务。A2A
            任务面默认开启；要让主机真实执行 Agent 任务，请在 Khy-OS 开启 KHY_A2A_EXECUTOR=1。浏览器访问需在 Khy-OS 的 .env
            设置 CORS_ALLOWED_ORIGINS；真机壳内只允许 https 地址。
          </p>
          <button
            type="button"
            className="text-caption font-medium text-primary"
            onClick={() => {
              setHostOpen(false)
              setHostGuideOpen(true)
            }}
          >
            查看需要暴露的接口与配置
          </button>
        </div>
      </Dialog>

      <Dialog
        open={hostGuideOpen}
        onClose={() => setHostGuideOpen(false)}
        title="Khy-OS 接口暴露说明"
        description="Khy-OS 后端默认监听 0.0.0.0；保证 13000 端口可达并允许信任环跨域即可"
        footer={<Button onClick={() => setHostGuideOpen(false)}>关闭</Button>}
      >
        <div className="space-y-3">
          <section>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-caption font-medium text-muted-foreground">信任环会用到的接口</h3>
              <Button
                variant="secondary"
                className="px-2"
                onClick={() => void copyGuideText(KHY_ENDPOINTS_TEXT, '接口清单')}
              >
                <Copy className="size-3.5" aria-hidden />
                复制
              </Button>
            </div>
            <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-md bg-surface-muted p-3 text-caption text-foreground">
              {KHY_ENDPOINTS_TEXT}
            </pre>
          </section>
          <section>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-caption font-medium text-muted-foreground">Khy-OS 侧配置（.env / Docker）</h3>
              <Button variant="secondary" className="px-2" onClick={() => void copyGuideText(khyEnvSnippet(), '配置片段')}>
                <Copy className="size-3.5" aria-hidden />
                复制
              </Button>
            </div>
            <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-md bg-surface-muted p-3 text-caption text-foreground">
              {khyEnvSnippet()}
            </pre>
          </section>
          <ul className="space-y-1 text-caption text-muted-foreground">
            <li>· 本机运行：Khy-OS 后端默认监听 0.0.0.0，局域网用 http://电脑IP:13000 访问；端口被占用会自动递增，以启动日志为准。</li>
            <li>· Docker：docker compose up -d --build；宿主端口由 KHY_HTTP_PORT 决定（默认 13000）。</li>
            <li>· 电脑防火墙需放行 TCP 13000；CORS_ALLOWED_ORIGINS 已自动填入信任环当前来源，仅局域网调试可用 *。</li>
            <li>· KHY_A2A_ENABLED 默认开启；KHY_A2A_EXECUTOR=1 才会真实执行 Agent 任务，否则只回显。</li>
            <li>· 应用清单（双向主动）：Khy-OS 暴露 GET /api/apps 提供主机应用，POST /api/apps 接收信任环主动推送的本机应用；未实现时只提示「未提供接口」，不影响其它功能。</li>
            <li>· 真机手机不能访问明文 HTTP：请在同一 Wi-Fi 的电脑端信任环连接 Khy-OS，再把 AI 任务流转给电脑节点；或为 Khy-OS 配 HTTPS 地址。</li>
          </ul>
        </div>
      </Dialog>

      <Dialog
        open={appsOpen}
        onClose={() => setAppsOpen(false)}
        title="本机应用"
        description="识别并管理可流转的应用；流转时会把名称、包名与链接发送到已配对设备"
        footer={<Button onClick={() => setAppsOpen(false)}>完成</Button>}
      >
        <AppPicker />
      </Dialog>

      <Dialog
        open={hostAppsOpen}
        onClose={() => setHostAppsOpen(false)}
        title="Khy-OS 主机应用清单"
        description="信任环会主动拉取主机应用，并把本机应用清单推送给主机（双向主动）"
        footer={<Button onClick={() => setHostAppsOpen(false)}>完成</Button>}
      >
        <AppPicker peerId={KHY_HOST_ID} peerName="Khy-OS 主机" />
      </Dialog>

      <Dialog
        open={nicknameOpen}
        onClose={() => setNicknameOpen(false)}
        title="修改昵称"
        footer={
          <>
            <Button variant="secondary" onClick={() => setNicknameOpen(false)}>
              取消
            </Button>
            <Button onClick={() => void saveNickname()}>保存</Button>
          </>
        }
      >
        <Input
          label="昵称"
          value={nicknameDraft}
          onChange={(event) => setNicknameDraft(event.target.value)}
          maxLength={16}
        />
      </Dialog>

      <Dialog
        open={avatarOpen}
        onClose={() => setAvatarOpen(false)}
        title="选择头像"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAvatarOpen(false)}>
              取消
            </Button>
            <Button onClick={saveAvatar}>保存</Button>
          </>
        }
      >
        <div className="flex gap-3">
          {AVATARS.map((item, index) => (
            <button
              key={item.label}
              type="button"
              aria-label={`头像 ${item.label}`}
              aria-pressed={avatarDraft === index}
              onClick={() => setAvatarDraft(index)}
              className={cn(
                'flex size-12 items-center justify-center rounded-full border transition-transform active:scale-95',
                item.bg,
                item.fg,
                avatarDraft === index ? 'border-foreground' : 'border-transparent',
              )}
            >
              <span className="text-body font-semibold">{avatarInitial(account?.nickname ?? 'K')}</span>
            </button>
          ))}
        </div>
      </Dialog>

      <Dialog
        open={nameOpen}
        onClose={() => setNameOpen(false)}
        title="修改设备名称"
        footer={
          <>
            <Button variant="secondary" onClick={() => setNameOpen(false)}>
              取消
            </Button>
            <Button onClick={saveName}>保存</Button>
          </>
        }
      >
        <Input
          label="设备名称"
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
          maxLength={24}
        />
      </Dialog>

      <Dialog
        open={typeOpen}
        onClose={() => setTypeOpen(false)}
        title="选择设备类型"
        description="不同类型支持的服务与接收能力不同"
      >
        <ul className="space-y-2">
          {DEVICE_TYPES.map((item) => {
            const ItemIcon = item.icon
            const active = selfDevice?.type === item.id
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => saveType(item.id)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md border px-3 py-3 text-left active:bg-accent',
                    active ? 'border-primary bg-primary-soft' : 'border-border bg-surface',
                  )}
                >
                  <ItemIcon className="size-5 shrink-0 text-primary" aria-hidden />
                  <span className="min-w-0 flex-1 text-body">{item.label}</span>
                  {active && <span className="shrink-0 text-caption text-primary">当前</span>}
                </button>
              </li>
            )
          })}
        </ul>
      </Dialog>

      <Dialog
        open={logoutOpen}
        onClose={() => setLogoutOpen(false)}
        title="退出登录"
        description="退出后将清空本机的账号信息、流转记录与图片，设备配对也会断开。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setLogoutOpen(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void doLogout()}>
              退出登录
            </Button>
          </>
        }
      >
        <p className="text-body text-muted-foreground">之后可用 khyaihub 账号重新进入信任环。</p>
      </Dialog>

      <Dialog
        open={revokeOpen}
        onClose={() => {
          if (!revoking) setRevokeOpen(false)
        }}
        title={REVOKE_TITLE}
        footer={
          <>
            <Button variant="secondary" disabled={revoking} onClick={() => setRevokeOpen(false)}>
              {REVOKE_CANCEL}
            </Button>
            <Button variant="danger" loading={revoking} onClick={() => void handleRevoke()}>
              {REVOKE_CONFIRM}
            </Button>
          </>
        }
      >
        <p className="text-body text-foreground">{REVOKE_MESSAGE}</p>
      </Dialog>
    </div>
  )
}
