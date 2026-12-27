import { useEffect, useMemo, useState } from 'react'
import {
  cancelReminder,
  getReminder,
  listReminders,
  runReminderOnce,
  type ScheduledReminderItem,
  type ScheduledReminderStatus,
} from '../services/workflowApi'

type Props = {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  embedded: boolean
}

const PAGE_SIZE = 20

const STATUS_OPTIONS: { value: ScheduledReminderStatus | ''; label: string }[] = [
  { value: '',          label: '全部状态' },
  { value: 'active',    label: '活跃' },
  { value: 'fired',     label: '已触发' },
  { value: 'cancelled', label: '已取消' },
]

const STATUS_BADGE: Record<ScheduledReminderStatus, string> = {
  active:    'badge-success',
  fired:     'badge-info',
  cancelled: 'badge-ghost',
}

const STATUS_LABEL: Record<ScheduledReminderStatus, string> = {
  active:    '活跃',
  fired:     '已触发',
  cancelled: '已取消',
}

function formatTime(ts: number | null) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '-'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).format(new Date(ts))
}

function prettyJson(raw: string | null) {
  if (!raw) return '-'
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

const pageParams = new URLSearchParams(window.location.search)
const viewerKind = pageParams.get('viewer_kind')
const viewerId = pageParams.get('viewer_id')

export default function ScheduledReminderList({ theme, onToggleTheme, embedded }: Props) {
  const [items, setItems] = useState<ScheduledReminderItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [pendingStatus, setPendingStatus] = useState<ScheduledReminderStatus | ''>('active')
  const [pendingCreator, setPendingCreator] = useState('')
  const [pendingKeyword, setPendingKeyword] = useState('')

  const [appliedStatus, setAppliedStatus] = useState<ScheduledReminderStatus | ''>('active')
  const [appliedCreator, setAppliedCreator] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')

  const [searchTrigger, setSearchTrigger] = useState(0)
  const [detailOpen, setDetailOpen] = useState(false)
  const [detailItem, setDetailItem] = useState<ScheduledReminderItem | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [terminatingId, setTerminatingId] = useState<string | null>(null)
  const [triggeringId, setTriggeringId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  function doSearch() {
    setAppliedStatus(pendingStatus)
    setAppliedCreator(pendingCreator.trim())
    setAppliedKeyword(pendingKeyword.trim())
    setPage(1)
    setSearchTrigger(t => t + 1)
  }

  function doReset() {
    setPendingStatus('')
    setPendingCreator('')
    setPendingKeyword('')
    setAppliedStatus('')
    setAppliedCreator('')
    setAppliedKeyword('')
    setPage(1)
    setSearchTrigger(t => t + 1)
  }

  function canTerminate(item: ScheduledReminderItem) {
    return item.status === 'active' && (viewerKind === 'admin' || (viewerKind === 'person' && item.report_to === viewerId))
  }

  function canTrigger(item: ScheduledReminderItem) {
    return item.status === 'active' && (viewerKind === 'admin' || (viewerKind === 'person' && item.report_to === viewerId))
  }

  async function openDetail(item: ScheduledReminderItem) {
    setDetailOpen(true)
    setDetailItem(item)
    setDetailLoading(true)
    setDetailError(null)
    try {
      setDetailItem(await getReminder(item.id))
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String(err))
    } finally {
      setDetailLoading(false)
    }
  }

  async function doTerminate(item: ScheduledReminderItem) {
    if (!window.confirm(`确认终止定时任务「${item.title}」？`)) return
    setActionError(null)
    setTerminatingId(item.id)
    try {
      await cancelReminder(item.id, { kind: viewerKind, id: viewerId })
      setSearchTrigger(t => t + 1)
      if (detailItem?.id === item.id) {
        setDetailItem(prev => prev ? { ...prev, status: 'cancelled', updated_at: Date.now() } : prev)
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setTerminatingId(null)
    }
  }

  async function doTrigger(item: ScheduledReminderItem) {
    setActionError(null)
    setTriggeringId(item.id)
    try {
      const result = await runReminderOnce(item.id, { kind: viewerKind, id: viewerId })
      setSearchTrigger(t => t + 1)
      if (detailItem?.id === item.id) {
        setDetailItem(prev => prev
          ? {
              ...prev,
              status:        result.status,
              fired_count:   prev.fired_count + 1,
              last_fired_at: Date.now(),
              updated_at:    Date.now(),
            }
          : prev)
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setTriggeringId(null)
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    listReminders({
      status:    appliedStatus || undefined,
      creatorId: appliedCreator || undefined,
      keyword:   appliedKeyword || undefined,
      page,
      pageSize:  PAGE_SIZE,
    })
      .then(data => {
        if (cancelled) return
        setItems(data.list)
        setTotal(data.total)
      })
      .catch(err => {
        if (!cancelled) setLoadError(`加载失败: ${err.message}`)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [page, appliedStatus, appliedCreator, appliedKeyword, searchTrigger])

  const totalPages = useMemo(() => Math.max(1, Math.ceil(total / PAGE_SIZE)), [total])

  return (
    <div className={embedded ? 'wfe-page min-h-screen bg-base-200 text-base-content p-3 sm:p-6' : 'wfe-page flex min-h-screen flex-col bg-base-100 text-base-content'}>
      {!embedded && (
      <header className="navbar min-h-0 h-12 flex-shrink-0 gap-2 border-b border-base-300 bg-base-200 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="text-sm font-mono text-base-content/40">WFE</span>
          <span className="text-sm text-base-content/20">/</span>
          <span className="text-sm font-medium">定时提醒</span>
          <span className="badge badge-ghost badge-sm">{total} 条</span>
        </div>
        <button
          onClick={onToggleTheme}
          className="btn btn-ghost btn-sm btn-square"
          title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}
        >
          {theme === 'dark' ? '☀️' : '🌙'}
        </button>
      </header>
      )}

      <div className={embedded ? '' : 'mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 px-4 py-5 sm:px-6 lg:px-8'}>
        <div className="flex items-center justify-between mb-5">
          <h1 className="text-xl font-bold">定时提醒</h1>
          <span className="text-sm text-base-content/50">{total} 条</span>
        </div>

        {/* 筛选栏 */}
        <div className="card bg-base-100 shadow mb-5">
          <div className="card-body py-4">
            <div className="wfe-filters flex flex-wrap gap-3 items-end">
              <div className="flex flex-col">
                <span className="text-xs pb-1.5 px-1">状态</span>
                <select
                  className="select select-bordered select-sm w-36"
                  value={pendingStatus}
                  onChange={e => setPendingStatus(e.target.value as ScheduledReminderStatus | '')}
                >
                  {STATUS_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col">
                <span className="text-xs pb-1.5 px-1">创建者</span>
                <input
                  className="input input-bordered input-sm w-44"
                  placeholder="创建者 ID"
                  value={pendingCreator}
                  onChange={e => setPendingCreator(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && doSearch()}
                />
              </div>

              <div className="flex flex-col">
                <span className="text-xs pb-1.5 px-1">关键词</span>
                <input
                  className="input input-bordered input-sm w-56"
                  placeholder="搜索标题或内容"
                  value={pendingKeyword}
                  onChange={e => setPendingKeyword(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && doSearch()}
                />
              </div>

              <button className="btn btn-primary btn-sm" onClick={doSearch}>查询</button>
              <button className="btn btn-ghost btn-sm" onClick={doReset}>重置</button>
            </div>
          </div>
        </div>

        {/* Loading */}
        {loading && (
          <div className="flex justify-center py-12">
            <span className="loading loading-spinner loading-md"></span>
          </div>
        )}

        {/* Error */}
        {!loading && loadError && (
          <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
            {loadError}
          </div>
        )}

        {!loading && actionError && (
          <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
            操作失败: {actionError}
          </div>
        )}

        {/* Empty */}
        {!loading && !loadError && items.length === 0 && (
          <div className="card bg-base-100 shadow">
            <div className="card-body text-center text-base-content/40 py-8">
              暂无定时提醒
            </div>
          </div>
        )}

        {/* Table */}
        {!loading && !loadError && items.length > 0 && (
          <div className="card bg-base-100 shadow">
            <div className="card-body p-0">
              <div className="wfe-table-scroll overflow-auto overscroll-contain" role="region" aria-label="定时提醒列表，可横向滚动" tabIndex={0} style={{ maxHeight: 'calc(100vh - 260px)' }}>
                <table className="table table-sm" style={{ width: 'max-content', minWidth: '100%' }}>
                  <thead>
                    <tr>
                      <th>任务 ID</th>
                      <th>标题</th>
                      <th>类型</th>
                      <th>创建者</th>
                      <th>汇报对象</th>
                      <th>触发时间 / Cron</th>
                      <th>创建时间</th>
                      <th>触发次数</th>
                      <th>通知群</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map(item => (
                      <tr key={item.id} className="hover">
                        <td className="font-mono text-xs text-base-content/60">{item.id}</td>
                        <td>
                          <div className="font-medium">{item.title}</div>
                          {item.content && (
                            <div className="text-xs text-base-content/50 mt-0.5 truncate max-w-xs">{item.content}</div>
                          )}
                        </td>
                        <td className="text-sm">
                          {item.schedule_type === 'once' ? '一次性' : '周期性'}
                        </td>
                        <td className="text-sm">{item.creator_id || '-'}</td>
                        <td className="text-sm">{item.report_to || '-'}</td>
                        <td className="text-sm font-mono text-base-content/60">
                          {item.schedule_type === 'once'
                            ? formatTime(item.trigger_at)
                            : item.cron_expr || '-'}
                        </td>
                        <td className="text-xs text-base-content/50">{formatTime(item.created_at)}</td>
                        <td className="text-sm">
                          {item.fired_count}{item.max_fires != null ? ` / ${item.max_fires}` : ''}
                        </td>
                        <td className="font-mono text-xs text-base-content/60">
                          {item.group_id || '-'}
                        </td>
                        <td>
                          <span className={`badge badge-sm ${STATUS_BADGE[item.status]}`}>
                            {STATUS_LABEL[item.status]}
                          </span>
                        </td>
                        <td className="whitespace-nowrap">
                          <button className="btn btn-ghost btn-xs" onClick={() => openDetail(item)}>
                            详情
                          </button>
                          {canTrigger(item) && (
                            <button
                              className="btn btn-primary btn-outline btn-xs ml-1"
                              disabled={triggeringId === item.id}
                              onClick={() => doTrigger(item)}
                            >
                              {triggeringId === item.id
                                ? <span className="loading loading-spinner loading-xs"></span>
                                : '触发'}
                            </button>
                          )}
                          {canTerminate(item) && (
                            <button
                              className="btn btn-error btn-outline btn-xs ml-1"
                              disabled={terminatingId === item.id}
                              onClick={() => doTerminate(item)}
                            >
                              {terminatingId === item.id
                                ? <span className="loading loading-spinner loading-xs"></span>
                                : '终止'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Pagination */}
        {!loading && !loadError && totalPages > 1 && (
          <div className="flex items-center justify-end gap-2 mt-4">
            <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>
              上一页
            </button>
            <span className="text-sm text-base-content/55">{page} / {totalPages}</span>
            <button className="btn btn-sm" disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>
              下一页
            </button>
          </div>
        )}
      </div>

      {detailOpen && (
        <div className="modal modal-open" role="dialog" aria-modal="true" aria-labelledby="reminder-detail-title">
          <div className="modal-box max-w-3xl">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h3 id="reminder-detail-title" className="font-bold text-base break-words">{detailItem?.title ?? '定时任务详情'}</h3>
                <div className="font-mono text-xs text-base-content/45 mt-1">{detailItem?.id}</div>
              </div>
              <button aria-label="关闭详情" className="btn btn-ghost btn-sm btn-square shrink-0" onClick={() => setDetailOpen(false)}>x</button>
            </div>

            {detailLoading && (
              <div className="flex justify-center py-10">
                <span className="loading loading-spinner"></span>
              </div>
            )}

            {!detailLoading && detailError && (
              <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error mt-4">
                加载失败: {detailError}
              </div>
            )}

            {!detailLoading && !detailError && detailItem && (
              <div className="mt-5 space-y-5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <DetailLine label="任务 ID" value={detailItem.id} mono />
                  <DetailLine label="状态" value={STATUS_LABEL[detailItem.status]} />
                  <DetailLine label="类型" value={detailItem.schedule_type === 'once' ? '一次性' : '周期性'} />
                  <DetailLine label="创建者" value={detailItem.creator_id || '-'} mono />
                  <DetailLine label="汇报对象" value={detailItem.report_to || '-'} mono />
                  <DetailLine label="通知群" value={detailItem.group_id || '-'} mono />
                  <DetailLine label="触发时间" value={formatTime(detailItem.trigger_at)} />
                  <DetailLine label="Cron" value={detailItem.cron_expr || '-'} mono />
                  <DetailLine label="触发次数" value={`${detailItem.fired_count}${detailItem.max_fires != null ? ` / ${detailItem.max_fires}` : ''}`} />
                  <DetailLine label="最后触发" value={formatTime(detailItem.last_fired_at)} />
                  <DetailLine label="创建时间" value={formatTime(detailItem.created_at)} />
                  <DetailLine label="更新时间" value={formatTime(detailItem.updated_at)} />
                </div>

                <div>
                  <div className="text-xs text-base-content/45 mb-1.5">内容</div>
                  <div className="min-h-16 whitespace-pre-wrap rounded border border-base-300 bg-base-200/50 px-3 py-2 text-sm">
                    {detailItem.content || '-'}
                  </div>
                </div>

                <div>
                  <div className="text-xs text-base-content/45 mb-1.5">上下文</div>
                  <pre className="max-h-64 overflow-auto rounded border border-base-300 bg-base-200/50 px-3 py-2 text-xs leading-5">
                    {prettyJson(detailItem.context)}
                  </pre>
                </div>
              </div>
            )}

            <div className="modal-action">
              {detailItem && canTrigger(detailItem) && (
                <button
                  className="btn btn-primary btn-outline btn-sm"
                  disabled={triggeringId === detailItem.id}
                  onClick={() => doTrigger(detailItem)}
                >
                  {triggeringId === detailItem.id
                    ? <span className="loading loading-spinner loading-xs"></span>
                    : '触发一次'}
                </button>
              )}
              {detailItem && canTerminate(detailItem) && (
                <button
                  className="btn btn-error btn-outline btn-sm"
                  disabled={terminatingId === detailItem.id}
                  onClick={() => doTerminate(detailItem)}
                >
                  {terminatingId === detailItem.id
                    ? <span className="loading loading-spinner loading-xs"></span>
                    : '终止任务'}
                </button>
              )}
              <button className="btn btn-sm" onClick={() => setDetailOpen(false)}>关闭</button>
            </div>
          </div>
          <div className="modal-backdrop" onClick={() => setDetailOpen(false)}></div>
        </div>
      )}
    </div>
  )
}

function DetailLine({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-base-content/45 mb-1">{label}</div>
      <div className={mono ? 'font-mono text-xs break-all' : 'text-sm break-all'}>{value}</div>
    </div>
  )
}
