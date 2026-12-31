/** 安全计算四则运算（不执行 eval / new Function），供聊天与控制台共用 */
export function evaluateMath(input: string): number | null {
  const expr = input
    .replace(/[×xX]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '')
  if (!expr || !/^[0-9+\-*/().]+$/.test(expr)) return null

  let pos = 0
  const peek = (): string => expr[pos] ?? ''
  const take = (): string => expr[pos++] ?? ''

  function parseNumber(): number {
    if (peek() === '-') {
      pos += 1
      return -parseNumber()
    }
    if (peek() === '+') {
      pos += 1
      return parseNumber()
    }
    if (peek() === '(') {
      pos += 1
      const value = parseExpression()
      if (peek() !== ')') throw new Error('missing )')
      pos += 1
      return value
    }
    const start = pos
    while (/[0-9.]/.test(peek())) pos += 1
    if (start === pos) throw new Error('number expected')
    const value = Number(expr.slice(start, pos))
    if (!Number.isFinite(value)) throw new Error('invalid number')
    return value
  }

  function parseTerm(): number {
    let value = parseNumber()
    while (peek() === '*' || peek() === '/') {
      const op = take()
      const right = parseNumber()
      if (op === '/') {
        if (right === 0) throw new Error('divide by zero')
        value /= right
      } else {
        value *= right
      }
    }
    return value
  }

  function parseExpression(): number {
    let value = parseTerm()
    while (peek() === '+' || peek() === '-') {
      const op = take()
      const right = parseTerm()
      value = op === '+' ? value + right : value - right
    }
    return value
  }

  try {
    const value = parseExpression()
    if (pos !== expr.length || !Number.isFinite(value)) return null
    return Math.round(value * 1e10) / 1e10
  } catch {
    return null
  }
}

/** 从一句话里提取算式并计算；仅接受纯算式或带「算/等于」的简单问句 */
export function solveMathFromText(text: string): { expression: string; result: number } | null {
  const cleaned = text.trim().replace(/^帮我算|^计算|^算一下|等于多少|等于几|是多少|等于|=+$/g, '').trim()
  if (!/[0-9]/.test(cleaned) || !/[+\-*/×÷xX]/.test(cleaned)) return null
  if (!/^[0-9+\-*/().\s×÷xX（）]+$/.test(cleaned)) return null
  const result = evaluateMath(cleaned)
  if (result === null) return null
  return { expression: cleaned, result }
}
