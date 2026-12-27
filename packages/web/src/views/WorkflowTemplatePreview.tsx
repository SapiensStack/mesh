import { useEffect, useMemo, useState } from 'react'
import Editor from '@monaco-editor/react'
import { Link, useParams } from 'react-router-dom'
import StepDetail from '../components/StepDetail'
import WorkflowDag from '../components/WorkflowDag'
import WorkflowDetail from '../components/WorkflowDetail'
import MobilePreviewNav, { type PreviewPanel } from '../components/MobilePreviewNav'
import { getWorkflowTemplate, type WorkflowTemplateDetail } from '../services/workflowApi'
import type { WfeDefinition, WfeStep } from '../data/sampleDefinition'

type Props = {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  embedded: boolean
}

function toPreviewDefinition(detail: WorkflowTemplateDetail | null): WfeDefinition | null {
  if (!detail) return null
  return {
    workflowId: detail.templateId,
    name: detail.template.name ?? detail.name ?? detail.templateId,
    description: detail.template.description ?? detail.description ?? '',
    createdBy: detail.template.createdBy ?? detail.createdBy ?? '',
    requirementFrom: detail.template.requirementFrom ?? '',
    groupId: detail.template.groupId,
    reportConfig: detail.template.reportConfig,
    steps: detail.template.steps ?? [],
  }
}

export default function WorkflowTemplatePreview({ theme, onToggleTheme, embedded }: Props) {
  const { templateId } = useParams()
  const [detail, setDetail] = useState<WorkflowTemplateDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [readOnly, setReadOnly] = useState(true)
  const [mobilePanel, setMobilePanel] = useState<PreviewPanel>('graph')

  useEffect(() => {
    if (!templateId) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    getWorkflowTemplate(templateId)
      .then(data => {
        if (cancelled) return
        setDetail(data)
        setSelectedStepId(null)
      })
      .catch(err => {
        if (!cancelled) setLoadError(`加载失败: ${err.message}`)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [templateId])

  const definition = useMemo(() => toPreviewDefinition(detail), [detail])
  const jsonText = useMemo(() => detail ? JSON.stringify(detail.template, null, 2) : '', [detail])
  const steps: WfeStep[] = definition?.steps ?? []
  const selectedStep = useMemo(
    () => steps.find(step => step.id === selectedStepId) ?? null,
    [selectedStepId, steps]
  )

  return (
    <div className="wfe-viewport flex h-screen flex-col bg-base-100 text-base-content">
      {!embedded && (
      <header className="navbar min-h-0 h-12 flex-shrink-0 gap-2 border-b border-base-300 bg-base-200 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="text-sm font-mono text-base-content/40">WFE</span>
          <span className="text-sm text-base-content/20">/</span>
          <Link to="/templates" className="text-sm text-base-content/60 hover:text-primary">工作流模版</Link>
          <span className="text-sm text-base-content/20">/</span>
          <span className="text-sm font-medium">模版预览</span>
          {definition && (
            <>
              <span className="mx-1 text-base-content/20">·</span>
              <span className="max-w-xs truncate text-sm text-base-content/80">{definition.name}</span>
              <span className="badge badge-ghost badge-sm font-mono">{definition.workflowId}</span>
            </>
          )}
        </div>

        <div className="flex flex-shrink-0 items-center gap-3">
          <button
            onClick={onToggleTheme}
            className="btn btn-ghost btn-sm btn-square"
            title={theme === 'dark' ? '切换为亮色模式' : '切换为暗色模式'}
          >
            {theme === 'dark' ? '☀️' : '🌙'}
          </button>
          <div className="h-4 w-px bg-base-300" />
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

      {loading && <div role="status" className="shrink-0 border-b border-base-300 bg-info/10 px-3 py-2 text-sm text-info">正在加载 {templateId} ...</div>}
      {loadError && <div role="alert" className="shrink-0 border-b border-base-300 bg-error/10 px-3 py-2 text-sm text-error">{loadError}</div>}

      <MobilePreviewNav value={mobilePanel} onChange={setMobilePanel} showJson />

      <div className="wfe-preview-layout grid flex-1 min-h-0 grid-cols-[minmax(320px,40%)_1fr]" data-mobile-active={mobilePanel}>
        <div data-mobile-panel="json" className="wfe-preview-editor flex min-w-0 flex-col border-r border-base-300">
          <div className="flex flex-shrink-0 items-center justify-between border-b border-base-300 bg-base-200 px-4 py-1.5">
            <span className="font-mono text-xs text-base-content/50">workflow-template.json</span>
            <span className="badge badge-outline badge-xs">{steps.length} steps</span>
          </div>
          <div className="min-h-0 flex-1">
            <Editor
              height="100%"
              defaultLanguage="json"
              value={jsonText}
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

        <div className="wfe-preview-right flex min-w-0 flex-col">
          <div data-mobile-panel="graph" className="flex h-[62%] min-h-0 flex-shrink-0 flex-col">
            <div className="flex flex-shrink-0 items-center justify-between border-b border-base-300 bg-base-200 px-4 py-1.5">
              <span className="text-xs text-base-content/50">流程图</span>
              {selectedStepId && (
                <button className="btn btn-ghost btn-xs text-base-content/40" onClick={() => setSelectedStepId(null)}>
                  取消选中
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 bg-base-100">
              {steps.length > 0
                ? <WorkflowDag steps={steps} selectedStepId={selectedStepId} onSelectStep={stepId => {
                    setSelectedStepId(stepId)
                    if (stepId) setMobilePanel('details')
                  }} />
                : (
                  <div className="flex h-full items-center justify-center text-sm text-base-content/30">
                    暂无节点数据
                  </div>
                )}
            </div>
          </div>

          <div className="wfe-divider h-1.5 flex-shrink-0 bg-base-300" />

          <div data-mobile-panel="details" className="min-h-0 flex-1 overflow-hidden bg-base-100">
            {selectedStep
              ? <StepDetail step={selectedStep} />
              : <WorkflowDetail definition={definition} titleLabel="模版 ID" />}
          </div>
        </div>
      </div>
    </div>
  )
}
