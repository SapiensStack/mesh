import ArtifactFields, { type Artifact } from '../components/ArtifactFields'
import { useEffect, useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'

type ExtraReplyField = {
  name: string
  description: string
  required?: boolean
}

type TaskOutput = {
  status: '进行中' | '成功' | '失败'
  detail: string
  artifacts?: Artifact[]
  [key: string]: unknown
}

type TaskInfo = {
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
  extraReplyFields:    ExtraReplyField[]
  revisionRequired:    boolean
  output:              TaskOutput | null
}

type Props = {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  embedded: boolean
}

export default function TaskSubmit({ theme, onToggleTheme, embedded }: Props) {
  const { instanceId, stepId } = useParams()
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const [info, setInfo] = useState<TaskInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [status, setStatus] = useState<'进行中' | '成功' | '失败'>('成功')
  const [detail, setDetail] = useState('')
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [revisionResponse, setRevisionResponse] = useState('')
  const [extraValues, setExtraValues] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [submitMessage, setSubmitMessage] = useState<string | null>(null)

  const apiBase = useMemo(() => {
    if (!instanceId || !stepId) return null
    return `/api/workflow/tasks/${encodeURIComponent(instanceId)}/${encodeURIComponent(stepId)}?token=${encodeURIComponent(token)}`
  }, [instanceId, stepId, token])

  useEffect(() => {
    if (!apiBase) return
    setLoading(true)
    setLoadError(null)
    fetch(apiBase)
      .then(res => res.json().then(body => {
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
        return body as TaskInfo
      }))
      .then(data => {
        setInfo(data)
        setArtifacts(data.output?.artifacts ?? [])
        if (data.output) {
          setStatus(data.output.status)
          setDetail(data.output.detail)
          setRevisionResponse(String(data.output.revisionResponse ?? ''))
          const values: Record<string, string> = {}
          for (const field of data.extraReplyFields ?? []) {
            const value = data.output[field.name]
            if (value !== undefined && value !== null) values[field.name] = String(value)
          }
          setExtraValues(values)
        } else {
          setRevisionResponse('')
          setExtraValues({})
        }
        setSubmitted(data.submitted)
      })
      .catch(err => setLoadError(err.message))
      .finally(() => setLoading(false))
  }, [apiBase])

  async function submit() {
    if (!apiBase || submitting || submitted || status === '失败') return
    setSubmitting(true)
    setSubmitError(null)
    setSubmitMessage(null)
    try {
      const res = await fetch(`${apiBase.replace(/\?/, '/submit?')}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ status, detail, revisionResponse, ...extraValues, artifacts }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      setSubmitMessage(body.message ?? '任务反馈已提交')
      if (status !== '进行中') {
        setSubmitted(true)
        setInfo(prev => prev ? { ...prev, submitted: true, status: 'completed', output: { status, detail, revisionResponse, ...extraValues, artifacts } } : prev)
      } else {
        setInfo(prev => prev ? { ...prev, status: 'running', output: { status, detail, revisionResponse, ...extraValues, artifacts } } : prev)
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const waiting = info?.status === 'dispatched' || info?.status === 'running'
  const disabled = submitted || submitting || !waiting
  const requiredExtrasReady = status === '进行中' || (info?.extraReplyFields ?? [])
    .filter(field => field.required)
    .every(field => extraValues[field.name]?.trim())
  const revisionReady = !info?.revisionRequired || status !== '成功' || revisionResponse.trim().length > 0
  const canSubmit = !disabled && status !== '失败' && detail.trim().length > 0 && requiredExtrasReady && revisionReady

  return (
    <div className="human-submit min-h-screen bg-base-100 text-base-content">
      {!embedded && (
      <header className="flex min-h-12 items-start gap-2 border-b border-base-300 bg-base-200 px-3 py-2 sm:items-center sm:px-4">
        <div className="flex-1 min-w-0 flex flex-wrap items-center gap-2">
          <span className="text-base-content/40 text-sm font-mono">WFE</span>
          <span className="text-base-content/20 text-sm">/</span>
          <span className="whitespace-nowrap text-sm font-medium">任务反馈</span>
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
            正在加载任务...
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
                      已完成
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-6 px-4 py-5 sm:px-6">
              {info.stepDescription && (
                <div className="rounded-md border border-base-300 bg-base-200/40 px-4 py-3">
                  <div className="mb-1 text-xs font-medium uppercase tracking-wide text-base-content/45">Task Step</div>
                  <p className="whitespace-pre-wrap text-sm leading-6 text-base-content/75">{info.stepDescription}</p>
                </div>
              )}

              <div className="space-y-2">
                <label className="block text-sm font-medium text-base-content">任务状态</label>
                <div className="grid w-full grid-cols-3 overflow-hidden rounded-md border border-base-300 bg-base-200/50 sm:w-96">
                  {(['进行中', '成功', '失败'] as const).map(option => (
                    <label
                      key={option}
                      className={[
                        'flex h-10 cursor-pointer items-center justify-center border-l border-base-300 text-sm font-medium transition-colors first:border-l-0',
                        status === option
                          ? 'bg-primary text-primary-content'
                          : 'bg-base-100 text-base-content/70 hover:bg-base-200',
                        disabled ? 'cursor-not-allowed opacity-60 hover:bg-base-100' : '',
                      ].filter(Boolean).join(' ')}
                    >
                      <input
                        type="radio"
                        className="sr-only"
                        checked={status === option}
                        disabled={disabled || option === '失败'}
                        onChange={() => setStatus(option)}
                      />
                      {option === '失败' ? '失败（禁止提交）' : option}
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-4">
                  <label htmlFor="task-detail" className="block text-sm font-medium text-base-content">
                    输出内容
                  </label>
                  <span className={`text-xs ${detail.length > 1000 ? 'text-error' : 'text-base-content/50'}`}>{detail.length}/1000</span>
                </div>
                <textarea
                  id="task-detail"
                  className="min-h-48 w-full resize-y rounded-md border border-base-300 bg-base-100 px-3 py-2.5 text-sm leading-6 text-base-content shadow-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:bg-base-200 disabled:text-base-content/50"
                  value={detail}
                  disabled={disabled}
                  maxLength={1000}
                  placeholder="请输入本次任务输出、阶段进展或失败原因"
                  onChange={e => setDetail(e.target.value)}
                />
              </div>

              {info.revisionRequired && (
                <div className="space-y-2">
                  <label htmlFor="revision-response" className="block text-sm font-medium text-base-content">
                    整改结果
                    {status === '成功' && <span className="ml-1 text-error">*</span>}
                  </label>
                  <textarea
                    id="revision-response"
                    className="min-h-28 w-full rounded-md border border-base-300 bg-base-100 px-3 py-2 text-sm text-base-content shadow-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:bg-base-200 disabled:text-base-content/50"
                    value={revisionResponse}
                    disabled={disabled}
                    placeholder="逐项说明每条打回意见的处理动作与验证证据"
                    onChange={event => setRevisionResponse(event.target.value)}
                  />
                  <p className="text-xs leading-5 text-base-content/45">提交成功时必填；进行中可暂不填写。</p>
                </div>
              )}

              {info.extraReplyFields.length > 0 && (
                <div className="grid gap-4 sm:grid-cols-2">
                  {info.extraReplyFields.map(field => (
                    <div key={field.name} className="space-y-2">
                      <label htmlFor={`extra-${field.name}`} className="block text-sm font-medium text-base-content">
                        {field.name}
                        {field.required && status !== '进行中' && <span className="ml-1 text-error">*</span>}
                      </label>
                      <input
                        id={`extra-${field.name}`}
                        className="h-10 w-full rounded-md border border-base-300 bg-base-100 px-3 text-sm text-base-content shadow-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:bg-base-200 disabled:text-base-content/50"
                        value={extraValues[field.name] ?? ''}
                        disabled={disabled}
                        placeholder={field.description}
                        onChange={e => setExtraValues(prev => ({ ...prev, [field.name]: e.target.value }))}
                      />
                      <p className="text-xs leading-5 text-base-content/45">{field.description}</p>
                    </div>
                  ))}
                </div>
              )}

              <ArtifactFields value={artifacts} onChange={setArtifacts} disabled={disabled}
                              executionRound={info.executionRound} directory={info.artifactDirectory} />

              {submitError && (
                <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
                  {submitError}
                </div>
              )}
              {submitMessage && (
                <div className="rounded border border-success/30 bg-success/10 px-4 py-3 text-sm text-success">
                  {submitMessage}
                </div>
              )}

              <div className="flex flex-col-reverse gap-3 border-t border-base-300 pt-5 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs leading-5 text-base-content/45">
                  {info.status === 'paused'
                    ? '当前节点已暂停，旧任务反馈不可再提交；等待工作流重新派发后继续处理。'
                    : '提交“进行中”会保存阶段进展；仅提交“成功”会完成节点并继续流转。禁止提交“失败”，请改用“进行中”说明阻塞并向需求发起人求助。'}
                </p>
                <button
                  className="inline-flex h-11 w-full shrink-0 items-center justify-center rounded-md border border-primary bg-primary px-5 text-sm font-medium text-primary-content shadow-sm transition hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:border-base-300 disabled:bg-base-200 disabled:text-base-content/55 disabled:shadow-none sm:h-10 sm:w-auto sm:min-w-28"
                  disabled={!canSubmit}
                  onClick={submit}
                >
                  {submitting ? '提交中...' : submitted ? '已完成' : '提交反馈'}
                </button>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  )
}
