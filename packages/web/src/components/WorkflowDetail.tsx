import type { WfeDefinition } from '../data/sampleDefinition'

interface Props {
  definition: WfeDefinition | null
  titleLabel?: string
}

export default function WorkflowDetail({ definition, titleLabel = '工作流 ID' }: Props) {
  if (!definition) {
    return (
      <div className="flex items-center justify-center h-full text-base-content/30 text-sm select-none">
        暂无可展示的工作流数据
      </div>
    )
  }

  const { workflowId, name, description, createdBy, requirementFrom, groupId, reportConfig, steps } = definition
  const groupDisplay = groupId === true ? '自动建立实例级大群' : groupId

  return (
    <div className="flex flex-col h-full p-4 overflow-y-auto gap-4">
      {/* 标题行 */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 font-bold text-sm flex-1 break-words">{name}</span>
        <span className="max-w-full break-all font-mono text-xs text-base-content/60">{workflowId}</span>
      </div>

      {/* 基础信息 */}
      <div className="card bg-base-200 shadow-sm">
        <div className="card-body p-0 divide-y divide-base-300">
          {[
            { label: titleLabel,    value: workflowId },
            { label: '名称',        value: name },
            { label: '描述',        value: description },
            { label: '创建人',      value: createdBy },
            { label: '需求方',      value: requirementFrom },
            { label: '消息路由',     value: groupDisplay },
            { label: '节点数量',    value: `${steps.length} 个` },
          ].filter(r => r.value !== undefined && r.value !== '').map(r => (
            <div key={r.label} className="wfe-detail-row flex items-start px-4 py-2.5 gap-3">
              <span className="text-xs text-base-content/40 w-24 shrink-0 mt-0.5">{r.label}</span>
              <span className="min-w-0 text-sm font-mono text-base-content/80 break-all">{String(r.value)}</span>
            </div>
          ))}
        </div>
      </div>

      {/* 汇报配置 */}
      {reportConfig && (
        <div>
          <div className="text-xs text-base-content/30 mb-2">汇报配置</div>
          <div className="card bg-base-200 shadow-sm">
            <div className="card-body p-0 divide-y divide-base-300">
              {[
                { label: '汇报人',   value: reportConfig.reporter ?? `${createdBy}（默认）` },
                { label: '汇报间隔', value: `${reportConfig.intervalMinutes} 分钟` },
              ].filter(r => r.value).map(r => (
                <div key={r.label} className="wfe-detail-row flex items-start px-4 py-2.5 gap-3">
                  <span className="text-xs text-base-content/40 w-24 shrink-0 mt-0.5">{r.label}</span>
                  <span className="min-w-0 text-sm font-mono text-base-content/80 break-all">{String(r.value)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <p className="text-xs text-base-content/25 select-none">↑ 点击上方节点查看节点配置</p>
    </div>
  )
}
