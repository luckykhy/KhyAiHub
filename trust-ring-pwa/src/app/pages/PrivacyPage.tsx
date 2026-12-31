import { useSearchParams } from 'react-router-dom'

import bundle from '@/compliance/bundle.json'
import { MarkdownDoc } from '@/app/components/trust-ring/MarkdownDoc'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'

interface ComplianceDoc {
  id: string
  title: string
  markdown: string
}

interface ComplianceBundle {
  app_name: string
  effective_date: string
  documents: ComplianceDoc[]
}

const data = bundle as ComplianceBundle

export function PrivacyPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const currentId = searchParams.get('doc') ?? 'privacy_policy'
  const current = data.documents.find((doc) => doc.id === currentId) ?? data.documents[0]
  usePageTitle(current?.title ?? '隐私政策')

  return (
    <div className="page">
      <div className="flex gap-2 overflow-x-auto pb-2" role="tablist" aria-label="隐私文档">
        {data.documents.map((doc) => (
          <button
            key={doc.id}
            type="button"
            role="tab"
            aria-selected={doc.id === current?.id}
            onClick={() => setSearchParams({ doc: doc.id })}
            className={cn(
              'min-h-tap shrink-0 rounded-full border px-3 text-caption font-medium transition-colors',
              doc.id === current?.id
                ? 'border-primary bg-primary-soft text-primary'
                : 'border-border bg-surface text-muted-foreground',
            )}
          >
            {doc.title}
          </button>
        ))}
      </div>
      <p className="px-1 pb-2 text-caption text-muted-foreground">
        {data.app_name} · 生效日期 {data.effective_date}
      </p>
      <div className="rounded-md bg-surface p-4">
        {current ? <MarkdownDoc markdown={current.markdown} /> : null}
      </div>
    </div>
  )
}
