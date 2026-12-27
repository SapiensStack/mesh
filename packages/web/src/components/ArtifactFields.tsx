export type Artifact = { name: string; path: string }

type Props = {
  value: Artifact[]
  onChange: (value: Artifact[]) => void
  disabled: boolean
  executionRound: number
  directory: string
}

export default function ArtifactFields({ value, onChange, disabled, executionRound, directory }: Props) {
  const update = (index: number, field: keyof Artifact, text: string) => {
    onChange(value.map((artifact, currentIndex) => currentIndex === index ? { ...artifact, [field]: text } : artifact))
  }

  return (
    <fieldset className="min-w-0 space-y-3" disabled={disabled}>
      <legend className="text-sm font-medium">本轮交付物（选填） · 执行 #{executionRound}</legend>
      <p className="break-all text-xs text-base-content/60">本轮目录：{directory}</p>
      <p className="text-xs text-base-content/60">请先将文件写入本轮目录，再登记名称与相对路径；不接受历史轮次文件。</p>
      {value.map((artifact, index) => (
        <div key={index} className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <input className="input input-bordered w-full min-w-0" aria-label={`交付物 ${index + 1} 名称`}
                 placeholder="交接报告" value={artifact.name} onChange={event => update(index, 'name', event.target.value)} />
          <input className="input input-bordered w-full min-w-0" aria-label={`交付物 ${index + 1} 路径`}
                 placeholder="./handoff-report.md" value={artifact.path} onChange={event => update(index, 'path', event.target.value)} />
          <button type="button" className="btn btn-ghost justify-self-end" aria-label={`移除交付物 ${index + 1}`}
                  onClick={() => onChange(value.filter((_, currentIndex) => currentIndex !== index))}>移除</button>
        </div>
      ))}
      <button type="button" className="btn btn-outline btn-sm" onClick={() => onChange([...value, { name: '', path: '' }])}>添加交付物</button>
    </fieldset>
  )
}
