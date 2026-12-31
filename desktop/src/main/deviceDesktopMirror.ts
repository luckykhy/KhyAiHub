// F-11 电脑桌面投屏（Electron 主进程采集/注入控制器）。
//
// 后端会话/帧转发/输入队列都在 runtime 的 deviceDesktopMirrorService，经 loopback
// admin（device-link-runtime.json 的 adminPort + adminToken）访问；token 只留在主
// 进程，绝不回显给渲染层。本模块只做三件事：
//   1. 轮询 GET /desktop/status，发现 pending/active 会话就按会话参数采集桌面；
//   2. hidden Electron renderer captures JPEG frames, with main-process fallback;
//   3. persistent PowerShell injects keyboard/mouse input and posts cumulative acks.
// 所有依赖（capturer/admin/injector/clock）均可注入；失败 fail-soft，不抛到调用方。
import { execFile } from 'node:child_process'
import type { DeviceLinkAdminConnection } from './deviceLinkNotifications.ts'
import { readDeviceLinkAdminConnection, resolveDeviceLinkBackendSrc } from './deviceLinkNotifications.ts'
import {
  createPersistentPowerShellInputInjector,
  type PersistentInputInjector,
} from './desktopInputInjector.ts'
import type { DesktopCaptureProvider } from './desktopCaptureWindow.ts'

export const DESKTOP_MIRROR_DEFAULT_FPS = 15
export const DESKTOP_MIRROR_MIN_FPS = 5
export const DESKTOP_MIRROR_MAX_FPS = 30
export const DESKTOP_MIRROR_MAX_LONG_SIDE = 1280
export const DESKTOP_MIRROR_DEFAULT_QUALITY = 70
export const DESKTOP_MIRROR_MIN_QUALITY = 30
export const DESKTOP_MIRROR_MAX_QUALITY = 90
export const DESKTOP_MIRROR_MAX_FRAME_BYTES = 2 * 1024 * 1024
export const DESKTOP_MIRROR_MAX_TEXT = 2048
export const DESKTOP_MIRROR_POLL_MS = 100
export const DESKTOP_MIRROR_INPUT_POLL_MS = 20
// Windows timers round up; small slack keeps a 15fps target from drifting to 14fps.
const CAPTURE_TIMER_SLACK_MS = 4
const DEFAULT_ADMIN_TIMEOUT_MS = 2500

const DESKTOP_INPUT_KINDS = new Set([
  'tap', 'move', 'down', 'up', 'click', 'scroll', 'key', 'text', 'back', 'home',
])

export type DesktopScreenBounds = { width: number; height: number }

export type DesktopCapturerThumbnail = {
  toJPEG?: (quality: number) => Buffer
  getSize?: () => DesktopScreenBounds
  isEmpty?: () => boolean
}

export type DesktopCapturerSource = {
  id?: string
  name?: string
  thumbnail?: DesktopCapturerThumbnail
}

export type DesktopCapturerLike = {
  getSources: (opts: { types: string[]; thumbnailSize: DesktopScreenBounds }) => Promise<DesktopCapturerSource[]>
}

export type DesktopInjectResult = {
  ok: boolean
  code?: string
  message?: string
  cursor?: { x: number; y: number }
}

export type NormalizedDesktopInput = {
  kind: string
  mode?: 'absolute' | 'relative'
  x?: number
  y?: number
  dx?: number
  dy?: number
  screenX?: number
  screenY?: number
  x2?: number
  y2?: number
  screenX2?: number
  screenY2?: number
  button?: 'left' | 'right' | 'middle'
  text?: string
  key?: string
  deltaX?: number
  deltaY?: number
}

export type DesktopAdminRequestResult = {
  ok: boolean
  status?: number
  code?: string
  error?: string
  [key: string]: unknown
}

export type DesktopAdminSession = {
  sessionId?: string
  session_id?: string
  deviceId?: string
  device_id?: string
  state?: string
  reason?: string
  fps?: number
  quality?: number
  maxWidth?: number
  max_width?: number
  role?: string
  allowInput?: boolean
  allow_input?: boolean
  seq?: number
  lastFrameSeq?: number
  last_frame_seq?: number
  lastInputSeq?: number
  last_input_seq?: number
  pendingInputs?: number
  pending_inputs?: number
  transport?: string
  bufferedBytes?: number
  buffered_bytes?: number
  inputRttMs?: number
  input_rtt_ms?: number
  renderedFps?: number
  rendered_fps?: number
  droppedFrames?: number
  dropped_frames?: number
  cursorX?: number
  cursor_x?: number
  cursorY?: number
  cursor_y?: number
}

export type DesktopAdminStatus = DesktopAdminRequestResult & {
  enabled?: boolean
  allowInput?: boolean
  allow_input?: boolean
  sessions?: DesktopAdminSession[]
  state?: string
  reason?: string
}

export type DesktopAdminClient = {
  status: () => Promise<DesktopAdminStatus>
  frame: (payload: Record<string, unknown>) => Promise<DesktopAdminRequestResult>
  inputs: (sessionId: string, afterSeq: number, limit?: number) => Promise<DesktopAdminRequestResult>
  ackInput: (payload: Record<string, unknown>) => Promise<DesktopAdminRequestResult>
  stopSession: (payload: Record<string, unknown>) => Promise<DesktopAdminRequestResult>
}

export type DesktopMirrorError = {
  code: string
  message: string
  at: number
}

export type DesktopMirrorStatus = {
  ok: boolean
  running: boolean
  closed: boolean
  sessionId: string | null
  sessionIds: string[]
  capturing: boolean
  state: string
  lastError: DesktopMirrorError | null
  lastStatusAt: number | null
  stats: Record<string, number>
  sessions: Array<{
    sessionId: string
    deviceId: string
    state: string
    seq: number
    framesSent: number
    lastFrameAt: number | null
    lastInputAt: number | null
    inputsInjected: number
    inputsFailed: number
    lastCaptureError: string | null
    fps: number
    quality: number
    maxLongSide: number
    lastEncodeMs: number
    lastPostMs: number
  }>
}

// ── pure helpers (shared by controller + tests) ─────────────────────────────

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function clampDesktopCaptureOptions(input: {
  fps?: unknown
  quality?: unknown
  maxWidth?: unknown
  max_width?: unknown
  maxLongSide?: unknown
} = {}): { fps: number; quality: number; maxLongSide: number } {
  const raw = input && typeof input === 'object' ? input : {}
  const fps = clampInt(raw.fps, DESKTOP_MIRROR_MIN_FPS, DESKTOP_MIRROR_MAX_FPS, DESKTOP_MIRROR_DEFAULT_FPS)
  const quality = clampInt(
    raw.quality, DESKTOP_MIRROR_MIN_QUALITY, DESKTOP_MIRROR_MAX_QUALITY, DESKTOP_MIRROR_DEFAULT_QUALITY,
  )
  const maxRequested = raw.maxWidth ?? raw.max_width ?? raw.maxLongSide
  const maxLongSide = clampInt(maxRequested, 320, DESKTOP_MIRROR_MAX_LONG_SIDE, DESKTOP_MIRROR_MAX_LONG_SIDE)
  return { fps, quality, maxLongSide }
}

export function adaptDesktopProfile(
  current: { fps: number; quality: number; maxLongSide: number },
  stats: { encodeMs?: number; postMs?: number; inputRttMs?: number; bufferedBytes?: number; droppedFrames?: number; stable?: boolean } = {},
): { fps: number; quality: number; maxLongSide: number } {
  const base = clampDesktopCaptureOptions(current)
  const encodeMs = Math.max(0, Number(stats.encodeMs) || 0)
  const postMs = Math.max(0, Number(stats.postMs) || 0)
  const inputRttMs = Math.max(0, Number(stats.inputRttMs) || 0)
  const bufferedBytes = Math.max(0, Number(stats.bufferedBytes) || 0)
  const droppedFrames = Math.max(0, Number(stats.droppedFrames) || 0)
  const budgetMs = 1000 / Math.max(1, base.fps)
  const pressure = encodeMs + postMs > budgetMs * 1.1
    || inputRttMs > 120
    || bufferedBytes > 512 * 1024
    || droppedFrames > 0
  if (pressure) {
    return {
      fps: Math.max(DESKTOP_MIRROR_MIN_FPS, base.fps - 1),
      quality: Math.max(40, base.quality - 3),
      maxLongSide: encodeMs > budgetMs ? Math.max(960, base.maxLongSide - 160) : base.maxLongSide,
    }
  }
  if (stats.stable === true && encodeMs + postMs < budgetMs * 0.6 && inputRttMs < 60) {
    return {
      fps: Math.min(20, base.fps + 1),
      quality: Math.min(75, base.quality + 2),
      maxLongSide: base.maxLongSide,
    }
  }
  return base
}

/** Preserve aspect ratio while capping the longest side (used as thumbnailSize). */
export function computeThumbnailSize(
  screenWidth: number,
  screenHeight: number,
  maxLongSide: number,
): DesktopScreenBounds {
  const w = Number.isFinite(screenWidth) && screenWidth > 0 ? screenWidth : 0
  const h = Number.isFinite(screenHeight) && screenHeight > 0 ? screenHeight : 0
  if (w <= 0 || h <= 0) return { width: 0, height: 0 }
  const cap = clampInt(maxLongSide, 1, 16384, DESKTOP_MIRROR_MAX_LONG_SIDE)
  const longSide = Math.max(w, h)
  if (longSide <= cap) return { width: Math.round(w), height: Math.round(h) }
  const scale = cap / longSide
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  }
}

/** Normalized 0..1 coordinates -> absolute screen pixels (inclusive edges). */
export function mapNormalizedToPixel(
  nx: number,
  ny: number,
  bounds: DesktopScreenBounds,
): { x: number; y: number } {
  const width = Math.max(1, Math.round(Number(bounds?.width) || 0))
  const height = Math.max(1, Math.round(Number(bounds?.height) || 0))
  const cx = Math.max(0, Math.min(1, Number.isFinite(nx) ? nx : 0))
  const cy = Math.max(0, Math.min(1, Number.isFinite(ny) ? ny : 0))
  return {
    x: Math.max(0, Math.min(width - 1, Math.round(cx * (width - 1)))),
    y: Math.max(0, Math.min(height - 1, Math.round(cy * (height - 1)))),
  }
}

function isUnitNumber(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return false
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 1
}

function asNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function normalizeButton(value: unknown): 'left' | 'right' | 'middle' | null {
  if (value === undefined || value === null || value === '') return 'left'
  const b = String(value).trim().toLowerCase()
  return b === 'left' || b === 'right' || b === 'middle' ? b : null
}

/**
 * Validate one raw input event from the admin queue and map normalized
 * coordinates to pixels. Pure; returns null on any invalid field.
 */
export function normalizeDesktopInput(
  raw: Record<string, unknown> | null | undefined,
  bounds: DesktopScreenBounds,
): NormalizedDesktopInput | null {
  if (!raw || typeof raw !== 'object') return null
  const kind = String(raw.kind ?? '').trim().toLowerCase()
  if (!DESKTOP_INPUT_KINDS.has(kind)) return null
  const width = Number(bounds?.width)
  const height = Number(bounds?.height)
  const validBounds = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0

  const mode = raw.mode === 'relative' || raw.relative === true ? 'relative' : 'absolute'

  if (kind === 'tap' || kind === 'click' || kind === 'move' || kind === 'down' || kind === 'up') {
    if (mode === 'relative') {
      if (kind === 'move') {
        const dx = asNumber(raw.dx)
        const dy = asNumber(raw.dy)
        if (dx === null || dy === null) return null
        return {
          kind,
          mode,
          dx: Math.max(-2000, Math.min(2000, Math.round(dx))),
          dy: Math.max(-2000, Math.min(2000, Math.round(dy))),
        }
      }
      const button = kind === 'click' || kind === 'down' || kind === 'up' ? normalizeButton(raw.button) : 'left'
      if (!button) return null
      return { kind, mode, button }
    }
    if (!validBounds || !isUnitNumber(raw.x) || !isUnitNumber(raw.y)) return null
    const x = Number(raw.x)
    const y = Number(raw.y)
    const px = mapNormalizedToPixel(x, y, bounds)
    const out: NormalizedDesktopInput = { kind, mode, x, y, screenX: px.x, screenY: px.y }
    if (kind === 'click' || kind === 'down' || kind === 'up') {
      const button = normalizeButton(raw.button)
      if (!button) return null
      out.button = button
    }
    return out
  }
  if (kind === 'scroll') {
    const dyRaw = raw.delta_y !== undefined ? raw.delta_y : raw.deltaY
    const dxRaw = raw.delta_x !== undefined ? raw.delta_x : raw.deltaX
    const deltaY = clampInt(dyRaw, -10, 10, 0)
    const deltaX = clampInt(dxRaw, -10, 10, 0)
    if (mode === 'relative') {
      return {
        kind,
        mode,
        deltaY: deltaY === 0 && deltaX === 0 ? 1 : deltaY,
        deltaX,
      }
    }
    if (!validBounds || !isUnitNumber(raw.x) || !isUnitNumber(raw.y)) return null
    const x = Number(raw.x)
    const y = Number(raw.y)
    const px = mapNormalizedToPixel(x, y, bounds)
    const out: NormalizedDesktopInput = { kind, mode, x, y, screenX: px.x, screenY: px.y }
    if (raw.x2 !== undefined && raw.x2 !== null && raw.x2 !== '') {
      if (!isUnitNumber(raw.x2)) return null
      out.x2 = Number(raw.x2)
      out.screenX2 = mapNormalizedToPixel(out.x2, 0, bounds).x
    }
    if (raw.y2 !== undefined && raw.y2 !== null && raw.y2 !== '') {
      if (!isUnitNumber(raw.y2)) return null
      out.y2 = Number(raw.y2)
      out.screenY2 = mapNormalizedToPixel(0, out.y2, bounds).y
    }
    out.deltaY = deltaY === 0 && deltaX === 0 ? 1 : deltaY
    out.deltaX = deltaX
    return out
  }
  if (kind === 'key') {
    const key = String(raw.key ?? '').trim()
    if (!key || key.length > 64 || key.includes('\u0000')) return null
    return { kind, key: key.toLowerCase() }
  }
  if (kind === 'text') {
    const text = String(raw.text ?? '')
    if (!text.trim() || text.length > DESKTOP_MIRROR_MAX_TEXT || text.includes('\u0000')) return null
    return { kind, text }
  }
  return { kind }
}

// ── Windows input injection (PowerShell P/Invoke) ───────────────────────────

const NATIVE_INPUT_SOURCE = `using System;
using System.Runtime.InteropServices;
public static class KhyDesktopNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanW(char ch);
  public static void MoveTo(int x, int y) { SetCursorPos(x, y); }
  public static void MoveBy(int dx, int dy) { POINT p; if (GetCursorPos(out p)) SetCursorPos(p.X + dx, p.Y + dy); }
  public static int[] Cursor() { POINT p; return GetCursorPos(out p) ? new int[] { p.X, p.Y } : new int[0]; }
  public static void MouseDown(uint flag) { mouse_event(flag, 0, 0, 0, UIntPtr.Zero); }
  public static void MouseUp(uint flag) { mouse_event(flag, 0, 0, 0, UIntPtr.Zero); }
  public static void Wheel(int dx, int dy) { if (dx != 0) mouse_event(0x01000, 0, 0, unchecked((uint)dx), UIntPtr.Zero); if (dy != 0) mouse_event(0x0800, 0, 0, unchecked((uint)dy), UIntPtr.Zero); }
  public static void Key(byte vk, bool down) { keybd_event(vk, 0, down ? 0u : 2u, UIntPtr.Zero); }
  public static void TypeText(string text) {
    foreach (char ch in text) {
      short v = VkKeyScanW(ch);
      if (v == -1) continue;
      byte vk = (byte)(v & 0xff);
      byte mods = (byte)((v >> 8) & 0xff);
      bool shift = (mods & 1) != 0;
      bool ctrl = (mods & 2) != 0;
      bool alt = (mods & 4) != 0;
      if (ctrl) Key(0x11, true);
      if (alt) Key(0x12, true);
      if (shift) Key(0x10, true);
      Key(vk, true);
      Key(vk, false);
      if (shift) Key(0x10, false);
      if (alt) Key(0x12, false);
      if (ctrl) Key(0x11, false);
    }
  }
}
`

const MOUSE_FLAGS: Record<string, { down: number; up: number }> = {
  left: { down: 0x0002, up: 0x0004 },
  right: { down: 0x0008, up: 0x0010 },
  middle: { down: 0x0020, up: 0x0040 },
}

const NAMED_VK: Record<string, number> = {
  enter: 0x0d,
  return: 0x0d,
  escape: 0x1b,
  esc: 0x1b,
  tab: 0x09,
  backspace: 0x08,
  delete: 0x2e,
  space: 0x20,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  insert: 0x2d,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  shift: 0x10,
  meta: 0x5b,
  win: 0x5b,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
}

const CHAR_VK: Record<string, number> = {
  ';': 0xba,
  '=': 0xbb,
  ',': 0xbc,
  '-': 0xbd,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  "'": 0xde,
}

function resolveNamedKey(token: string): number | null {
  const lower = token.trim().toLowerCase()
  if (Object.prototype.hasOwnProperty.call(NAMED_VK, lower)) return NAMED_VK[lower]
  if (lower.length === 1) {
    const ch = lower
    if (/[a-z0-9]/.test(ch)) return ch.toUpperCase().charCodeAt(0)
    if (Object.prototype.hasOwnProperty.call(CHAR_VK, ch)) return CHAR_VK[ch]
  }
  return null
}

function base64Text(text: string): string {
  return Buffer.from(String(text), 'utf8').toString('base64')
}

function scriptHeader(): string {
  // Here-string terminator must start at column 0; NATIVE_INPUT_SOURCE ends with a newline.
  return `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${NATIVE_INPUT_SOURCE}'@\n`
}

function keyComboScript(key: string): string | null {
  const parts = key.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const mods: number[] = []
  let last = parts[parts.length - 1]
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i].toLowerCase()
    if (mod === 'ctrl' || mod === 'control') mods.push(0x11)
    else if (mod === 'alt') mods.push(0x12)
    else if (mod === 'shift') mods.push(0x10)
    else if (mod === 'meta' || mod === 'win') mods.push(0x5b)
    else return null
  }
  if (parts.length === 1 && last.length === 1 && !NAMED_VK[last.toLowerCase()]) {
    return `$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Text(last)}'))\n[KhyDesktopNative]::TypeText($text)\n`
  }
  const vk = resolveNamedKey(last)
  if (vk === null) return null
  let body = ''
  for (const mod of mods) body += `[KhyDesktopNative]::Key(${mod}, $true)\n`
  body += `[KhyDesktopNative]::Key(${vk}, $true)\n[KhyDesktopNative]::Key(${vk}, $false)\n`
  for (let i = mods.length - 1; i >= 0; i -= 1) body += `[KhyDesktopNative]::Key(${mods[i]}, $false)\n`
  return body
}

/**
 * Build a self-contained PowerShell script for one normalized input. All
 * user text travels as base64 literals (decoded inside PowerShell), never as
 * interpolated script text; the script itself is passed via -EncodedCommand.
 */
export function buildPowerShellInputScript(input: NormalizedDesktopInput): string {
  const header = scriptHeader()
  const kind = String(input?.kind || '').toLowerCase()
  const px = Number.isFinite(input?.screenX) ? Math.round(Number(input?.screenX)) : null
  const py = Number.isFinite(input?.screenY) ? Math.round(Number(input?.screenY)) : null
  const relative = input?.mode === 'relative'
  if (kind === 'move') {
    if (relative) {
      const dx = clampInt(input?.dx, -2000, 2000, 0)
      const dy = clampInt(input?.dy, -2000, 2000, 0)
      return `${header}[KhyDesktopNative]::MoveBy(${dx}, ${dy})\n`
    }
    if (px === null || py === null) return `${header}[Console]::Error.WriteLine('missing_screen_point')\nexit 2\n`
    return `${header}[KhyDesktopNative]::MoveTo(${px}, ${py})\n`
  }
  if (kind === 'tap' || kind === 'click' || kind === 'down' || kind === 'up') {
    if (!relative && (px === null || py === null)) return `${header}[Console]::Error.WriteLine('missing_screen_point')\nexit 2\n`
    const flags = MOUSE_FLAGS[input.button || 'left'] || MOUSE_FLAGS.left
    const move = relative ? '' : `[KhyDesktopNative]::MoveTo(${px}, ${py})\n`
    if (kind === 'down') return `${header}${move}[KhyDesktopNative]::MouseDown(${flags.down})\n`
    if (kind === 'up') return `${header}${move}[KhyDesktopNative]::MouseUp(${flags.up})\n`
    return `${header}${move}[KhyDesktopNative]::MouseDown(${flags.down})\n[KhyDesktopNative]::MouseUp(${flags.up})\n`
  }
  if (kind === 'scroll') {
    if (!relative && (px === null || py === null)) return `${header}[Console]::Error.WriteLine('missing_screen_point')\nexit 2\n`
    const dx = clampInt(input.deltaX, -10, 10, 0)
    const dy = clampInt(input.deltaY, -10, 10, 1)
    const move = relative ? '' : `[KhyDesktopNative]::MoveTo(${px}, ${py})\n`
    return `${header}${move}[KhyDesktopNative]::Wheel(${dx}, ${dy})\n`
  }
  if (kind === 'back') {
    // Windows has no global Back key; Alt+Left is the standard browser back.
    return `${header}[KhyDesktopNative]::Key(0x12, $true)\n[KhyDesktopNative]::Key(0x25, $true)\n[KhyDesktopNative]::Key(0x25, $false)\n[KhyDesktopNative]::Key(0x12, $false)\n`
  }
  if (kind === 'home') {
    return `${header}[KhyDesktopNative]::Key(0x24, $true)\n[KhyDesktopNative]::Key(0x24, $false)\n`
  }
  if (kind === 'text') {
    const text = String(input.text ?? '')
    if (!text) return `${header}[Console]::Error.WriteLine('empty_text')\nexit 2\n`
    return `${header}$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Text(text)}'))\n[KhyDesktopNative]::TypeText($text)\n`
  }
  if (kind === 'key') {
    const body = keyComboScript(String(input.key ?? ''))
    if (body === null) {
      return `${header}[Console]::Error.WriteLine('unsupported_key')\nexit 2\n`
    }
    return `${header}${body}`
  }
  return `${header}[Console]::Error.WriteLine('unsupported_kind')\nexit 2\n`
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** Bootstrap the long-lived PowerShell JSONL injector; Add-Type runs once. */
export function buildPersistentInputBootstrapScript(): string {
  const named = Object.entries(NAMED_VK).map(([key, value]) => `${psQuote(key)} = ${value}`).join('; ')
  const chars = Object.entries(CHAR_VK).map(([key, value]) => `${psQuote(key)} = ${value}`).join('; ')
  return `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
${NATIVE_INPUT_SOURCE}'@
$namedVk = @{ ${named} }
$charVk = @{ ${chars} }
function Resolve-Vk([string]$token) {
  $lower = $token.ToLowerInvariant()
  if ($namedVk.ContainsKey($lower)) { return [int]$namedVk[$lower] }
  if ($token.Length -eq 1) {
    if ($token -match '[A-Za-z0-9]') { return [int][char]::ToUpperInvariant($token[0]) }
    if ($charVk.ContainsKey($token)) { return [int]$charVk[$token] }
  }
  return 0
}
function Invoke-Key([string]$key) {
  $parts = @($key.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($parts.Count -eq 0) { throw 'unsupported_key' }
  $mods = @()
  for ($i = 0; $i -lt $parts.Count - 1; $i++) {
    $mod = $parts[$i].ToLowerInvariant()
    if ($mod -eq 'ctrl' -or $mod -eq 'control') { $mods += 0x11 }
    elseif ($mod -eq 'alt') { $mods += 0x12 }
    elseif ($mod -eq 'shift') { $mods += 0x10 }
    elseif ($mod -eq 'meta' -or $mod -eq 'win') { $mods += 0x5b }
    else { throw 'unsupported_key' }
  }
  $last = $parts[$parts.Count - 1]
  if ($parts.Count -eq 1 -and $last.Length -eq 1 -and -not $namedVk.ContainsKey($last.ToLowerInvariant())) {
    [KhyDesktopNative]::TypeText($last)
    return
  }
  $vk = Resolve-Vk $last
  if ($vk -eq 0) { throw 'unsupported_key' }
  foreach ($mod in $mods) { [KhyDesktopNative]::Key([byte]$mod, $true) }
  [KhyDesktopNative]::Key([byte]$vk, $true)
  [KhyDesktopNative]::Key([byte]$vk, $false)
  for ($i = $mods.Count - 1; $i -ge 0; $i--) { [KhyDesktopNative]::Key([byte]$mods[$i], $false) }
}
function Mouse-Flags([string]$button) {
  switch ($button) {
    'right' { return @{ down = 0x0008; up = 0x0010 } }
    'middle' { return @{ down = 0x0020; up = 0x0040 } }
    default { return @{ down = 0x0002; up = 0x0004 } }
  }
}
function Invoke-Input([object]$request) {
  $kind = [string]$request.kind
  $mode = if ($request.mode) { [string]$request.mode } else { 'absolute' }
  $button = if ($request.button) { [string]$request.button } else { 'left' }
  switch ($kind) {
    'move' {
      if ($mode -eq 'relative') { [KhyDesktopNative]::MoveBy([int]$request.dx, [int]$request.dy) }
      else { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
    }
    'tap' {
      if ($mode -ne 'relative') { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
      [KhyDesktopNative]::MouseDown(0x0002)
      [KhyDesktopNative]::MouseUp(0x0004)
    }
    'click' {
      if ($mode -ne 'relative') { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
      $flags = Mouse-Flags $button
      [KhyDesktopNative]::MouseDown([uint]$flags.down)
      [KhyDesktopNative]::MouseUp([uint]$flags.up)
    }
    'down' {
      if ($mode -ne 'relative') { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
      $flags = Mouse-Flags $button
      [KhyDesktopNative]::MouseDown([uint]$flags.down)
    }
    'up' {
      if ($mode -ne 'relative') { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
      $flags = Mouse-Flags $button
      [KhyDesktopNative]::MouseUp([uint]$flags.up)
    }
    'scroll' {
      if ($mode -ne 'relative') { [KhyDesktopNative]::MoveTo([int]$request.x, [int]$request.y) }
      [KhyDesktopNative]::Wheel([int]$request.delta_x, [int]$request.delta_y)
    }
    'key' { Invoke-Key ([string]$request.key) }
    'text' { [KhyDesktopNative]::TypeText([string]$request.text) }
    'back' {
      [KhyDesktopNative]::Key(0x12, $true)
      [KhyDesktopNative]::Key(0x25, $true)
      [KhyDesktopNative]::Key(0x25, $false)
      [KhyDesktopNative]::Key(0x12, $false)
    }
    'home' {
      [KhyDesktopNative]::Key(0x24, $true)
      [KhyDesktopNative]::Key(0x24, $false)
    }
    default { throw 'unsupported_kind' }
  }
  $cursor = [KhyDesktopNative]::Cursor()
  $cursorValue = $null
  if ($cursor.Length -eq 2) { $cursorValue = @{ x = [int]$cursor[0]; y = [int]$cursor[1] } }
  return @{ id = [int]$request.id; ok = $true; cursor = $cursorValue }
}
[Console]::Out.WriteLine('{"event":"ready"}')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $request = $null
  try {
    $request = $line | ConvertFrom-Json
    $result = Invoke-Input $request
  } catch {
    $id = 0
    if ($null -ne $request -and $request.id) { $id = [int]$request.id }
    $result = @{ id = $id; ok = $false; code = 'inject_failed'; message = $_.Exception.Message }
  }
  [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}
`
}

export { normalizeDesktopInput as normalizeInput }

export type PowerShellRunResult = { ok: boolean; code?: string; message?: string }

export type PowerShellInjectorOptions = {
  timeoutMs?: number
  platform?: string
  runScript?: (script: string, timeoutMs: number) => Promise<PowerShellRunResult>
}

function defaultRunPowerShell(script: string, timeoutMs: number): Promise<PowerShellRunResult> {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ ok: true })
            return
          }
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
          const timedOut = e.killed === true || e.code === 'ETIMEDOUT' || (typeof e.signal === 'string' && e.signal.length > 0)
          const detail = String(stderr || e.message || '').trim().slice(0, 200)
          resolve({
            ok: false,
            code: timedOut ? 'inject_timeout' : 'inject_failed',
            message: timedOut
              ? `桌面键鼠注入超时（${Math.round(timeoutMs / 1000)}s）：请确认桌面会话未锁屏后重试`
              : `桌面键鼠注入失败（${detail || 'PowerShell 无输出'}）：请确认桌面会话可接收键鼠输入后重试`,
          })
        },
      )
    } catch (err) {
      resolve({
        ok: false,
        code: 'inject_failed',
        message: `无法启动 PowerShell 注入器（${String((err as Error)?.message || err).slice(0, 120)}）：请在 Windows 桌面端运行或确认 PowerShell 可用`,
      })
    }
  })
}

export function createPowerShellInputInjector(
  options: PowerShellInjectorOptions = {},
): (input: NormalizedDesktopInput) => Promise<DesktopInjectResult> {
  const platform = options.platform || process.platform
  const timeoutMs = clampInt(options.timeoutMs, 500, 15000, 3000)
  const runScript = options.runScript || defaultRunPowerShell
  return async (input: NormalizedDesktopInput): Promise<DesktopInjectResult> => {
    if (platform !== 'win32') {
      return {
        ok: false,
        code: 'unsupported_platform',
        message: `当前系统（${platform}）不支持桌面键鼠注入：请在 Windows 电脑上运行桌面端，或仅使用查看模式`,
      }
    }
    try {
      const script = buildPowerShellInputScript(input)
      const res = await runScript(script, timeoutMs)
      if (res && res.ok === true) return { ok: true }
      return {
        ok: false,
        code: res?.code || 'inject_failed',
        message: res?.message || '桌面键鼠注入失败：请确认桌面会话可接收输入后重试',
      }
    } catch (err) {
      return {
        ok: false,
        code: 'inject_failed',
        message: `桌面键鼠注入异常（${String((err as Error)?.message || err).slice(0, 120)}）：请确认桌面会话未锁屏后重试`,
      }
    }
  }
}

// ── loopback admin HTTP client ──────────────────────────────────────────────

type AdminRequestOptions = {
  logger?: (line: string) => void
  src?: string
  adminConnection?: () => DeviceLinkAdminConnection | null
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function logLine(logger: ((line: string) => void) | undefined, line: string): void {
  try { logger?.(line) } catch { /* logging must not break streaming */ }
}

export async function requestDesktopAdmin(
  method: 'GET' | 'POST',
  pathname: string,
  body: Record<string, unknown> | null,
  opts: AdminRequestOptions = {},
): Promise<DesktopAdminRequestResult> {
  let adminPort = 0
  let adminToken = ''
  try {
    if (opts.adminConnection) {
      const conn = opts.adminConnection()
      adminPort = Number(conn?.adminPort) || 0
      adminToken = String(conn?.adminToken || '')
    } else {
      const src = opts.src || resolveDeviceLinkBackendSrc()
      const conn = readDeviceLinkAdminConnection(src)
      adminPort = conn.adminPort
      adminToken = conn.adminToken
    }
  } catch (err) {
    const message = `读取设备链路 admin 连接失败（${String((err as Error)?.message || err).slice(0, 200)}）：请设置 KHY_OS_DIR 指向 khy-os 仓库根后重启`
    logLine(opts.logger, `[desktop-mirror] ${message}`)
    return { ok: false, code: 'admin_connection_unavailable', error: message }
  }
  if (!adminPort || !adminToken) {
    const message = '桌面投屏管理口不可用：设备链路 runtime 缺少 adminToken 或端口（服务未启动？），请先运行 khy server start 并确认设备链路服务运行后重试'
    logLine(opts.logger, '[desktop-mirror] 跳过调用：未读到 adminToken 或端口')
    return { ok: false, code: 'admin_token_missing', error: message }
  }
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Math.min(Math.floor(Number(opts.timeoutMs)), 30000)
    : DEFAULT_ADMIN_TIMEOUT_MS
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  const fetchImpl = opts.fetchImpl || fetch
  const headers: Record<string, string> = { 'x-khy-admin-token': adminToken }
  const payload = body === null ? undefined : JSON.stringify(body)
  if (payload !== undefined) headers['content-type'] = 'application/json'
  try {
    const res = await fetchImpl(`http://127.0.0.1:${adminPort}${pathname}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: ctrl.signal,
    })
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = (await res.json()) as Record<string, unknown>
    } catch {
      parsed = null
    }
    if (!res.ok) {
      const parsedCode = parsed && typeof parsed.code === 'string' ? parsed.code : ''
      const parsedMessage = parsed && typeof parsed.message === 'string' ? parsed.message : ''
      const code = parsedCode || `admin_http_${res.status}`
      const message = parsedMessage || (
        res.status === 401
          ? '桌面投屏请求被拒（HTTP 401）：runtime 里的 adminToken 缺失或已过期，请重启电脑端服务后重试'
          : res.status === 403
            ? '桌面投屏请求被拒（HTTP 403）：管理口只接受 127.0.0.1 loopback 且不接受 Origin，请检查桌面投屏是否已启用'
            : `桌面投屏管理口返回 HTTP ${res.status}：请重启电脑端设备链路服务后重试`
      )
      logLine(opts.logger, `[desktop-mirror] ${method} ${pathname} 失败：HTTP ${res.status}（${code}）`)
      return { ok: false, status: res.status, code, error: message }
    }
    if (!parsed || typeof parsed !== 'object') {
      logLine(opts.logger, `[desktop-mirror] ${method} ${pathname} 回包不是 JSON：无法解析`)
      return {
        ok: false,
        status: res.status,
        code: 'admin_bad_response',
        error: '桌面投屏管理口回包不是合法 JSON：请重启电脑端设备链路服务后重试',
      }
    }
    return { ok: true, status: res.status, ...parsed }
  } catch (err) {
    const aborted = (err as Error)?.name === 'AbortError'
    const message = aborted
      ? `桌面投屏管理口请求超时（${Math.round(timeoutMs / 1000)}s）：电脑端设备链路服务可能未启动，请运行 khy server start 后重试`
      : `桌面投屏管理口不可达（127.0.0.1:${adminPort}）：请确认电脑端设备链路服务已启动后重试`
    logLine(
      opts.logger,
      `[desktop-mirror] ${method} ${pathname} 失败：${aborted ? 'timeout' : String((err as Error)?.message || err).slice(0, 160)}`,
    )
    return {
      ok: false,
      code: aborted ? 'admin_timeout' : 'admin_unreachable',
      error: message,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function createDeviceLinkDesktopAdminClient(opts: AdminRequestOptions = {}): DesktopAdminClient {
  return {
    status: () => requestDesktopAdmin('GET', '/desktop/status', null, opts) as Promise<DesktopAdminStatus>,
    frame: (payload) => requestDesktopAdmin('POST', '/desktop/frame', payload, opts),
    inputs: (sessionId, afterSeq, limit = 200) => requestDesktopAdmin(
      'GET',
      `/desktop/inputs?session_id=${encodeURIComponent(sessionId)}&after_seq=${Math.max(0, Math.floor(afterSeq || 0))}&limit=${Math.max(1, Math.floor(limit || 200))}`,
      null,
      opts,
    ),
    ackInput: (payload) => requestDesktopAdmin('POST', '/desktop/input-ack', payload, opts),
    stopSession: (payload) => requestDesktopAdmin('POST', '/desktop/stop', payload, opts),
  }
}

// ── controller (polling capture + input injection) ──────────────────────────

export type DesktopMirrorControllerOptions = AdminRequestOptions & {
  admin?: DesktopAdminClient
  capturer?: DesktopCapturerLike
  getScreenBounds?: () => DesktopScreenBounds | Promise<DesktopScreenBounds>
  screenBounds?: DesktopScreenBounds
  injectInput?: (input: NormalizedDesktopInput) => Promise<DesktopInjectResult | void> | DesktopInjectResult | void | boolean
  injector?: PersistentInputInjector
  captureProvider?: DesktopCaptureProvider
  fps?: number
  quality?: number
  maxLongSide?: number
  pollIntervalMs?: number
  autoTimers?: boolean
  now?: () => number
  onEvent?: (event: Record<string, unknown>) => void
}

type LocalSession = {
  sessionId: string
  deviceId: string
  fps: number
  quality: number
  maxLongSide: number
  seq: number
  lastFrameAt: number
  nextCaptureAt: number
  lastInputConsumedSeq: number
  lastInputAt: number
  framesSent: number
  inputsInjected: number
  inputsFailed: number
  lastCaptureError: string | null
  errorReported: boolean
  pendingInputs: number
  inputBusy: boolean
  captureInFlight: boolean
  lastEncodeMs: number
  lastPostMs: number
  pressureFrames: number
  stableFrames: number
}

export type DesktopMirrorController = {
  start: () => DesktopMirrorStatus
  stop: () => Promise<DesktopMirrorStatus>
  pollOnce: () => Promise<DesktopMirrorStatus>
  status: () => DesktopMirrorStatus
  dispose: () => Promise<void>
}

let electronDepsPromise: Promise<{ capturer: DesktopCapturerLike; getScreenBounds: () => DesktopScreenBounds } | null> | null = null

async function loadElectronDesktopDeps(): Promise<{ capturer: DesktopCapturerLike; getScreenBounds: () => DesktopScreenBounds } | null> {
  if (electronDepsPromise) return electronDepsPromise
  electronDepsPromise = (async () => {
    try {
      const electron = await import('electron') as unknown as {
        desktopCapturer?: DesktopCapturerLike
        screen?: { getPrimaryDisplay?: () => { size?: { width?: number; height?: number } } }
      }
      if (!electron?.desktopCapturer || typeof electron.desktopCapturer.getSources !== 'function') return null
      return {
        capturer: electron.desktopCapturer,
        getScreenBounds: () => {
          try {
            const display = electron.screen?.getPrimaryDisplay?.()
            const width = Number(display?.size?.width) || 0
            const height = Number(display?.size?.height) || 0
            return { width, height }
          } catch {
            return { width: 0, height: 0 }
          }
        },
      }
    } catch {
      return null
    }
  })()
  return electronDepsPromise
}

function sessionStateOf(meta: DesktopAdminSession | null | undefined): string {
  return String(meta?.state || '').trim().toLowerCase()
}

export function createDeviceDesktopMirrorController(
  options: DesktopMirrorControllerOptions = {},
): DesktopMirrorController {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const logger = options.logger
  const admin = options.admin || createDeviceLinkDesktopAdminClient(options)
  let persistentInjector: PersistentInputInjector | null = options.injector || null
  let captureProvider: DesktopCaptureProvider | null = options.captureProvider || null
  const ownsPersistentInjector = !options.injector && !options.injectInput
  const injectInput = options.injectInput || (async (input: NormalizedDesktopInput): Promise<DesktopInjectResult> => {
    if (!persistentInjector) {
      persistentInjector = createPersistentPowerShellInputInjector({ bootstrapScript: buildPersistentInputBootstrapScript() })
    }
    return persistentInjector.inject({
      kind: input.kind,
      mode: input.mode,
      x: input.screenX,
      y: input.screenY,
      dx: input.dx,
      dy: input.dy,
      button: input.button,
      text: input.text,
      key: input.key,
      delta_x: input.deltaX,
      delta_y: input.deltaY,
    })
  })
  const pollMs = clampInt(options.pollIntervalMs, 50, 5000, DESKTOP_MIRROR_POLL_MS)
  const autoTimers = options.autoTimers !== false
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {}
  const defaults = clampDesktopCaptureOptions({
    fps: options.fps,
    quality: options.quality,
    maxLongSide: options.maxLongSide,
  })

  const localSessions = new Map<string, LocalSession>()
  const stats = {
    polls: 0,
    statusErrors: 0,
    sessionsStarted: 0,
    sessionsEnded: 0,
    framesCaptured: 0,
    framesSent: 0,
    framesDropped: 0,
    frameErrors: 0,
    inputsInjected: 0,
    inputsAcked: 0,
    inputsAckFailed: 0,
    inputsFailed: 0,
    inputPollErrors: 0,
    inputBatches: 0,
  }
  let running = false
  let closed = false
  let statusTimer: ReturnType<typeof setTimeout> | null = null
  let inputTimer: ReturnType<typeof setTimeout> | null = null
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  let statusInFlight = false
  let inputInFlight = false
  let captureInFlight = false
  let inFlightPromise: Promise<DesktopMirrorStatus> | null = null
  let lastError: DesktopMirrorError | null = null
  let lastStatusAt: number | null = null
  let lastBackendState = 'idle'

  function safeEvent(event: Record<string, unknown>): void {
    try { onEvent(event) } catch { /* observers must not break capture */ }
  }

  function setError(code: string, message: string): void {
    const same = lastError !== null && lastError.code === code && lastError.message === message
    lastError = { code, message, at: now() }
    if (same) return
    logLine(logger, `[desktop-mirror] ${code}: ${message.slice(0, 160)}`)
    safeEvent({ type: 'desktop-mirror:error', code, message })
  }

  function clearTimers(): void {
    for (const timer of [statusTimer, inputTimer, captureTimer]) {
      if (timer !== null) clearTimeout(timer)
    }
    statusTimer = null
    inputTimer = null
    captureTimer = null
  }

  function scheduleStatus(): void {
    if (!autoTimers || closed || !running || statusTimer !== null) return
    statusTimer = setTimeout(() => {
      if (!running || closed) return
      void refreshStatus().finally(() => {
        statusTimer = null
        if (running && !closed) scheduleStatus()
      })
    }, pollMs)
    statusTimer.unref?.()
  }

  function scheduleInputs(): void {
    if (!autoTimers || closed || !running || inputTimer !== null) return
    inputTimer = setTimeout(() => {
      if (!running || closed) return
      void pollInputs().finally(() => {
        inputTimer = null
        if (running && !closed) scheduleInputs()
      })
    }, DESKTOP_MIRROR_INPUT_POLL_MS)
    inputTimer.unref?.()
  }

  function captureIntervalMs(ctx: LocalSession): number {
    return Math.max(33, Math.round(1000 / Math.max(1, ctx.fps)) - CAPTURE_TIMER_SLACK_MS)
  }

  function nextCaptureDelayMs(): number {
    const t = now()
    let delay = DESKTOP_MIRROR_INPUT_POLL_MS
    for (const ctx of localSessions.values()) {
      if (ctx.inputBusy || ctx.pendingInputs > 0) {
        delay = Math.min(delay, DESKTOP_MIRROR_INPUT_POLL_MS / 2)
        continue
      }
      delay = Math.min(delay, Math.max(1, ctx.nextCaptureAt - t))
    }
    return delay
  }

  function scheduleCapture(): void {
    if (!autoTimers || closed || !running || captureTimer !== null) return
    captureTimer = setTimeout(() => {
      if (!running || closed) return
      void captureDue().finally(() => {
        captureTimer = null
        if (running && !closed) scheduleCapture()
      })
    }, nextCaptureDelayMs())
    captureTimer.unref?.()
  }

  async function resolveBounds(): Promise<DesktopScreenBounds> {
    if (typeof options.getScreenBounds === 'function') {
      try {
        const b = await options.getScreenBounds()
        const width = Number(b?.width) || 0
        const height = Number(b?.height) || 0
        if (width > 0 && height > 0) return { width, height }
      } catch { /* fall through to fallback */ }
    }
    if (options.screenBounds) {
      const width = Number(options.screenBounds.width) || 0
      const height = Number(options.screenBounds.height) || 0
      if (width > 0 && height > 0) return { width, height }
    }
    const deps = await loadElectronDesktopDeps()
    if (deps) {
      try {
        const b = deps.getScreenBounds()
        if (b.width > 0 && b.height > 0) return b
      } catch { /* fall through */ }
    }
    // Headless/test fallback: capture at the long-side cap with a 16:9 box so
    // thumbnail sizing still works when no display provider was injected.
    const width = defaults.maxLongSide > 0 ? defaults.maxLongSide : 1280
    return { width, height: Math.max(1, Math.round((width * 9) / 16)) }
  }

  async function resolveCapturer(): Promise<DesktopCapturerLike | null> {
    if (options.capturer) return options.capturer
    const deps = await loadElectronDesktopDeps()
    return deps?.capturer || null
  }

  function endLocalSession(sessionId: string, reason: string): void {
    const ctx = localSessions.get(sessionId)
    if (!ctx) return
    localSessions.delete(sessionId)
    stats.sessionsEnded += 1
    logLine(logger, `[desktop-mirror] 会话 ${sessionId} 已停止（${reason}）`)
    safeEvent({ type: 'desktop-mirror:session-ended', sessionId, reason })
  }

  function endAllLocalSessions(reason: string): void {
    for (const id of Array.from(localSessions.keys())) endLocalSession(id, reason)
  }

  function createLocalSession(meta: DesktopAdminSession): LocalSession {
    const sessionId = String(meta.session_id || meta.sessionId || '')
    const deviceId = String(meta.device_id || meta.deviceId || '')
    const profile = clampDesktopCaptureOptions({
      fps: meta.fps !== undefined ? meta.fps : defaults.fps,
      quality: meta.quality !== undefined ? meta.quality : defaults.quality,
      maxWidth: meta.max_width !== undefined ? meta.max_width : (meta.maxWidth !== undefined ? meta.maxWidth : defaults.maxLongSide),
    })
    const resumedSeq = Math.max(0, Number(meta.last_frame_seq ?? meta.lastFrameSeq ?? 0) || 0)
    const ctx: LocalSession = {
      sessionId,
      deviceId,
      fps: profile.fps,
      quality: profile.quality,
      maxLongSide: profile.maxLongSide,
      seq: resumedSeq,
      lastFrameAt: 0,
      nextCaptureAt: 0,
      // Start at 0 so inputs queued by the phone before the desktop poller
      // connected are delivered (at-least-once); the backend drops acked ones.
      lastInputConsumedSeq: 0,
      lastInputAt: 0,
      framesSent: 0,
      inputsInjected: 0,
      inputsFailed: 0,
      lastCaptureError: null,
      errorReported: false,
      pendingInputs: Math.max(0, Number(meta.pendingInputs ?? meta.pending_inputs) || 0),
      inputBusy: false,
      captureInFlight: false,
      lastEncodeMs: 0,
      lastPostMs: 0,
      pressureFrames: 0,
      stableFrames: 0,
    }
    stats.sessionsStarted += 1
    if (persistentInjector && (meta.allowInput === true || meta.allow_input === true)) {
      void persistentInjector.warmup().catch(() => {
        // First input will surface the startup error with actionable guidance.
      })
    }
    logLine(
      logger,
      `[desktop-mirror] 开始采集会话 ${sessionId}（设备 ${deviceId || '未知'}，${ctx.fps}fps，质量 ${ctx.quality}，长边 ${ctx.maxLongSide}）`,
    )
    safeEvent({
      type: 'desktop-mirror:session-started',
      sessionId,
      deviceId,
      fps: ctx.fps,
      quality: ctx.quality,
      maxLongSide: ctx.maxLongSide,
    })
    return ctx
  }

  async function reportCaptureError(ctx: LocalSession, code: string, message: string): Promise<void> {
    ctx.lastCaptureError = code
    stats.frameErrors += 1
    setError(code, message)
    if (ctx.errorReported) return
    ctx.errorReported = true
    try {
      await admin.stopSession({
        session_id: ctx.sessionId,
        state: 'error',
        reason: 'capture_failed',
        code: code || 'DESKTOP_UNAVAILABLE',
        message: message.slice(0, 500),
      })
    } catch {
      /* admin may be gone; fail-soft */
    } finally {
      endLocalSession(ctx.sessionId, 'capture_failed')
    }
  }

  async function postCapturedFrame(
    ctx: LocalSession,
    t: number,
    jpeg: Buffer,
    width: number,
    height: number,
    captureSource: string,
  ): Promise<void> {
    if (jpeg.length === 0) {
      ctx.lastCaptureError = 'empty_frame'
      setError('DESKTOP_UNAVAILABLE', '采集到的桌面帧为空：请确认桌面会话未锁屏后重试')
      return
    }
    if (jpeg.length > DESKTOP_MIRROR_MAX_FRAME_BYTES) {
      ctx.quality = Math.max(DESKTOP_MIRROR_MIN_QUALITY, ctx.quality - 10)
      ctx.lastCaptureError = 'frame_too_large'
      setError(
        'SCREEN_FRAME_TOO_LARGE',
        `桌面帧大小 ${jpeg.length} 字节超过上限 ${DESKTOP_MIRROR_MAX_FRAME_BYTES}：已下调 JPEG 质量到 ${ctx.quality} 重试`,
      )
      return
    }
    const seq = ctx.seq + 1
    const postStartedAt = now()
    let res: DesktopAdminRequestResult
    try {
      res = await admin.frame({
        session_id: ctx.sessionId,
        seq,
        data_b64: jpeg.toString('base64'),
        width,
        height,
        format: 'jpeg',
        timestamp: t,
        capture_ms: ctx.lastEncodeMs,
        capture_source: captureSource,
      })
    } catch (err) {
      stats.frameErrors += 1
      setError('admin_unreachable', `发送桌面帧失败（${String((err as Error)?.message || err).slice(0, 120)}）：请确认电脑端设备链路服务已启动`)
      return
    }
    if (!res || res.ok !== true) {
      const code = String(res?.code || 'frame_post_failed')
      const message = String(res?.error || res?.message || '发送桌面帧失败：请确认桌面投屏服务与手机链路在线')
      if (res?.status === 413 || code === 'SCREEN_FRAME_TOO_LARGE') {
        ctx.quality = Math.max(DESKTOP_MIRROR_MIN_QUALITY, ctx.quality - 10)
        setError('SCREEN_FRAME_TOO_LARGE', `${message}（已下调 JPEG 质量到 ${ctx.quality} 重试）`)
        return
      }
      if (code === 'INVALID_STATE' || code === 'NOT_FOUND') {
        setError(code, message)
        endLocalSession(ctx.sessionId, code.toLowerCase())
        return
      }
      if (code === 'admin_unreachable' || code === 'admin_timeout' || code === 'admin_token_missing') {
        setError(code, message)
        endAllLocalSessions('admin_unavailable')
        return
      }
      stats.frameErrors += 1
      setError(code, message)
      return
    }
    if (res.dropped === true) {
      stats.framesDropped += 1
      ctx.lastFrameAt = t
      return
    }
    const acceptedSeq = Number(res.seq) > 0 ? Math.floor(Number(res.seq)) : seq
    ctx.seq = Math.max(ctx.seq, acceptedSeq)
    ctx.lastFrameAt = t
    ctx.lastPostMs = now() - postStartedAt
    ctx.framesSent += 1
    ctx.lastCaptureError = null
    if (lastError) lastError = null
    stats.framesSent += 1
    const frameBudgetMs = 1000 / Math.max(1, ctx.fps)
    const frameCostMs = ctx.lastEncodeMs + ctx.lastPostMs
    if (frameCostMs > frameBudgetMs * 1.1) {
      ctx.pressureFrames += 1
      ctx.stableFrames = 0
    } else {
      ctx.pressureFrames = 0
      ctx.stableFrames += 1
    }
    if (ctx.pressureFrames >= 3 || ctx.stableFrames >= 30) {
      const adapted = adaptDesktopProfile(ctx, {
        encodeMs: ctx.lastEncodeMs,
        postMs: ctx.lastPostMs,
        stable: ctx.stableFrames >= 30,
      })
      ctx.fps = adapted.fps
      ctx.quality = adapted.quality
      ctx.maxLongSide = adapted.maxLongSide
      ctx.pressureFrames = 0
      ctx.stableFrames = 0
    }
    safeEvent({
      type: 'desktop-mirror:frame-sent',
      sessionId: ctx.sessionId,
      seq: ctx.seq,
      bytes: jpeg.length,
      width,
      height,
    })
  }

  async function captureAndPost(ctx: LocalSession, t: number): Promise<void> {
    const captureStartedAt = now()
    ctx.captureInFlight = true
    try {
    if (captureProvider) {
      try {
        const bounds = await resolveBounds()
        const thumbSize = computeThumbnailSize(bounds.width, bounds.height, ctx.maxLongSide)
        await captureProvider.start({
          width: thumbSize.width,
          height: thumbSize.height,
          fps: ctx.fps,
          quality: ctx.quality,
        })
        const frame = await captureProvider.grab(ctx.quality)
        stats.framesCaptured += 1
        ctx.lastEncodeMs = now() - captureStartedAt
        await postCapturedFrame(ctx, t, frame.buffer, frame.width, frame.height, 'hidden-window')
        return
      } catch (err) {
        logLine(logger, `[desktop-mirror] 隐藏采集窗不可用，回退主进程采集：${String((err as Error)?.message || err).slice(0, 160)}`)
        captureProvider = null
      }
    }
    const capturer = await resolveCapturer()
    if (!capturer) {
      await reportCaptureError(
        ctx,
        'DESKTOP_UNAVAILABLE',
        '桌面采集不可用（desktopCapturer 未就绪）：请在桌面端主进程运行该功能，而非独立脚本',
      )
      return
    }
    const bounds = await resolveBounds()
    const thumbSize = computeThumbnailSize(bounds.width, bounds.height, ctx.maxLongSide)
    if (thumbSize.width <= 0 || thumbSize.height <= 0) {
      await reportCaptureError(
        ctx,
        'DESKTOP_UNAVAILABLE',
        '读不到主显示器尺寸：请确认电脑处于图形桌面会话（未锁屏/未注销）后重启桌面端重试',
      )
      return
    }
    let sources: DesktopCapturerSource[] = []
    try {
      sources = await capturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: thumbSize.width, height: thumbSize.height },
      })
    } catch (err) {
      await reportCaptureError(
        ctx,
        'DESKTOP_UNAVAILABLE',
        `桌面采集失败（${String((err as Error)?.message || err).slice(0, 120)}）：请确认桌面会话可访问屏幕后重试`,
      )
      return
    }
    const source = Array.isArray(sources)
      ? sources.find((s) => s && s.thumbnail && typeof s.thumbnail.toJPEG === 'function')
      : null
    if (!source || !source.thumbnail || typeof source.thumbnail.toJPEG !== 'function') {
      await reportCaptureError(
        ctx,
        'DESKTOP_UNAVAILABLE',
        '没有可用屏幕源（desktopCapturer 返回空）：请确认桌面会话未锁屏，且系统允许屏幕录制后重试',
      )
      return
    }
    let jpeg: Buffer
    try {
      const raw = source.thumbnail.toJPEG(ctx.quality)
      jpeg = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    } catch (err) {
      await reportCaptureError(
        ctx,
        'DESKTOP_UNAVAILABLE',
        `桌面帧编码失败（${String((err as Error)?.message || err).slice(0, 120)}）：请降低分辨率或质量参数后重试`,
      )
      return
    }
    stats.framesCaptured += 1
    ctx.lastEncodeMs = now() - captureStartedAt
    let width = thumbSize.width
    let height = thumbSize.height
    try {
      const size = source.thumbnail.getSize?.()
      if (size && Number(size.width) > 0 && Number(size.height) > 0) {
        width = Math.round(Number(size.width))
        height = Math.round(Number(size.height))
      }
    } catch { /* size hint is optional */ }
    await postCapturedFrame(ctx, t, jpeg, width, height, 'main')
    } finally {
      ctx.captureInFlight = false
    }
  }

  async function ackInput(ctx: LocalSession, seq: number, payload: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await admin.ackInput({ session_id: ctx.sessionId, seq, ...payload })
      if (res && res.ok === true) {
        stats.inputsAcked += 1
        return true
      }
      stats.inputsAckFailed += 1
      return false
    } catch {
      stats.inputsAckFailed += 1
      return false
    }
  }

  async function processInput(
    ctx: LocalSession,
    item: Record<string, unknown>,
    bounds: DesktopScreenBounds,
    t: number,
  ): Promise<{ seq: number; ok: boolean; code?: string; message?: string; cursor?: { x: number; y: number } }> {
    const seq = Number(item.seq)
    if (!Number.isFinite(seq) || seq <= 0) return { seq: 0, ok: false, code: 'CONTROL_BAD_INPUT' }
    const normalized = normalizeDesktopInput(item, bounds)
    if (!normalized) {
      ctx.inputsFailed += 1
      stats.inputsFailed += 1
      return {
        seq: Math.floor(seq),
        ok: false,
        code: 'CONTROL_BAD_INPUT',
        message: '输入事件字段无效（坐标需归一化 0..1，文本不得超过 2048 字符）：请重新操作',
      }
    }
    let result: DesktopInjectResult
    try {
      const raw = await injectInput(normalized)
      if (raw === true || raw === undefined || raw === null) result = { ok: true }
      else if (raw === false) result = { ok: false, code: 'inject_failed', message: '桌面键鼠注入失败：请确认桌面会话可接收输入后重试' }
      else if (typeof raw === 'object') result = raw as DesktopInjectResult
      else result = { ok: false, code: 'inject_failed', message: '桌面键鼠注入失败：请确认桌面会话可接收输入后重试' }
    } catch (err) {
      result = {
        ok: false,
        code: 'inject_failed',
        message: `桌面键鼠注入异常（${String((err as Error)?.message || err).slice(0, 120)}）：请确认桌面会话未锁屏后重试`,
      }
    }
    ctx.lastInputAt = t
    if (result.ok) {
      ctx.inputsInjected += 1
      stats.inputsInjected += 1
    } else {
      ctx.inputsFailed += 1
      stats.inputsFailed += 1
      setError(result.code || 'inject_failed', result.message || '桌面键鼠注入失败')
    }
    // Input text is never logged; only kind/seq/ok.
    logLine(logger, `[desktop-mirror] 输入 ${normalized.kind} seq=${Math.floor(seq)} -> ${result.ok ? '已注入' : (result.code || '失败')}`)
    safeEvent({
      type: 'desktop-mirror:input-injected',
      sessionId: ctx.sessionId,
      seq: Math.floor(seq),
      kind: normalized.kind,
      ok: result.ok,
      code: result.ok ? undefined : (result.code || 'failed'),
    })
    return {
      seq: Math.floor(seq),
      ok: result.ok,
      ...(result.ok ? {} : { code: result.code || 'inject_failed', message: result.message || '桌面键鼠注入失败' }),
      ...(result.cursor ? { cursor: result.cursor } : {}),
    }
  }

  async function pollSessionInputs(ctx: LocalSession, t: number): Promise<void> {
    if (ctx.inputBusy || !localSessions.has(ctx.sessionId)) return
    ctx.inputBusy = true
    try {
      let pollRes: DesktopAdminRequestResult
      try {
        pollRes = await admin.inputs(ctx.sessionId, ctx.lastInputConsumedSeq)
      } catch (err) {
        stats.inputPollErrors += 1
        setError('admin_unreachable', `读取桌面输入队列失败（${String((err as Error)?.message || err).slice(0, 120)}）：请确认电脑端设备链路服务已启动`)
        return
      }
      if (!pollRes || pollRes.ok !== true) {
        const code = String(pollRes?.code || 'admin_error')
        if (code === 'INVALID_STATE' || code === 'NOT_FOUND') {
          setError(code, String(pollRes?.error || pollRes?.message || '桌面镜像会话已结束'))
          endLocalSession(ctx.sessionId, code.toLowerCase())
          return
        }
        stats.inputPollErrors += 1
        setError(code, String(pollRes?.error || pollRes?.message || '读取桌面输入队列失败：请稍后重试'))
        return
      }
      ctx.pendingInputs = Math.max(0, Number(pollRes.pending) || 0)
      const items = Array.isArray(pollRes.inputs)
        ? (pollRes.inputs as Record<string, unknown>[]).slice().sort((a, b) => Number(a.seq) - Number(b.seq))
        : []
      if (items.length === 0) return
      stats.inputBatches += 1
      const bounds = await resolveBounds()
      let lastSuccessSeq = 0
      let lastCursor: { x: number; y: number } | undefined
      const failures: Array<{ seq: number; code?: string; message?: string }> = []
      for (const item of items) {
        if (!localSessions.has(ctx.sessionId)) break
        const seq = Number(item.seq)
        if (!Number.isFinite(seq) || seq <= ctx.lastInputConsumedSeq) continue
        ctx.lastInputConsumedSeq = Math.floor(seq)
        const result = await processInput(ctx, item, bounds, t)
        if (result.ok) {
          lastSuccessSeq = Math.max(lastSuccessSeq, result.seq)
          if (result.cursor) lastCursor = result.cursor
        } else if (result.seq > 0) {
          failures.push(result)
        }
      }
      for (const failure of failures) {
        await ackInput(ctx, failure.seq, {
          ok: false,
          code: failure.code || 'inject_failed',
          message: failure.message || '桌面键鼠注入失败',
        })
      }
      if (lastSuccessSeq > 0) {
        await ackInput(ctx, lastSuccessSeq, {
          ok: true,
          last_applied_seq: lastSuccessSeq,
          ...(lastCursor ? { cursor_x: lastCursor.x, cursor_y: lastCursor.y } : {}),
        })
      }
    } finally {
      ctx.inputBusy = false
    }
  }

  async function pollInputs(): Promise<void> {
    if (inputInFlight || closed) return
    inputInFlight = true
    try {
      const t = now()
      for (const ctx of Array.from(localSessions.values())) {
        if (closed) break
        await pollSessionInputs(ctx, t)
      }
    } finally {
      inputInFlight = false
    }
  }

  async function captureDue(): Promise<void> {
    if (captureInFlight || closed) return
    captureInFlight = true
    try {
      const t = now()
      for (const ctx of Array.from(localSessions.values())) {
        if (closed) break
        if (ctx.captureInFlight) continue
        if (ctx.inputBusy || ctx.pendingInputs > 0) {
          stats.framesDropped += 1
          continue
        }
        if (ctx.nextCaptureAt === 0 || t >= ctx.nextCaptureAt) {
          ctx.nextCaptureAt = t + captureIntervalMs(ctx)
          await captureAndPost(ctx, t)
        }
      }
    } finally {
      captureInFlight = false
    }
  }

  function buildStatus(): DesktopMirrorStatus {
    const list = Array.from(localSessions.values()).map((ctx) => ({
      sessionId: ctx.sessionId,
      deviceId: ctx.deviceId,
      state: 'active',
      seq: ctx.seq,
      framesSent: ctx.framesSent,
      lastFrameAt: ctx.lastFrameAt || null,
      lastInputAt: ctx.lastInputAt || null,
      inputsInjected: ctx.inputsInjected,
      inputsFailed: ctx.inputsFailed,
      lastCaptureError: ctx.lastCaptureError,
      fps: ctx.fps,
      quality: ctx.quality,
      maxLongSide: ctx.maxLongSide,
      lastEncodeMs: ctx.lastEncodeMs,
      lastPostMs: ctx.lastPostMs,
    }))
    return {
      ok: lastError === null,
      running,
      closed,
      sessionId: list[0]?.sessionId || null,
      sessionIds: list.map((s) => s.sessionId),
      capturing: list.length > 0,
      state: list.length > 0 ? 'capturing' : lastBackendState,
      lastError: lastError ? { ...lastError } : null,
      lastStatusAt,
      stats: { ...stats },
      sessions: list,
    }
  }

  async function refreshStatus(): Promise<void> {
    if (statusInFlight || closed) return
    statusInFlight = true
    try {
      stats.polls += 1
      let statusRes: DesktopAdminStatus
      try {
        statusRes = await admin.status()
      } catch (err) {
        stats.statusErrors += 1
        setError('admin_unreachable', `读取桌面投屏状态失败（${String((err as Error)?.message || err).slice(0, 120)}）：请确认电脑端设备链路服务已启动`)
        endAllLocalSessions('admin_unavailable')
        return
      }
      if (!statusRes || statusRes.ok !== true) {
        stats.statusErrors += 1
        const code = String(statusRes?.code || 'admin_error')
        setError(code, String(statusRes?.error || statusRes?.message || '读取桌面投屏状态失败：请确认电脑端设备链路服务已启动'))
        if (code === 'admin_unreachable' || code === 'admin_timeout' || code === 'admin_token_missing' || code === 'admin_connection_unavailable') {
          endAllLocalSessions('admin_unavailable')
        }
        return
      }
      const t = now()
      lastStatusAt = t
      lastBackendState = String(statusRes.state || '').trim().toLowerCase() || 'idle'
      if (statusRes.enabled === false) {
        setError(
          'DESKTOP_UNAVAILABLE',
          '电脑端桌面投屏未启用：请在电脑端开启桌面投屏开关并重启设备链路服务后重试',
        )
        endAllLocalSessions('feature_disabled')
        return
      }
      const sessionsList = Array.isArray(statusRes.sessions) ? statusRes.sessions : []
      const active = sessionsList.filter((s) => {
        const id = String(s?.session_id || s?.sessionId || '')
        if (!id) return false
        const state = sessionStateOf(s)
        return state === 'pending' || state === 'active'
      })
      const activeIds = new Set(active.map((s) => String(s.session_id || s.sessionId)))
      for (const id of Array.from(localSessions.keys())) {
        if (!activeIds.has(id)) endLocalSession(id, 'session_ended')
      }
      if (active.length > 0 && lastError && lastError.code === 'session_gone') lastError = null
      for (const meta of active) {
        const sessionId = String(meta.session_id || meta.sessionId)
        let ctx = localSessions.get(sessionId)
        if (!ctx) {
          ctx = createLocalSession(meta)
          localSessions.set(sessionId, ctx)
        } else {
          ctx.pendingInputs = Math.max(ctx.pendingInputs, Number(meta.pendingInputs ?? meta.pending_inputs) || 0)
          const serverSeq = Math.max(0, Number(meta.last_frame_seq ?? meta.lastFrameSeq ?? meta.seq ?? 0) || 0)
          if (serverSeq > ctx.seq) ctx.seq = serverSeq
        }
      }
    } catch (err) {
      stats.statusErrors += 1
      setError('controller_error', `桌面投屏轮询异常（${String((err as Error)?.message || err).slice(0, 160)}）：请稍后重试或重启桌面端`)
    } finally {
      statusInFlight = false
    }
  }

  async function pollOnce(): Promise<DesktopMirrorStatus> {
    if (closed) return buildStatus()
    if (inFlightPromise) return inFlightPromise
    const run = async (): Promise<DesktopMirrorStatus> => {
      await refreshStatus()
      await captureDue()
      await pollInputs()
      return buildStatus()
    }
    inFlightPromise = run().finally(() => { inFlightPromise = null })
    return inFlightPromise
  }

  function start(): DesktopMirrorStatus {
    if (closed) return buildStatus()
    if (!running) {
      running = true
      logLine(logger, `[desktop-mirror] 控制器已启动（状态 ${pollMs}ms / 输入 ${DESKTOP_MIRROR_INPUT_POLL_MS}ms）`)
    }
    if (autoTimers) {
      scheduleStatus()
      scheduleInputs()
      scheduleCapture()
    }
    void refreshStatus()
    return buildStatus()
  }

  async function stop(): Promise<DesktopMirrorStatus> {
    running = false
    clearTimers()
    const ids = Array.from(localSessions.keys())
    for (const sessionId of ids) {
      endLocalSession(sessionId, 'explicit_stop')
      try {
        await admin.stopSession({ session_id: sessionId, reason: 'desktop_stop' })
      } catch {
        /* admin may be gone; stop is best-effort */
      }
    }
    if (captureProvider) {
      await captureProvider.stop()
    }
    if (ownsPersistentInjector && persistentInjector) {
      await persistentInjector.dispose()
      persistentInjector = null
    }
    logLine(logger, '[desktop-mirror] 控制器已停止')
    return buildStatus()
  }

  async function dispose(): Promise<void> {
    if (closed) return
    await stop()
    if (captureProvider) {
      await captureProvider.dispose()
      captureProvider = null
    }
    closed = true
  }

  return {
    start,
    stop,
    pollOnce,
    status: buildStatus,
    dispose,
  }
}

/** Convenience entry for Electron main: create controller and start polling. */
export function startDeviceDesktopMirror(
  options: DesktopMirrorControllerOptions = {},
): DesktopMirrorController {
  const controller = createDeviceDesktopMirrorController(options)
  controller.start()
  return controller
}
