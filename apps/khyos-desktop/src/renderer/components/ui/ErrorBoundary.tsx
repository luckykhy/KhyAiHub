// khy-canary: Khy-20261102-322-BBGN6H0Q
import { Component, ReactNode } from 'react'
import { Icon } from './Icon'
import { isChunkLoadError } from './chunkLoadError'

interface Props {
  children: ReactNode
  fallback?: ReactNode
  section?: boolean
  onReset?: () => void
}

interface State {
  hasError: boolean
  error: Error | null
  errorInfo: React.ErrorInfo | null
  /** 这次失败是不是「懒加载分片取不到」（构建把旧文件名换掉了）。 */
  chunkLoadFailed: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, error: null, errorInfo: null, chunkLoadFailed: false }
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error, chunkLoadFailed: isChunkLoadError(error?.message ?? '') }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    this.setState({ errorInfo })
    console.error('[ErrorBoundary]', error, errorInfo)
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null, errorInfo: null, chunkLoadFailed: false })
    this.props.onReset?.()
  }

  handleReload = () => {
    window.location.reload()
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback
      }

      const isSection = this.props.section
      // 分片取不到时不能只给「重试此区域」：React.lazy 会拿同一个旧 URL 再取一次，
      // 必然再失败（用户点了三次按钮、三次都回到这张卡）。这里直接给重新加载，
      // 那一跳会重新读 index.html、拿到与磁盘一致的新哈希。
      const chunkFailed = this.state.chunkLoadFailed

      return (
        <div className={`flex flex-col items-center justify-center p-8 ${isSection ? 'rounded-xl border border-card-border bg-card shadow-elevated m-4' : 'h-full'}`}>
          <div className="text-center max-w-md">
            <span className="block mb-4 text-warning-text">
              <Icon name="warning" size={32} />
            </span>
            <h3 className="text-lg font-semibold text-foreground mb-2">
              {chunkFailed ? '界面资源需要重新加载' : isSection ? '这块界面出了点问题' : '应用界面出了点问题'}
            </h3>
            <p className="text-sm text-foreground-muted mb-4">
              {chunkFailed
                ? '应用在运行期间被重新构建过，界面正要加载的那块代码已经换成了新文件名，旧文件不在磁盘上了。重新加载界面即可恢复；如果反复出现，请完全退出应用再打开（旧进程可能还握着上一版）。'
                : isSection
                  ? '错误已经限制在当前区域，其他功能可以继续使用。你可以先重试这个区域；如果问题持续，再刷新应用。'
                  : '刚才的页面错误已经被拦住了，所以不会直接白屏。你可以先重试；如果问题持续，再刷新应用恢复界面。'
              }
            </p>

            {/* 错误详情 */}
            {this.state.error && (
              <details className="mb-4 text-left">
                <summary className="text-xs text-foreground-muted cursor-pointer hover:text-foreground">
                  查看组件堆栈
                </summary>
                <div className="mt-2 p-3 bg-input rounded-lg text-xs font-mono text-foreground-muted overflow-auto max-h-32">
                  <div className="text-destructive mb-1 break-all">{this.state.error.message}</div>
                  {this.state.errorInfo && (
                    <pre className="whitespace-pre-wrap">{this.state.errorInfo.componentStack}</pre>
                  )}
                </div>
              </details>
            )}

            <p className="text-xs text-foreground-muted mb-4">
              错误详情已记录到诊断日志里，方便继续排查。
            </p>

            <div className="flex items-center justify-center gap-3">
              {chunkFailed ? (
                <button
                  onClick={this.handleReload}
                  className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary-hover active:bg-primary-active transition-colors"
                >
                  重新加载界面
                </button>
              ) : (
                <>
                  <button
                    onClick={this.handleRetry}
                    className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary-hover active:bg-primary-active transition-colors"
                  >
                    {isSection ? '重试此区域' : '重试'}
                  </button>
                  {!isSection && (
                    <button
                      onClick={this.handleReload}
                      className="px-4 py-2 text-sm text-foreground-muted hover:text-foreground rounded-lg border border-card-border hover:bg-surface-hover transition-colors"
                    >
                      刷新应用
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}

export function ErrorBanner({ error, onRetry, onDismiss }: { error: string; onRetry?: () => void; onDismiss?: () => void }) {
  return (
    <div className="mx-4 my-2 p-4 bg-destructive/10 border border-destructive/20 rounded-xl animate-slide-down">
      <div className="flex items-start gap-3">
        <span className="text-destructive">
          <Icon name="error" size={18} />
        </span>
        <div className="flex-1">
          <div className="text-sm font-medium text-destructive mb-1">发生错误</div>
          <div className="text-sm text-foreground-muted">{error}</div>
        </div>
        <div className="flex items-center gap-2">
          {onRetry && (
            <button
              onClick={onRetry}
              className="px-3 py-1 text-xs font-medium text-destructive border border-destructive/30 rounded-lg hover:bg-destructive/10 transition-colors"
            >
              重试
            </button>
          )}
          {onDismiss && (
            <button
              onClick={onDismiss}
              className="p-1 text-foreground-muted hover:text-foreground rounded transition-colors"
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
