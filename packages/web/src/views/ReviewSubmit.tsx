import ArtifactFields, { type Artifact } from '../components/ArtifactFields'
import { useEffect, useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'

type ReviewInfo = {
  instanceId:          string
  stepId:              string
  workflowName:        string
  workflowDescription: string
  stepName:            string
  stepDescription:     string
  executionRound:      number
  artifactDirectory:   string
  status:              string
  submitted:           boolean
  output:              { asExpected: '是' | '否'; detail: string; artifacts?: Artifact[] } | null
}

type Props = {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  embedded: boolean
}

/**
 * 真人 review 审批表单页面。
 *
 * 调用场景：
 * - 用户打开 `/web/reviews/:instanceId/:stepId?token=...` 时由前端 router 渲染。
 *
 * 注意：
 * - instanceId、stepId 来自路由，token 来自 query，最终权限仍由后端校验；
 * - 已提交或非等待状态时表单会禁用，避免用户误以为可以覆盖结果。
 */
export default function ReviewSubmit({ theme, onToggleTheme, embedded }: Props) {
  const { instanceId, stepId } = useParams()
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const [info, setInfo] = useState<ReviewInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [asExpected, setAsExpected] = useState<'是' | '否'>('是')
  const [detail, setDetail] = useState('')
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)

  const apiBase = useMemo(() => {
    if (!instanceId || !stepId) return null
    // 路由只表达页面资源；token 作为审批凭证继续放在 query 中。
    return `/api/workflow/reviews/${encodeURIComponent(instanceId)}/${encodeURIComponent(stepId)}?token=${encodeURIComponent(token)}`
  }, [instanceId, stepId, token])

  useEffect(() => {
    if (!apiBase) return
    setLoading(true)
    setLoadError(null)
    fetch(apiBase)
      .then(res => res.json().then(body => {
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
        return body as ReviewInfo
      }))
      .then(data => {
        setInfo(data)
        setArtifacts(data.output?.artifacts ?? [])
        if (data.output) {
          setAsExpected(data.output.asExpected)
          setDetail(data.output.detail)
        }
        setSubmitted(data.submitted)
      })
      .catch(err => setLoadError(err.message))
      .finally(() => setLoading(false))
  }, [apiBase])

  /**
   * 提交当前审批意见。
   *
   * 调用场景：
   * - 用户点击表单提交按钮。
   *
   * 注意：
   * - 防重复点击由 submitted/submitting 状态和后端节点状态双层控制。
   */
  async function submit() {
    if (!apiBase || submitted || submitting) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await fetch(`${apiBase.replace(/\?/, '/submit?')}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ asExpected, detail, artifacts }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      setSubmitted(true)
      setInfo(prev => prev ? { ...prev, submitted: true, status: 'completed', output: { asExpected, detail, artifacts } } : prev)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const waiting = info?.status === 'dispatched' || info?.status === 'running'
  const disabled = submitted || submitting || !waiting
  const canSubmit = !disabled && detail.trim().length > 0

  return (
    <div className="human-submit min-h-screen bg-base-100 text-base-content">
      {!embedded && (
      <header className="flex min-h-12 items-start gap-2 border-b border-base-300 bg-base-200 px-3 py-2 sm:items-center sm:px-4">
        <div className="flex-1 min-w-0 flex flex-wrap items-center gap-2">
          <span className="text-base-content/40 text-sm font-mono">WFE</span>
          <span className="text-base-content/20 text-sm">/</span>
          <span className="whitespace-nowrap text-sm font-medium">审批意见</span>
          {info && <span className="human-submit-id font-mono text-xs text-base-content/60">{info.instanceId}/{info.stepId}</span>}
        </div>
        <button onClick={onToggleTheme} className="btn btn-ghost btn-sm btn-square shrink-0" title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}>
          {theme === 'dark' ? '☀️' : '🌙'}
        </button>
      </header>
      )}

      <main className="mx-auto w-full max-w-7xl px-3 py-4 sm:px-6 sm:py-6 lg:px-8">
        {loading && (
          <div className="rounded border border-info/30 bg-info/10 px-4 py-3 text-sm text-info">
            正在加载审批任务...
          </div>
        )}
        {loadError && (
          <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
            {loadError}
          </div>
        )}

        {info && !loading && !loadError && (
          <section className="overflow-hidden rounded-lg border border-base-300 bg-base-100 shadow-sm">
            <div className="border-b border-base-300 bg-base-200/70 px-4 py-4 sm:px-6">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm text-base-content/55">{info.workflowName}</div>
                  <h1 className="text-xl font-semibold leading-7 text-base-content sm:text-2xl">{info.stepName}</h1>
                  {info.workflowDescription && (
                    <p className="text-sm leading-6 text-base-content/60">{info.workflowDescription}</p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
                  <span className="whitespace-nowrap rounded border border-base-300 bg-base-100 px-2.5 py-1 text-xs text-base-content/70">
                    状态：{info.status}
                  </span>
                  {submitted && (
                    <span className="whitespace-nowrap rounded bg-success px-2.5 py-1 text-xs font-medium text-success-content">
                      已提交
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-6 px-4 py-5 sm:px-6">
              {info.stepDescription && (
                <div className="rounded-md border border-base-300 bg-base-200/40 px-4 py-3">
                  <div className="mb-1 text-xs font-medium uppercase tracking-wide text-base-content/45">Review Step</div>
                  <p className="whitespace-pre-wrap text-sm leading-6 text-base-content/75">{info.stepDescription}</p>
                </div>
              )}

              <div className="space-y-2">
                <label className="block text-sm font-medium text-base-content">是否符合预期</label>
                <div className="grid w-full grid-cols-2 overflow-hidden rounded-md border border-base-300 bg-base-200/50 sm:w-64">
                  {(['是', '否'] as const).map(option => (
                    <label
                      key={option}
                      className={[
                        'flex h-10 cursor-pointer items-center justify-center gap-2 text-sm font-medium transition-colors',
                        option === '否' ? 'border-l border-base-300' : '',
                        asExpected === option
                          ? 'bg-primary text-primary-content'
                          : 'bg-base-100 text-base-content/70 hover:bg-base-200',
                        disabled ? 'cursor-not-allowed opacity-60 hover:bg-base-100' : '',
                      ].filter(Boolean).join(' ')}
                    >
                      <input
                        type="radio"
                        className="sr-only"
                        checked={asExpected === option}
                        disabled={disabled}
                        onChange={() => setAsExpected(option)}
                      />
                      {option}
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-4">
                  <label htmlFor="review-detail" className="block text-sm font-medium text-base-content">
                    审批意见
                  </label>
                  <span className={`text-xs ${detail.length > 1000 ? 'text-error' : 'text-base-content/50'}`}>{detail.length}/1000</span>
                </div>
                <textarea
                  id="review-detail"
                  className="min-h-48 w-full resize-y rounded-md border border-base-300 bg-base-100 px-3 py-2.5 text-sm leading-6 text-base-content shadow-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:bg-base-200 disabled:text-base-content/50"
                  value={detail}
                  disabled={disabled}
                  maxLength={1000}
                  placeholder="请输入本次 review 结论、问题说明或后续建议"
                  onChange={e => setDetail(e.target.value)}
                />
              </div>

              <ArtifactFields value={artifacts} onChange={setArtifacts} disabled={disabled}
                              executionRound={info.executionRound} directory={info.artifactDirectory} />

              {submitError && (
                <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
                  {submitError}
                </div>
              )}
              {submitted && (
                <div className="rounded border border-success/30 bg-success/10 px-4 py-3 text-sm text-success">
                  审批意见已提交。
                </div>
              )}

              <div className="flex flex-col-reverse gap-3 border-t border-base-300 pt-5 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs leading-5 text-base-content/45">
                  {info.status === 'paused'
                    ? '当前审批已暂停，旧审批入口不可再提交；等待工作流重新派发后继续处理。'
                    : '提交后将写入当前 review 节点，已完成的审批不可在此页面覆盖。'}
                </p>
                <button
                  className="inline-flex h-11 w-full shrink-0 items-center justify-center rounded-md border border-primary bg-primary px-5 text-sm font-medium text-primary-content shadow-sm transition hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:border-base-300 disabled:bg-base-200 disabled:text-base-content/55 disabled:shadow-none sm:h-10 sm:w-auto sm:min-w-28"
                  disabled={!canSubmit}
                  onClick={submit}
                >
                  {submitting ? '提交中...' : submitted ? '已提交' : '提交审批'}
                </button>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  )
}
