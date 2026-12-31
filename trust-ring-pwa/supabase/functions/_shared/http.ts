/**
 * 云函数公共工具（platform-supabase assets）
 *
 * 落位：supabase/functions/_shared/http.ts；函数里用相对路径引用：
 *   import { HttpError, json, readJson, toErrorResponse } from '../_shared/http.ts'
 *
 * 平台部署时会把这个目录随函数一起打包，相对路径导入会被自动重写——
 * 这套写法与平台模板一致（不引入额外依赖，只用 Web 标准 API）。
 */

/** 业务错误：带状态码，交给 toErrorResponse 统一输出。
 *  detail 用于把排障字段（上游状态码 / 上游错误码 / request_id 等）原样透出给客户端，
 *  与面向用户的一句话 error 分开——前端只展示 error，诊断信息按需读取。 */
export class HttpError extends Error {
  readonly status: number
  readonly detail?: Record<string, unknown>

  constructor(message: string, status: number, detail?: Record<string, unknown>) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.detail = detail
  }
}

/** 统一 JSON 响应（错误约定：{ "error": "一句可读的话" }） */
export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** 解析 JSON 请求体；非法 JSON 视为客户端错误（400） */
export async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T
  } catch {
    throw new HttpError('请求体不是合法 JSON', 400)
  }
}

/** 把抛出的错误转成统一响应：HttpError 用自带状态码，其余按 500。
 *  HttpError 带 detail 时把它合并进响应体（`error` 仍是面向用户的那句话）。 */
export function toErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) return json({ ...(err.detail ?? {}), error: err.message }, err.status)
  const message = err instanceof Error ? err.message : String(err)
  return json({ error: message }, 500)
}
