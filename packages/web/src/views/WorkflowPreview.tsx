/**
 * WorkflowPreview — 工作流预览页面
 *
 * 布局：左侧 Monaco Editor (JSON 原始配置) | 可拖拽分割线 | 右侧 DAG 流程图 + 节点详情
 * 支持 URL 参数 ?workflowId=xxx，自动从 API 加载对应工作流定义。
 */
import React, { useState, useRef, useCallback, useMemo, useEffect } from 'react'
import Editor from '@monaco-editor/react'
import WorkflowDag from '../components/WorkflowDag'
import StepDetail from '../components/StepDetail'
import WorkflowDetail from '../components/WorkflowDetail'
import MobilePreviewNav, { type PreviewPanel } from '../components/MobilePreviewNav'
import { type WfeDefinition, type WfeStep } from '../data/sampleDefinition'
import { getWfeWebAccessHeaders } from '../services/webAccess'

function safeParseJson(raw: string): WfeDefinition | null {
  try { return JSON.parse(raw) } catch { return null }
}

interface Props {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  routeWorkflowId?: string | null
  embedded: boolean
}

export default function WorkflowPreview({ theme, onToggleTheme, routeWorkflowId, embedded }: Props) {
  const [jsonText, setJsonText] = useState('')
  const [readOnly, setReadOnly] = useState(true)
  const [mobilePanel, setMobilePanel] = useState<PreviewPanel>('graph')
  const [parseError, setParseError] = useState<string | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  // 从 URL 参数 workflowId 加载工作流定义
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const wid = routeWorkflowId ?? params.get('workflowId')
    if (!wid) return
    setLoadingId(wid)
    setLoadError(null)
    fetch(`/api/workflow/definitions/${encodeURIComponent(wid)}`, { headers: getWfeWebAccessHeaders() })
      .then(res => {
        if (!res.ok) return res.json().then(j => { throw new Error(j.error ?? `HTTP ${res.status}`) })
        return res.json()
      })
      .then(data => {
        setJsonText(JSON.stringify(data.definition, null, 2))
        setLoadingId(null)
      })
      .catch(err => {
        setLoadError(`加载失败: ${err.message}`)
        setLoadingId(null)
      })
  }, [routeWorkflowId])

  const definition = useMemo<WfeDefinition | null>(() => {
    if (!jsonText.trim()) { setParseError(null); return null }
    const parsed = safeParseJson(jsonText)
    if (!parsed) { setParseError('JSON 格式错误，请检查配置'); return null }
    if (!Array.isArray(parsed.steps)) { setParseError('缺少 steps 字段'); return null }
    setParseError(null)
    return parsed
  }, [jsonText])

  const steps: WfeStep[] = definition?.steps ?? []

  const selectedStep = useMemo(
    () => steps.find(s => s.id === selectedStepId) ?? null,
    [steps, selectedStepId]
  )

  // ── 左右分割线拖拽 ────────────────────────────────────────
  const containerRef = useRef<HTMLDivElement>(null)
  const [leftPct, setLeftPct] = useState(40)

  const onDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startPct = leftPct
    const totalW = containerRef.current?.clientWidth ?? window.innerWidth
    const onMove = (ev: MouseEvent) => {
      const newPct = Math.min(75, Math.max(20, startPct + ((ev.clientX - startX) / totalW) * 100))
      setLeftPct(newPct)
    }
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp) }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [leftPct])

  // ── 上下分割线拖拽（右侧 DAG / 详情）────────────────────
  const [dagPct, setDagPct] = useState(62)

  const onHDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startY = e.clientY
    const startPct = dagPct
    const totalH = (e.currentTarget as HTMLElement).parentElement?.clientHeight ?? window.innerHeight
    const onMove = (ev: MouseEvent) => {
      const newPct = Math.min(85, Math.max(25, startPct + ((ev.clientY - startY) / totalH) * 100))
      setDagPct(newPct)
    }
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp) }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [dagPct])

  return (
    <div className="wfe-viewport flex flex-col h-screen bg-base-100 text-base-content">

      {/* ── Header ── */}
      {!embedded && (
      <header className="navbar bg-base-200 border-b border-base-300 min-h-0 h-12 px-4 flex-shrink-0 gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <span className="text-base-content/40 text-sm font-mono">WFE</span>
          <span className="text-base-content/20 text-sm">/</span>
          <span className="text-sm font-medium">工作流预览</span>

          {definition && (
            <>
              <span className="text-base-content/20 mx-1">·</span>
              <span className="text-sm text-base-content/80 truncate max-w-xs">{definition.name}</span>
              {definition.workflowId && (
                <span className="badge badge-ghost badge-sm font-mono">{definition.workflowId}</span>
              )}
            </>
          )}

        </div>

        {/* 右侧工具栏 */}
        <div className="flex items-center gap-3 flex-shrink-0">
          {/* 亮暗切换 */}
          <button onClick={onToggleTheme}
                  className="btn btn-ghost btn-sm btn-square"
                  title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}>
            {theme === 'dark' ? '☀️' : '🌙'}
          </button>
          <div className="w-px h-4 bg-base-300" />
          {/* 编辑器模式切换 */}
          <label className="flex items-center gap-2">
            <span className="text-xs text-base-content/40">只读</span>
            <input
              type="checkbox"
              aria-label="允许编辑 JSON"
              className="toggle toggle-primary toggle-sm"
              checked={!readOnly}
              onChange={e => setReadOnly(!e.target.checked)}
            />
            <span className={`text-xs ${readOnly ? 'text-base-content/40' : 'text-primary'}`}>
              {readOnly ? '编辑器锁定' : '编辑中'}
            </span>
          </label>
        </div>
      </header>
      )}

      {loadingId && <div role="status" className="shrink-0 border-b border-base-300 bg-info/10 px-3 py-2 text-sm text-info">正在加载 {loadingId} ...</div>}
      {(loadError || parseError) && <div role="alert" className="shrink-0 border-b border-base-300 bg-error/10 px-3 py-2 text-sm text-error">{loadError || parseError}</div>}

      <MobilePreviewNav value={mobilePanel} onChange={setMobilePanel} showJson />

      {/* ── 主体 ── */}
      <div ref={containerRef} className="wfe-preview-layout flex flex-1 min-h-0" data-mobile-active={mobilePanel}>

        {/* 左侧：Monaco Editor */}
        <div data-mobile-panel="json" style={{ width: `${leftPct}%` }} className="wfe-preview-editor flex flex-col min-w-0 flex-shrink-0">
          <div className="flex items-center justify-between px-4 py-1.5 bg-base-200 border-b border-base-300 flex-shrink-0">
            <span className="text-xs text-base-content/50 font-mono">workflow.json</span>
            <div className="flex items-center gap-2">
              <span className="badge badge-outline badge-xs">{steps.length} steps</span>
            </div>
          </div>
          <div className="flex-1 min-h-0">
            <Editor
              height="100%"
              defaultLanguage="json"
              value={jsonText}
              onChange={v => { if (v !== undefined) setJsonText(v) }}
              options={{
                readOnly,
                minimap: { enabled: false },
                fontSize: 13,
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                wordWrap: 'on',
                renderLineHighlight: readOnly ? 'none' : 'line',
                cursorStyle: readOnly ? 'underline' : 'line',
                contextmenu: !readOnly,
                folding: true,
                automaticLayout: true,
              }}
              theme={theme === 'dark' ? 'vs-dark' : 'vs'}
            />
          </div>
        </div>

        {/* 垂直分割线 */}
        <div
          onMouseDown={onDividerMouseDown}
          className="wfe-divider w-1.5 flex-shrink-0 cursor-col-resize bg-base-300 hover:bg-primary/40 transition-colors select-none"
        />

        {/* 右侧 */}
        <div className="wfe-preview-right flex-1 min-w-0 flex flex-col">

          {/* DAG */}
          <div data-mobile-panel="graph" style={{ height: `${dagPct}%` }} className="flex flex-col min-h-0 flex-shrink-0">
            <div className="flex items-center justify-between px-4 py-1.5 bg-base-200 border-b border-base-300 flex-shrink-0">
              <span className="text-xs text-base-content/50">流程图</span>
              {selectedStepId && (
                <button className="btn btn-ghost btn-xs text-base-content/40" onClick={() => setSelectedStepId(null)}>
                  取消选中
                </button>
              )}
            </div>
            <div className="flex-1 min-h-0 bg-base-100">
              {steps.length > 0
                ? <WorkflowDag steps={steps} selectedStepId={selectedStepId} onSelectStep={stepId => {
                    setSelectedStepId(stepId)
                    if (stepId) setMobilePanel('details')
                  }} />
                : (
                  <div className="flex items-center justify-center h-full text-base-content/30 text-sm">
                    暂无节点数据
                  </div>
                )
              }
            </div>
          </div>

          {/* 水平分割线 */}
          <div
            onMouseDown={onHDividerMouseDown}
            className="wfe-divider h-1.5 flex-shrink-0 cursor-row-resize bg-base-300 hover:bg-primary/40 transition-colors select-none"
          />

          {/* 节点详情 / 工作流详情 */}
          <div data-mobile-panel="details" className="flex-1 min-h-0 bg-base-100 overflow-hidden">
            {selectedStep
              ? <StepDetail step={selectedStep} />
              : <WorkflowDetail definition={definition} />
            }
          </div>
        </div>
      </div>
    </div>
  )
}
