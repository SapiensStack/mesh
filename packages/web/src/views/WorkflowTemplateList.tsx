import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  deleteWorkflowTemplate,
  listWorkflowTemplates,
  parseTemplateJson,
  type WorkflowTemplateListItem,
} from '../services/workflowApi'

type Props = {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  embedded: boolean
  adminToken: string
}

const PAGE_SIZE = 20

function formatTime(ts: number) {
  if (!Number.isFinite(ts) || ts <= 0) return '-'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts))
}

function getStepCount(item: WorkflowTemplateListItem) {
  const tpl = parseTemplateJson(item.template)
  return Array.isArray(tpl?.steps) ? tpl.steps.length : 0
}

export default function WorkflowTemplateList({ theme, onToggleTheme, embedded, adminToken }: Props) {
  const [templates, setTemplates] = useState<WorkflowTemplateListItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    listWorkflowTemplates({ page, pageSize: PAGE_SIZE })
      .then(data => {
        if (cancelled) return
        setTemplates(data.list)
        setTotal(data.total)
      })
      .catch(err => {
        if (!cancelled) setLoadError(`加载失败: ${err.message}`)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [page, reloadKey])

  /** 二次确认后删除模板，并重新加载当前有效页。 */
  async function handleDelete(item: WorkflowTemplateListItem) {
    const title = item.name || item.template_id
    if (!window.confirm(`确认删除工作流模版「${title}」？删除后无法恢复。`)) return

    setActionError(null)
    setDeletingId(item.template_id)
    try {
      await deleteWorkflowTemplate(item.template_id, adminToken)
      if (templates.length === 1 && page > 1) setPage(current => current - 1)
      else setReloadKey(current => current + 1)
    } catch (err) {
      setActionError(`删除失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDeletingId(null)
    }
  }

  const totalPages = useMemo(() => Math.max(1, Math.ceil(total / PAGE_SIZE)), [total])

  return (
    <div className={embedded ? 'wfe-page min-h-screen bg-base-200 text-base-content p-3 sm:p-6' : 'wfe-page flex min-h-screen flex-col bg-base-100 text-base-content'}>
      {!embedded && (
      <header className="navbar min-h-0 h-12 flex-shrink-0 gap-2 border-b border-base-300 bg-base-200 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="text-sm font-mono text-base-content/40">WFE</span>
          <span className="text-sm text-base-content/20">/</span>
          <span className="text-sm font-medium">工作流模版</span>
          <span className="badge badge-ghost badge-sm">{total} 个</span>
        </div>
        <Link to="/instances" className="btn btn-ghost btn-sm">工作流执行</Link>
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
          <h1 className="text-xl font-bold">工作流模版</h1>
          <span className="text-sm text-base-content/50">{total} 个</span>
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

        {actionError && (
          <div className="rounded border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
            {actionError}
          </div>
        )}

        {/* Empty */}
        {!loading && !loadError && templates.length === 0 && (
          <div className="card bg-base-100 shadow">
            <div className="card-body text-center text-base-content/40 py-8">
              暂无工作流模版
            </div>
          </div>
        )}

        {/* Table */}
        {!loading && !loadError && templates.length > 0 && (
          <div className="card bg-base-100 shadow">
            <div className="card-body p-0">
              <div className="wfe-table-scroll overflow-auto overscroll-contain" role="region" aria-label="工作流模版列表，可横向滚动" tabIndex={0} style={{ maxHeight: 'calc(100vh - 260px)' }}>
                <table className="table table-sm" style={{ width: 'max-content', minWidth: '100%' }}>
                  <thead>
                    <tr>
                      <th>模版</th>
                      <th>创建人</th>
                      <th>节点数</th>
                      <th>更新时间</th>
                      <th className="text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {templates.map(item => {
                      const stepCount = getStepCount(item)
                      const title = item.name || item.template_id
                      return (
                        <tr key={item.template_id} className="hover">
                          <td>
                            <div className="flex min-w-0 items-center gap-2">
                              <Link to={`/templates/${encodeURIComponent(item.template_id)}`} target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">
                                {title}
                              </Link>
                              <span className="badge badge-ghost badge-sm max-w-52 truncate font-mono">{item.template_id}</span>
                            </div>
                            {item.description && (
                              <div className="mt-0.5 text-xs text-base-content/50 truncate max-w-md">{item.description}</div>
                            )}
                          </td>
                          <td className="text-sm">{item.created_by || '-'}</td>
                          <td className="text-sm">{stepCount} steps</td>
                          <td className="text-xs text-base-content/50">{formatTime(item.updated_at)}</td>
                          <td className="text-right">
                            <div className="flex justify-end gap-1">
                              <Link to={`/templates/${encodeURIComponent(item.template_id)}`} target="_blank" rel="noopener noreferrer" className="btn btn-primary btn-xs">
                                查看
                              </Link>
                              {adminToken && (
                                <button
                                  type="button"
                                  className="btn btn-error btn-outline btn-xs"
                                  disabled={deletingId === item.template_id}
                                  onClick={() => void handleDelete(item)}
                                >
                                  {deletingId === item.template_id ? <span className="loading loading-spinner loading-xs" /> : '删除'}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                    {templates.length === 0 && (
                      <tr>
                        <td colSpan={5} className="text-center text-base-content/40 py-8">暂无数据</td>
                      </tr>
                    )}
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
    </div>
  )
}
