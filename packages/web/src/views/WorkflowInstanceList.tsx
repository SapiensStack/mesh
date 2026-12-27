import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  canOperateInstance, formatInstanceTime, instanceStatusLabels, listInstances, operateInstance, statusClasses,
  type InstanceFilter, type InstanceList, type WorkflowInstance, type WorkflowViewer,
} from '../services/instanceApi'

type Props = { theme: 'dark' | 'light'; onToggleTheme: () => void; embedded: boolean; viewer: WorkflowViewer }
const initialFilter: InstanceFilter = { status: ['running', 'paused', 'completed'], workflowId: '', createdBy: '' }

export default function WorkflowInstanceList({ theme, onToggleTheme, embedded, viewer }: Props) {
  const [filter, setFilter] = useState<InstanceFilter>(initialFilter)
  const [query, setQuery] = useState({ filter: initialFilter, page: 1, revision: 0 })
  const [result, setResult] = useState<InstanceList>({ list: [], total: 0, page: 1, pageSize: 20 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [operating, setOperating] = useState<string | null>(null)
  const [target, setTarget] = useState<WorkflowInstance | null>(null)
  const [reason, setReason] = useState('')
  const [copyMessage, setCopyMessage] = useState('')
  const terminateDialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (target) terminateDialog.current?.showModal()
  }, [target])

  async function copyId(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopyMessage(`已复制：${value}`)
    } catch {
      setActionError('复制失败，请手动复制 ID')
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    listInstances(query.filter, query.page, viewer.token)
      .then(data => { if (!cancelled) setResult(data) })
      .catch(err => { if (!cancelled) setError(err.message) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [query, viewer.token])

  async function operate(instance: WorkflowInstance, action: 'pause' | 'resume' | 'terminate') {
    setOperating(instance.instance_id)
    setActionError('')
    try {
      await operateInstance(instance.instance_id, action, viewer.token, reason || undefined)
      setTarget(null)
      setQuery(current => ({ ...current, revision: current.revision + 1 }))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setOperating(null)
    }
  }

  const totalPages = Math.max(1, Math.ceil(result.total / 20))

  return <div className={embedded ? 'wfe-page min-h-screen bg-base-200 text-base-content p-3 sm:p-6' : 'wfe-page flex min-h-screen flex-col bg-base-100 text-base-content'}>
    {!embedded && <header className="navbar min-h-0 h-12 flex-shrink-0 gap-2 border-b border-base-300 bg-base-200 px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="text-sm font-mono text-base-content/40">WFE</span>
        <span className="text-sm text-base-content/20">/</span>
        <span className="text-sm font-medium">工作流执行</span>
        <span className="badge badge-ghost badge-sm">{result.total} 个</span>
      </div>
      <Link className="btn btn-ghost btn-sm" to="/templates">工作流模版</Link>
      <button className="btn btn-ghost btn-sm btn-square" onClick={onToggleTheme}
        title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}>{theme === 'dark' ? '☀️' : '🌙'}</button>
    </header>}
    <main className={embedded ? '' : 'mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 px-4 py-5 sm:px-6 lg:px-8'}>
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-bold">工作流执行</h1>
        <span className="text-sm text-base-content/50">{result.total} 个</span>
      </div>
      <form className="card bg-base-100 shadow mb-5" onSubmit={event => {
        event.preventDefault()
        setQuery(current => ({ filter, page: 1, revision: current.revision + 1 }))
      }}>
        <div className="wfe-filters card-body p-4 flex-row flex-wrap items-end gap-4">
        <fieldset><legend className="mb-2 text-xs">状态</legend><div className="flex flex-wrap gap-3">
          {Object.entries(instanceStatusLabels).map(([status, label]) => <label key={status} className="flex items-center gap-1 text-sm">
            <input type="checkbox" className="checkbox checkbox-xs" checked={filter.status.includes(status as WorkflowInstance['status'])}
              onChange={event => setFilter(current => ({ ...current, status: event.target.checked
                ? [...current.status, status as WorkflowInstance['status']] : current.status.filter(value => value !== status) }))} />{label}
          </label>)}
        </div></fieldset>
        <label className="flex flex-col gap-1 text-xs">Workflow ID<input className="input input-bordered input-sm" value={filter.workflowId}
          placeholder="模糊匹配" onChange={event => setFilter(current => ({ ...current, workflowId: event.target.value }))} /></label>
        <label className="flex flex-col gap-1 text-xs">创建人{viewer.kind === 'person'
          ? <select className="select select-bordered select-sm" value={filter.createdBy} onChange={event => setFilter(current => ({ ...current, createdBy: event.target.value }))}>
            <option value="">全部公司成员</option>{viewer.members.map(member => <option key={member.id} value={member.id}>{member.name}（{member.id}）</option>)}
          </select>
          : <input className="input input-bordered input-sm" placeholder="精确匹配" value={filter.createdBy} onChange={event => setFilter(current => ({ ...current, createdBy: event.target.value }))} />}</label>
        <button className="btn btn-primary btn-sm" type="submit">查询</button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => {
          const reset = { status: [], workflowId: '', createdBy: '' }
          setFilter(reset)
          setQuery(current => ({ filter: reset, page: 1, revision: current.revision + 1 }))
        }}>重置</button>
        </div>
      </form>
      {error && <div role="alert" className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">{error}</div>}
      {actionError && !target && <div role="alert" className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">{actionError}</div>}
      {copyMessage && <div role="status" className="text-xs text-base-content/60 break-all">{copyMessage}</div>}
      <div className="card bg-base-100 shadow"><div className="card-body p-0">
        <div className="wfe-table-scroll overflow-auto overscroll-contain" role="region" aria-label="工作流实例列表，可横向滚动" tabIndex={0} style={{ maxHeight: 'calc(100vh - 340px)' }}>
        {loading ? <div role="status" aria-label="正在加载" className="flex justify-center py-12"><span className="loading loading-spinner loading-md" /></div>
          : error ? <button className="btn btn-ghost m-4" onClick={() => setQuery(current => ({ ...current, revision: current.revision + 1 }))}>重试</button>
          : !result.list.length ? <div className="py-8 text-center text-base-content/40">暂无工作流实例</div>
          : <table className="table table-sm" style={{ width: 'max-content', minWidth: '100%' }}><thead><tr>{['Instance ID', 'Workflow ID', '名称', '创建人', '状态', '创建时间', '更新时间', '操作'].map(title => <th key={title} className={title === '操作' ? 'text-right' : undefined}>{title}</th>)}</tr></thead>
            <tbody>{result.list.map(instance => <tr key={instance.instance_id} className="hover">
              <td className="font-mono text-xs"><button className="block max-w-[160px] truncate text-left hover:text-primary" title={`复制 ${instance.instance_id}`} onClick={() => copyId(instance.instance_id)}>{instance.instance_id}</button></td>
              <td className="font-mono text-xs"><button className="block max-w-[160px] truncate text-left hover:text-primary" title={`复制 ${instance.workflow_id}`} onClick={() => copyId(instance.workflow_id)}>{instance.workflow_id}</button></td>
              <td className="max-w-[180px] truncate" title={instance.workflow_name}>{instance.workflow_name || '—'}</td><td>{instance.created_by}</td>
              <td><span className={`badge badge-sm ${statusClasses[instance.status]}`}>{instanceStatusLabels[instance.status]}</span></td>
              <td className="whitespace-nowrap text-xs text-base-content/50">{formatInstanceTime(instance.created_at)}</td><td className="whitespace-nowrap text-xs text-base-content/50">{formatInstanceTime(instance.updated_at)}</td>
              <td className="whitespace-nowrap text-right"><div className="flex justify-end gap-1"><Link className="btn btn-primary btn-xs" to={`/instances/${encodeURIComponent(instance.instance_id)}`} target="_blank" rel="noopener noreferrer">详情</Link>
                {canOperateInstance(instance, viewer) && ['running', 'paused'].includes(instance.status) && <>
                  <button className="btn btn-xs btn-outline" disabled={operating !== null} onClick={() => operate(instance, instance.status === 'paused' ? 'resume' : 'pause')}>{instance.status === 'paused' ? '继续' : '暂停'}</button>
                  <button className="btn btn-xs btn-error btn-outline" disabled={operating !== null} onClick={() => { setTarget(instance); setReason(''); setActionError('') }}>终止</button>
                </>}
              </div></td>
            </tr>)}</tbody></table>}
        </div>
      </div></div>
      {!loading && !error && totalPages > 1 && <div className="flex items-center justify-end gap-2 mt-4">
        <button className="btn btn-sm" disabled={loading || query.page <= 1} onClick={() => setQuery(current => ({ ...current, page: current.page - 1 }))}>上一页</button>
        <span className="text-sm text-base-content/55">{query.page} / {totalPages}</span>
        <button className="btn btn-sm" disabled={loading || query.page * 20 >= result.total} onClick={() => setQuery(current => ({ ...current, page: current.page + 1 }))}>下一页</button>
      </div>}
    </main>
    {target && <dialog ref={terminateDialog} className="modal" onCancel={event => {
      if (operating) event.preventDefault()
      else setTarget(null)
    }}><div className="modal-box space-y-4">
      <h2 className="font-bold">终止工作流</h2><p className="break-all font-mono text-sm">{target.instance_id}</p>
      <p className="text-sm">终止后将停止所有活跃节点，此操作不可恢复。</p>
      <label className="flex flex-col gap-2">终止原因<input className="input input-bordered" value={reason} onChange={event => setReason(event.target.value)} /></label>
      {actionError && <div role="alert" className="alert alert-error">{actionError}</div>}
      <div className="modal-action"><button className="btn" disabled={operating !== null} onClick={() => setTarget(null)}>取消</button>
        <button className="btn btn-error" disabled={operating !== null} onClick={() => operate(target, 'terminate')}>确认终止</button></div>
    </div></dialog>}
  </div>
}
