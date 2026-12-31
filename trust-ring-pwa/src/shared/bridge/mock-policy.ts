/**
 * mock 宿主上**额外声明不可用**的能力：`isNativeApiAvailable()` 在 mock 下除查 `canIUse` 能力表外，
 * 命中本名单一律返回 false（这些接口本就不在 `KNOWN_APIS` 白名单里）。
 *
 * 与 `mock.ts` 的 `SIMULATED_APIS` 的区别：那边是「有写死的假数据」，这边是「根本没有任何实现」。
 * 依赖只有真实壳才有的资源（如本机回环监听），预览里返回 true 会让业务冲进 invoke 拿到
 * `mock not implemented` 裸错；返回 false 业务才能走自己的降级提示。
 *
 * 单独成文件而不是放进 `mock.ts`：`mock.ts` 会静态引用 `capsule/manifest.json`，而它只在
 * 浏览器预览（dynamic import）里加载；PWA / native 构建里没有这个文件，`index.ts` 若直接
 * 引用 `mock.ts` 会把 PWA 构建打挂（实测 pwa-fixtures）。本文件不依赖任何 JSON，可安全静态引用。
 * 清单只此一份，`mock.ts` 转导出保持「mock 侧维护」的唯一入口。
 */
export const UNAVAILABLE_IN_MOCK_APIS: ReadonlySet<string> = new Set([
  'startOAuthLoopback', // 需要真实壳在本机开端口
  'armOAuthLoopback',
  'takeOAuthLoopbackResult',
  'stopOAuthLoopback',
])