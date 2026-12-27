export type PreviewPanel = 'graph' | 'details' | 'json'

export type MobilePreviewNavProps = {
  value: PreviewPanel
  onChange: (panel: PreviewPanel) => void
  showJson?: boolean
}

export default function MobilePreviewNav({ value, onChange, showJson = false }: MobilePreviewNavProps) {
  const panels: { id: PreviewPanel; label: string }[] = [
    { id: 'graph', label: '流程图' },
    { id: 'details', label: '详情' },
    ...(showJson ? [{ id: 'json' as const, label: 'JSON' }] : []),
  ]

  return <nav aria-label="预览面板" className="flex shrink-0 gap-2 border-b border-base-300 bg-base-200 p-2 md:hidden">
    {panels.map(panel => <button key={panel.id} type="button" aria-pressed={value === panel.id}
      className={`btn btn-sm min-w-0 flex-1 ${value === panel.id ? 'btn-primary' : 'btn-ghost'}`}
      onClick={() => onChange(panel.id)}>{panel.label}</button>)}
  </nav>
}
