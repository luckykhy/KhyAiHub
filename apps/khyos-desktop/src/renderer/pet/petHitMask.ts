/**
 * petHitMask —— 「指针是不是真的压在角色身上」的像素级判定。
 *
 * 为什么需要它：桌宠窗默认整窗穿透（不然它会把 176×200 的桌面点击全吃掉）。
 * 穿透态下 Chromium 仍会把 mousemove 转发进来（`forward: true`），于是只有靠
 * 图像的 **alpha** 才能判断这一下是「摸到宠物」还是「点在空气上」。
 *
 * 做法：把立绘缩到 64×64 的离屏画布上读 alpha，命中时再向外扩一圈 ——
 * 172px 显示尺寸下 64 格的每格约 2.7px，不扩张的话细手臂（挥手时最细的地方）
 * 会有 1–2px 的死区，摸上去像没反应。
 */

export const HIT_MASK_SIZE = 64
/** 命中容差（掩码格数）。1 格 ≈ 显示尺寸的 2.7px。 */
export const HIT_MASK_DILATION = 1

export interface AlphaMask {
  size: number
  alpha: Uint8Array
}

/**
 * 从图片建掩码。任何一步失败都返回 null（调用方按「一直不穿透」处理：
 * 宁可让用户能摸到宠物，也不要让宠物变成不可点的图片）。
 */
export function buildAlphaMask(image: HTMLImageElement): AlphaMask | null {
  try {
    const size = HIT_MASK_SIZE
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return null
    context.clearRect(0, 0, size, size)
    context.drawImage(image, 0, 0, size, size)
    const { data } = context.getImageData(0, 0, size, size)
    const alpha = new Uint8Array(size * size)
    for (let i = 0; i < size * size; i++) alpha[i] = data[i * 4 + 3]
    return { size, alpha }
  } catch {
    return null
  }
}

/**
 * 归一化坐标（0–1）处是否压着角色。`threshold` 是 alpha 的下限：
 * 立绘边缘有一圈半透明羽化，8 以下基本是空。
 */
export function hitTest(mask: AlphaMask | null, u: number, v: number, threshold = 8): boolean {
  if (!mask) return true // 没掩码就别挡路：一律算命中，功能优先
  if (u < 0 || v < 0 || u > 1 || v > 1) return false
  const size = mask.size
  const cx = Math.min(size - 1, Math.max(0, Math.floor(u * size)))
  const cy = Math.min(size - 1, Math.max(0, Math.floor(v * size)))
  for (let dy = -HIT_MASK_DILATION; dy <= HIT_MASK_DILATION; dy++) {
    for (let dx = -HIT_MASK_DILATION; dx <= HIT_MASK_DILATION; dx++) {
      const x = cx + dx
      const y = cy + dy
      if (x < 0 || y < 0 || x >= size || y >= size) continue
      if (mask.alpha[y * size + x] > threshold) return true
    }
  }
  return false
}

/** 视口坐标 → 角色包围盒内的归一化坐标。 */
export function toNormalized(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): { u: number; v: number } {
  const width = rect.width || 1
  const height = rect.height || 1
  return { u: (clientX - rect.left) / width, v: (clientY - rect.top) / height }
}
