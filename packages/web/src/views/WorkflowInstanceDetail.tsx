import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import WorkflowDag from '../components/WorkflowDag'
import StepDetail from '../components/StepDetail'
import MobilePreviewNav, { type PreviewPanel } from '../components/MobilePreviewNav'
import {
  canOperateInstance, formatInstanceTime, getInstance, getStepHistory, instanceStatusLabels,
  operateInstance, statusClasses, stepStatusLabels, type InstanceDetail, type StepState, type WorkflowViewer,
} from '../services/instanceApi'

type Props = { theme: 'dark' | 'light'; onToggleTheme: () => void; embedded: boolean; viewer: WorkflowViewer }

export default function WorkflowInstanceDetail({ theme, onToggleTheme, embedded, viewer }: Props) {
  const { instanceId = '' } = useParams()
  const [detail, setDetail] = useState<InstanceDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [mobilePanel, setMobilePanel] = useState<PreviewPanel>('graph')
  const [history, setHistory] = useState<StepState[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [operating, setOperating] = useState(false)
  const [operationError, setOperationError] = useState('')

  useEffect(() => { setSelectedStepId(null) }, [instanceId])
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    getInstance(instanceId, viewer.token)
      .then(data => { if (!cancelled) setDetail(data) })
      .catch(err => { if (!cancelled) setError(err.message) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [instanceId, viewer.token, revision])

  useEffect(() => {
    let cancelled = false
    setHistory([])
    setHistoryError('')
    if (!selectedStepId) return
    setHistoryLoading(true)
    getStepHistory(instanceId, selectedStepId, viewer.token)
      .then(data => { if (!cancelled) setHistory(data.history) })
      .catch(err => { if (!cancelled) setHistoryError(err.message) })
      .finally(() => { if (!cancelled) setHistoryLoading(false) })
    return () => { cancelled = true }
  }, [instanceId, selectedStepId, viewer.token, revision])

  const states = useMemo(() => {
    const latest: Record<string, StepState> = {}
    for (const state of detail?.stepStates ?? []) {
      if (!latest[state.step_id] || latest[state.step_id].execute_seq <= state.execute_seq) latest[state.step_id] = state
    }
    return latest
  }, [detail])
  const selectedStep = detail?.definition?.steps.find(step => step.id === selectedStepId)
  const selectedState = selectedStepId ? states[selectedStepId] : null

  async function togglePaused() {
    if (!detail) return
    setOperating(true)
    setOperationError('')
    try {
      await operateInstance(instanceId, detail.instance.status === 'paused' ? 'resume' : 'pause', viewer.token)
      setRevision(current => current + 1)
    } catch (err) {
      setOperationError(err instanceof Error ? err.message : String(err))
    } finally {
      setOperating(false)
    }
  }

  return <div className="wfe-viewport flex h-screen flex-col bg-base-100 text-base-content">
    <header className="navbar min-h-0 h-12 flex-shrink-0 gap-2 border-b border-base-300 bg-base-200 px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="text-sm font-mono text-base-content/40">WFE</span>
        <span className="text-sm text-base-content/20">/</span>
        <Link className="text-sm text-base-content/60 hover:text-primary" to="/instances">工作流执行</Link>
        <span className="text-sm text-base-content/20">/</span>
        <h1 className="text-sm font-medium shrink-0">执行详情</h1>
        {detail?.definition && <><span className="mx-1 text-base-content/20">·</span><span className="max-w-xs truncate text-sm text-base-content/80" title={detail.definition.name}>{detail.definition.name}</span></>}
      </div>
      <div className="flex flex-shrink-0 items-center gap-3">
      {detail && <span className={`badge badge-sm ${statusClasses[detail.instance.status]}`}>{instanceStatusLabels[detail.instance.status]}</span>}
      {detail && canOperateInstance(detail.instance, viewer) && ['running', 'paused'].includes(detail.instance.status) &&
        <button className="btn btn-sm btn-outline" disabled={operating || loading} onClick={togglePaused}>{detail.instance.status === 'paused' ? '继续' : '暂停'}</button>}
      <button className="btn btn-ghost btn-sm" disabled={loading} onClick={() => setRevision(current => current + 1)}>刷新</button>
      {!embedded && <button className="btn btn-ghost btn-sm btn-square" onClick={onToggleTheme}
        title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}>{theme === 'dark' ? '☀️' : '🌙'}</button>}
      </div>
    </header>
    <MobilePreviewNav value={mobilePanel} onChange={setMobilePanel} />
    {operationError && <div role="alert" className="alert alert-error">{operationError}</div>}
    {loading ? <div role="status" className="p-10 text-center">正在加载…</div>
      : error ? <div role="alert" className="alert alert-error m-4">{error}</div>
      : detail && <div className="wfe-preview-layout grid min-h-0 flex-1 grid-cols-[minmax(320px,55%)_1fr]" data-mobile-active={mobilePanel}>
        <section data-mobile-panel="graph" className="flex min-h-0 min-w-0 flex-col border-r border-base-300">
          <div className="border-b border-base-300 px-4 py-2 text-xs text-base-content/60 break-all">{detail.instance.instance_id}</div>
          <div className="min-h-0 flex-1">{detail.definition?.steps.length
            ? <WorkflowDag steps={detail.definition.steps} selectedStepId={selectedStepId} onSelectStep={stepId => {
                setSelectedStepId(stepId)
                if (stepId) setMobilePanel('details')
              }} stepStates={states} edgeStates={detail.edgeStates} />
            : <div className="p-10 text-center text-base-content/50">暂无节点数据</div>}</div>
        </section>
        <section data-mobile-panel="details" className="min-w-0 overflow-y-auto bg-base-100 p-4 space-y-4">
          {!selectedStepId ? <>
            <h2 className="font-bold">工作流总览</h2>
            <dl className="card bg-base-200 shadow-sm divide-y divide-base-300 text-sm">
              {[
                ['Instance ID', detail.instance.instance_id], ['Workflow ID', detail.instance.workflow_id],
                ['名称', detail.definition?.name ?? '—'], ['状态', instanceStatusLabels[detail.instance.status]],
                ['创建人', detail.instance.created_by], ['创建时间', formatInstanceTime(detail.instance.created_at)],
                ['更新时间', formatInstanceTime(detail.instance.updated_at)],
              ].map(([label, value]) => <div key={label} className="wfe-detail-row flex items-start px-4 py-2.5 gap-3"><dt className="text-xs text-base-content/40 w-24 shrink-0 mt-0.5">{label}</dt><dd className="min-w-0 font-mono text-base-content/80 break-all">{value}</dd></div>)}
            </dl><p className="text-sm text-base-content/50">点击流程图节点查看执行记录</p>
          </> : <>
            <button className="btn btn-ghost btn-xs" onClick={() => setSelectedStepId(null)}>← 返回总览</button>
            <h2 className="font-bold">{selectedStep?.name ?? selectedStepId}</h2>
            <div className="flex flex-wrap gap-3 items-center text-sm"><span className={`badge badge-sm ${statusClasses[selectedState?.status ?? 'pending']}`}>{stepStatusLabels[selectedState?.status ?? 'pending']}</span>
              {selectedState && <span>当前执行轮次 Seq #{selectedState.execute_seq}</span>}</div>
            {historyLoading ? <div role="status">正在加载执行历史…</div>
              : historyError ? <div role="alert" className="alert alert-error">{historyError}</div>
              : history.length === 0 ? <p className="text-sm text-base-content/50">暂无执行记录</p>
              : history.map(state => <article key={state.execute_seq} className="card bg-base-200 shadow-sm p-4 space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-xs"><span>Seq #{state.execute_seq}</span>
                  <span className={`badge badge-sm ${statusClasses[state.status]}`}>{stepStatusLabels[state.status]}</span><span>{formatInstanceTime(state.created_at)}</span></div>
                {state.output !== null && state.output !== undefined ? <details open><summary className="cursor-pointer text-sm">Output</summary><pre className="mt-2 rounded bg-base-100 p-3 text-xs whitespace-pre-wrap break-all">{JSON.stringify(state.output, null, 2)}</pre></details> : <p className="text-xs text-base-content/50">无 output</p>}
                {state.inject_input && Object.keys(state.inject_input).length > 0 && <><h3 className="text-xs">Inject Input</h3><pre className="rounded bg-base-100 p-3 text-xs whitespace-pre-wrap break-all">{JSON.stringify(state.inject_input, null, 2)}</pre></>}
              </article>)}
            {selectedStep && <details><summary className="cursor-pointer text-sm">节点配置</summary><StepDetail step={selectedStep} /></details>}
          </>}
        </section>
      </div>}
  </div>
}
