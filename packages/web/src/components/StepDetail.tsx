import type {
  WfeStep, TaskStep, ReviewStep, ValidateStep, ConditionStep, JoinStep, EndStep, StepReminder,
} from '../data/sampleDefinition'

const TYPE_LABEL: Record<string, string> = {
  start: '开始节点', end: '结束节点', task: '任务节点',
  review: '审核节点', validate: '验证节点', condition: '条件节点', join: '汇合节点',
}
const TYPE_BADGE: Record<string, string> = {
  start: 'badge-primary', end: 'badge-primary',
  task: 'badge-info', review: 'badge-secondary',
  validate: 'badge-accent', condition: 'badge-warning', join: 'badge-accent',
}

interface Props {
  step: WfeStep | null
  onClose?: () => void
}

type Row = { label: string; value: string | number | undefined }

/** 将节点提醒配置格式化为与当前 intervalMinutes 规范一致的展示文本。 */
function formatReminder(reminder: StepReminder | undefined): string | undefined {
  if (!reminder) return undefined
  return reminder.intervalMinutes === undefined
    ? '30 分钟（默认）'
    : `${reminder.intervalMinutes} 分钟`
}

function buildRows(step: WfeStep): Row[] {
  const base: Row[] = [
    { label: 'ID',       value: step.id },
    { label: '类型',     value: TYPE_LABEL[step.type] ?? step.type },
    { label: '描述',     value: step.description },
    { label: '依赖节点', value: step.dependsOn?.join(', ') || '—' },
    { label: '错误跳转', value: step.onError },
  ]

  switch (step.type) {
    case 'task':
    case 'review': {
      const s = step as TaskStep | ReviewStep
      const rows = [...base,
        { label: '负责人',        value: s.owner },
        { label: '提醒间隔',      value: formatReminder(s.reminder) },
      ]
      if (step.type === 'task') {
        const task = s as TaskStep
        rows.push({
          label: '额外回复字段',
          value: task.extraReplyFields?.length ? JSON.stringify(task.extraReplyFields) : undefined,
        })
      }
      return rows
    }
    case 'validate': {
      const s = step as ValidateStep
      return [...base,
        { label: '验证脚本', value: s.script },
      ]
    }
    case 'condition': {
      const s = step as ConditionStep
      const inject = s.injectInput ? JSON.stringify(s.injectInput) : undefined
      return [...base,
        { label: 'when',        value: s.when },
        { label: 'gotoOnYes',   value: s.gotoOnYes?.join(', ') },
        { label: 'gotoOnNo',    value: s.gotoOnNo?.join(', ')  },
        { label: 'injectInput', value: inject },
      ]
    }
    case 'join': {
      const s = step as JoinStep
      return [...base,
        { label: '提醒间隔', value: formatReminder(s.reminder) },
      ]
    }
    case 'end': {
      const s = step as EndStep
      return [...base,
        { label: '结束状态', value: s.status },
        { label: '原因',     value: s.reason },
      ]
    }
    default:
      return base
  }
}

export default function StepDetail({ step }: Props) {
  if (!step) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-base-content/30 gap-2 select-none">
        <div className="text-3xl">↑</div>
        <div className="text-sm">点击上方节点查看配置详情</div>
      </div>
    )
  }

  const rows = buildRows(step).filter(r => r.value !== undefined && r.value !== '')

  return (
    <div className="flex flex-col h-full p-4 overflow-y-auto gap-4">
      {/* 标题行 */}
      <div className="flex items-center gap-2">
        <span className="font-bold text-sm truncate flex-1">{step.name}</span>
        <span className={`badge badge-sm shrink-0 ${TYPE_BADGE[step.type] ?? 'badge-ghost'}`}>
          {step.type}
        </span>
      </div>

      {/* 字段列表 */}
      <div className="card bg-base-200 shadow-sm">
        <div className="card-body p-0 divide-y divide-base-300">
          {rows.map(r => (
            <div key={r.label} className="wfe-detail-row flex items-start px-4 py-2.5 gap-3">
              <span className="text-xs text-base-content/40 w-24 shrink-0 mt-0.5">{r.label}</span>
              <span className="min-w-0 text-sm font-mono text-base-content/80 break-all">{String(r.value)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
