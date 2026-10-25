import { useState } from 'react'
import { Icon } from '../ui/Icon'
import { useCodeDisplaySettings } from './useCodeDisplaySettings'
import { parseMarkdown } from './markdown/parser'
import type { Block, Inline } from './markdown/parser'

interface MarkdownRendererProps {
  content: string
  isStreaming?: boolean
  // 附加在消息体根节点上的类。用于消息区按角色给正文加底板（用户轮轻底板），
  // 不新增 DOM 节点。
  className?: string
}

/* ── 代码块 ──────────────────────────────────────────────────────────────── */

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false)
  const { highlight, lineNumbers } = useCodeDisplaySettings()

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  // 高亮关闭时输出纯文本行；开启时输出着色后的行内容。行容器 div 统一在
  // 渲染处生成，保证「有行号 / 无行号」两条路的行高完全一致。
  const lines: React.ReactNode[] = highlight
    ? highlightCode(code, language)
    : code.split('\n')

  return (
    <div className="my-3 rounded-xl overflow-hidden border border-card-border">
      {/* 代码块头部 */}
      <div className="flex items-center justify-between px-4 py-2 bg-card border-b border-card-border">
        <span className="text-xs font-medium text-foreground-muted">{language || '代码'}</span>
        <button
          onClick={handleCopy}
          className="px-2.5 py-1 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors flex items-center gap-1.5"
        >
          <Icon name={copied ? 'check' : 'copy'} size={12} />
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      {/* 代码内容 */}
      <div className="bg-terminal-bg p-4 overflow-x-auto">
        {lineNumbers ? (
          // 行号槽：与代码同基线的两列 flex，行号列不参与横向滚动内容的宽度
          <div className="flex text-sm font-mono leading-relaxed">
            <div className="select-none text-terminal-bright-black text-right pr-3 shrink-0">
              {lines.map((_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>
            <pre className="whitespace-pre font-mono text-terminal-fg grow min-w-0">
              <code>
                {lines.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </code>
            </pre>
          </div>
        ) : (
          <pre className="text-sm font-mono text-terminal-fg leading-relaxed whitespace-pre">
            <code>
              {lines.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </code>
          </pre>
        )}
      </div>
    </div>
  )
}

/**
 * 轻量语法高亮：按行返回**行内容**（不含行容器 div —— 行容器由 CodeBlock
 * 统一渲染，行号槽才能与代码行逐行对齐）。
 * 覆盖 ts/js、python、bash 三类；其余语言原样返回。
 */
function highlightCode(code: string, language: string): React.ReactNode[] {
  const lang = language.toLowerCase()
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx' || lang === 'ts' || lang === 'js') {
    return highlightTS(code)
  }
  if (lang === 'python' || lang === 'py') {
    return highlightPython(code)
  }
  if (lang === 'bash' || lang === 'shell' || lang === 'sh' || lang === 'zsh' || lang === 'console') {
    return highlightBash(code)
  }
  return code.split('\n')
}

function highlightTS(code: string): React.ReactNode[] {
  const keywords = ['function', 'const', 'let', 'var', 'if', 'else', 'return', 'import', 'export', 'from', 'class', 'interface', 'type', 'extends', 'implements', 'new', 'async', 'await', 'try', 'catch', 'throw', 'for', 'while', 'switch', 'case', 'break', 'continue', 'default', 'typeof', 'instanceof', 'in', 'of']
  const types = ['number', 'string', 'boolean', 'any', 'void', 'null', 'undefined', 'never', 'unknown', 'object', 'Array', 'Record', 'Promise']

  return code.split('\n').map((line) => {
    const parts: React.ReactNode[] = []
    let key = 0

    // 处理注释
    const commentIndex = line.indexOf('//')
    if (commentIndex >= 0) {
      const before = line.slice(0, commentIndex)
      const comment = line.slice(commentIndex)
      parts.push(<span key={key++}>{highlightTokens(before, keywords, types)}</span>)
      parts.push(<span key={key++} className="text-foreground-muted italic">{comment}</span>)
    } else {
      parts.push(highlightTokens(line, keywords, types))
    }

    return <>{parts}</>
  })
}

function highlightTokens(text: string, keywords: string[], types: string[]): React.ReactNode {
  const parts: React.ReactNode[] = []
  const regex = /(\s+)|("[^"]*"|'[^']*'|`[^`]*`)|(\b\d+\b)|(\b(?:function|const|let|var|if|else|return|import|export|from|class|interface|type|extends|implements|new|async|await|try|catch|throw|for|while|switch|case|break|continue|default|typeof|instanceof|in|of)\b)|(\b(?:number|string|boolean|any|void|null|undefined|never|unknown|object|Array|Record|Promise)\b)|([^\s"'`]+)/g

  let match
  let key = 0
  while ((match = regex.exec(text)) !== null) {
    const [full, space, string, number, keyword, type, other] = match
    if (space) {
      parts.push(<span key={key++}>{space}</span>)
    } else if (string) {
      parts.push(<span key={key++} className="text-green-400">{string}</span>)
    } else if (number) {
      parts.push(<span key={key++} className="text-yellow-400">{number}</span>)
    } else if (keyword) {
      parts.push(<span key={key++} className="text-fuchsia-400 font-medium">{keyword}</span>)
    } else if (type) {
      parts.push(<span key={key++} className="text-cyan-400">{type}</span>)
    } else if (other) {
      parts.push(<span key={key++}>{other}</span>)
    }
  }
  return <>{parts}</>
}

function highlightPython(code: string): React.ReactNode[] {
  const keywords = ['def', 'class', 'if', 'elif', 'else', 'for', 'while', 'return', 'import', 'from', 'as', 'try', 'except', 'finally', 'with', 'async', 'await', 'lambda', 'yield', 'raise', 'pass', 'break', 'continue', 'in', 'is', 'not', 'and', 'or', 'True', 'False', 'None', 'self']

  return code.split('\n').map((line) => {
    const parts: React.ReactNode[] = []
    let key = 0

    const commentIndex = line.indexOf('#')
    if (commentIndex >= 0) {
      const before = line.slice(0, commentIndex)
      const comment = line.slice(commentIndex)
      parts.push(<span key={key++}>{highlightPyTokens(before, keywords)}</span>)
      parts.push(<span key={key++} className="text-foreground-muted italic">{comment}</span>)
    } else {
      parts.push(highlightPyTokens(line, keywords))
    }

    return <>{parts}</>
  })
}

function highlightPyTokens(text: string, keywords: string[]): React.ReactNode {
  const parts: React.ReactNode[] = []
  const regex = /(\s+)|("[^"]*"|'[^']*')|(\b\d+\b)|(\b(?:def|class|if|elif|else|for|while|return|import|from|as|try|except|finally|with|async|await|lambda|yield|raise|pass|break|continue|in|is|not|and|or|True|False|None|self)\b)|([^\s"'`]+)/g

  let match
  let key = 0
  while ((match = regex.exec(text)) !== null) {
    const [full, space, string, number, keyword, other] = match
    if (space) {
      parts.push(<span key={key++}>{space}</span>)
    } else if (string) {
      parts.push(<span key={key++} className="text-green-400">{string}</span>)
    } else if (number) {
      parts.push(<span key={key++} className="text-yellow-400">{number}</span>)
    } else if (keyword) {
      parts.push(<span key={key++} className="text-fuchsia-400 font-medium">{keyword}</span>)
    } else if (other) {
      parts.push(<span key={key++}>{other}</span>)
    }
  }
  return <>{parts}</>
}

function highlightBash(code: string): React.ReactNode[] {
  return code.split('\n').map((line) => {
    if (line.startsWith('$')) {
      return <><span className="text-success">$</span>{line.slice(1)}</>
    }
    if (line.startsWith('#')) {
      return <span className="text-foreground-muted italic">{line}</span>
    }
    return line
  })
}

/* ── 行内渲染 ────────────────────────────────────────────────────────────── */

const SAFE_PROTOCOL = /^(https?:|mailto:|\/|#|\.\/|\.\.\/)/i

function safeHref(href: string): string | null {
  if (!href) return null
  // 判协议前先剥掉控制字符与零宽字符：浏览器解析 URL 时会先剥掉制表符/换行/回车，
  // 于是 `java\tscript:alert(1)` 在浏览器眼里就是 `javascript:alert(1)`；而协议正则
  // `/^[a-z][a-z0-9+.-]*:/` 会被中间的制表符打断 → 误判成「无协议」而放行。
  // 与 parser.ts 的 isSafeHref、web 端 views/Markdown.vue 是同一套规则（三处要一起改）。
  const normalized = href.replace(/[\u0000-\u001f\u200b-\u200f\u2028\u2029]/g, '')
  if (SAFE_PROTOCOL.test(normalized)) return href
  // 相对路径（无协议、无冒号）视为站内链接
  if (!/^[a-z][a-z0-9+.-]*:/i.test(normalized)) return href
  return null
}

function renderInline(nodes: Inline[], keyPrefix = 'i'): React.ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`
    switch (node.type) {
      case 'text':
        return <span key={key}>{node.value}</span>
      case 'code':
        // 行内代码是非交互文本：用中性表面，不占品牌色（链接才是 brand）
        return (
          <code key={key} className="px-1.5 py-0.5 rounded-md font-mono text-foreground/90 bg-surface border border-border/50">
            {node.value}
          </code>
        )
      case 'strong':
        return <strong key={key} className="font-semibold text-foreground">{renderInline(node.children, key)}</strong>
      case 'em':
        return <em key={key} className="italic">{renderInline(node.children, key)}</em>
      case 'del':
        return <del key={key} className="text-foreground-muted">{renderInline(node.children, key)}</del>
      case 'br':
        return <br key={key} />
      case 'image': {
        const src = safeHref(node.src)
        if (!src) return <span key={key}>{node.alt}</span>
        return (
          <img
            key={key}
            src={src}
            alt={node.alt}
            className="inline-block max-w-full rounded-lg border border-border my-1"
          />
        )
      }
      case 'link': {
        const href = safeHref(node.href)
        const label = renderInline(node.children, key)
        if (!href) return <span key={key}>{label}</span>
        return (
          <a
            key={key}
            href={href}
            title={node.title}
            target="_blank"
            rel="noreferrer noopener"
            className="text-brand hover:underline underline-offset-2 transition-colors"
          >
            {label}
          </a>
        )
      }
    }
  })
}

/* ── 块级渲染 ────────────────────────────────────────────────────────────── */

const HEADING_CLASS: Record<number, string> = {
  1: 'text-xl font-bold text-foreground mt-4 mb-2',
  2: 'text-lg font-semibold text-foreground mt-4 mb-2',
  3: 'text-base font-semibold text-foreground mt-4 mb-2',
  4: 'text-sm font-semibold text-foreground mt-3 mb-1.5',
  5: 'text-sm font-semibold text-foreground/90 mt-3 mb-1.5',
  6: 'text-xs font-semibold text-foreground/80 mt-3 mb-1.5 uppercase tracking-wide',
}

const ALIGN_CLASS: Record<string, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
}

function renderBlock(block: Block, key: string, compact = false): React.ReactNode {
  switch (block.type) {
    case 'paragraph':
      return (
        <p key={key} className={compact ? 'leading-relaxed' : 'leading-relaxed mb-2'}>
          {renderInline(block.inline, key)}
        </p>
      )

    case 'heading': {
      const Tag = `h${block.depth}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag key={key} className={HEADING_CLASS[block.depth]}>
          {renderInline(block.inline, key)}
        </Tag>
      )
    }

    case 'code':
      return <CodeBlock key={key} code={block.value} language={block.lang} />

    case 'hr':
      return <hr key={key} className="my-4 border-t border-border" />

    case 'quote':
      return (
        <blockquote key={key} className="border-l-2 border-brand/40 pl-3 text-foreground/70 my-2">
          {block.children.map((child, i) => renderBlock(child, `${key}-${i}`))}
        </blockquote>
      )

    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul'
      return (
        <ListTag
          key={key}
          className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1 my-2 marker:text-foreground-subtle`}
          start={block.ordered && block.start !== 1 ? block.start : undefined}
        >
          {block.items.map((item, i) => (
            <li key={`${key}-${i}`} className="leading-relaxed">
              {item.blocks.length === 1 && item.blocks[0].type === 'paragraph'
                ? renderInline(item.blocks[0].inline, `${key}-${i}`)
                : item.blocks.map((child, j) => renderBlock(child, `${key}-${i}-${j}`, true))}
            </li>
          ))}
        </ListTag>
      )
    }

    case 'table':
      return (
        <div key={key} className="my-3 overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr>
                {block.header.map((cell, i) => (
                  <th
                    key={i}
                    className={`bg-surface text-foreground/80 font-medium px-3 py-2 border-b border-border ${ALIGN_CLASS[block.align[i] ?? ''] ?? 'text-left'}`}
                  >
                    {renderInline(cell, `${key}-h${i}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td
                      key={c}
                      className={`px-3 py-2 border-b border-border/50 text-foreground/85 ${ALIGN_CLASS[block.align[c] ?? ''] ?? 'text-left'}`}
                    >
                      {renderInline(cell, `${key}-${r}-${c}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

export function MarkdownRenderer({ content, isStreaming, className = '' }: MarkdownRendererProps) {
  const blocks = parseMarkdown(content)
  const cls = className ? `message-body text-foreground ${className}` : 'message-body text-foreground'

  return (
    <div className={cls}>
      {blocks.map((block, i) => renderBlock(block, `b${i}`))}
      {isStreaming && (
        <span className="inline-block w-2.5 h-5 bg-brand animate-pulse ml-0.5 align-text-bottom rounded-sm" />
      )}
    </div>
  )
}
