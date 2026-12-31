import type { ReactNode } from 'react'

import { cn } from '@/shared/lib/cn'

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split('**')
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <strong key={keyPrefix + 'b' + index} className="font-semibold text-foreground">
        {part}
      </strong>
    ) : (
      <span key={keyPrefix + 't' + index}>{part}</span>
    ),
  )
}

const TABLE_SEPARATOR = /^:?-{2,}:?$/
const UNORDERED_ITEM = /^[-*]\s+/
const ORDERED_ITEM = /^\d+[.、]\s*/

function isBlockStart(line: string): boolean {
  return (
    !line ||
    line.startsWith('#') ||
    line.startsWith('|') ||
    line.startsWith('---') ||
    UNORDERED_ITEM.test(line) ||
    ORDERED_ITEM.test(line)
  )
}

/** 把本地编译好的法务 Markdown 渲染成只读文本（不执行任何 HTML / 脚本） */
export function MarkdownDoc({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const nodes: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i].trim()
    if (!line) {
      i += 1
      continue
    }

    if (line.startsWith('|')) {
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
        if (!(cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR.test(cell)))) rows.push(cells)
        i += 1
      }
      if (rows.length > 0) {
        const [header, ...body] = rows
        nodes.push(
          <div key={`k${key++}`} className="my-3 overflow-x-auto rounded-md border border-border">
            <table className={cn('w-full border-collapse text-caption', header.length >= 3 && 'min-w-[520px]')}>
              <thead className="bg-surface-muted">
                <tr>
                  {header.map((cell, index) => (
                    <th
                      key={index}
                      scope="col"
                      className={cn(
                        'border-b border-border px-3 py-2 text-left font-medium text-foreground',
                        header.length >= 3 ? 'whitespace-nowrap' : 'min-w-[96px]',
                      )}
                    >
                      {renderInline(cell, `h${index}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map((row, rowIndex) => (
                  <tr key={rowIndex} className="border-b border-hairline border-border last:border-b-0">
                    {row.map((cell, cellIndex) => (
                      <td
                        key={cellIndex}
                        className={cn(
                          'px-3 py-2 align-top text-foreground',
                          header.length < 3 && cellIndex === 0 && 'min-w-[96px]',
                        )}
                      >
                        {renderInline(cell, `c${rowIndex}-${cellIndex}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )
        continue
      }
    }

    if (line.startsWith('# ')) {
      nodes.push(
        <h1 key={`k${key++}`} className="text-title font-semibold text-foreground">
          {renderInline(line.slice(2), 'h1')}
        </h1>,
      )
      i += 1
      continue
    }
    if (line.startsWith('## ')) {
      nodes.push(
        <h2 key={`k${key++}`} className="mt-4 text-title font-semibold text-foreground">
          {renderInline(line.slice(3), 'h2')}
        </h2>,
      )
      i += 1
      continue
    }
    if (line.startsWith('### ')) {
      nodes.push(
        <h3 key={`k${key++}`} className="mt-3 text-body font-medium text-foreground">
          {renderInline(line.slice(4), 'h3')}
        </h3>,
      )
      i += 1
      continue
    }
    if (line.startsWith('#### ')) {
      nodes.push(
        <h4 key={`k${key++}`} className="mt-3 text-body font-medium text-foreground">
          {renderInline(line.slice(5), 'h4')}
        </h4>,
      )
      i += 1
      continue
    }
    if (line === '---' || line === '***') {
      nodes.push(<hr key={`k${key++}`} className="my-3 border-border" />)
      i += 1
      continue
    }
    if (UNORDERED_ITEM.test(line)) {
      const items: string[] = []
      while (i < lines.length && UNORDERED_ITEM.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(UNORDERED_ITEM, ''))
        i += 1
      }
      nodes.push(
        <ul key={`k${key++}`} className="mt-2 list-disc space-y-1 pl-5 text-body text-foreground">
          {items.map((item, index) => (
            <li key={index}>{renderInline(item, `u${index}`)}</li>
          ))}
        </ul>,
      )
      continue
    }
    if (ORDERED_ITEM.test(line)) {
      const items: string[] = []
      while (i < lines.length && ORDERED_ITEM.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(ORDERED_ITEM, ''))
        i += 1
      }
      nodes.push(
        <ol key={`k${key++}`} className="mt-2 list-decimal space-y-1 pl-5 text-body text-foreground">
          {items.map((item, index) => (
            <li key={index}>{renderInline(item, `o${index}`)}</li>
          ))}
        </ol>,
      )
      continue
    }

    const paragraph: string[] = []
    while (i < lines.length && !isBlockStart(lines[i].trim())) {
      paragraph.push(lines[i].trim())
      i += 1
    }
    if (paragraph.length > 0) {
      nodes.push(
        <p key={`k${key++}`} className="mt-2 text-body text-foreground">
          {renderInline(paragraph.join(' '), `p${key}`)}
        </p>,
      )
    } else {
      i += 1
    }
  }

  return <div className="pb-4">{nodes}</div>
}
