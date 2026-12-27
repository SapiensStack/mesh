/**
 * 数据库表结构定义
 */

// ── WorkflowTemplate（DB 行结构）────────────────────────────

export type WorkflowTemplate = {
  template_id:  string
  name:         string
  description:  string
  template:     string   // JSON 字符串，WorkflowTemplateJSON
  created_by:   string
  created_at:   number
  updated_at:   number
}

export type WorkflowDefinition = {
  workflow_id: string
  name:        string
  definition:  string   // JSON 字符串
  created_by:  string
  template_id: string | null   // 来源模版 ID，可空
  created_at:  number
  updated_at:  number
}

export type WorkflowInstance = {
  instance_id: string
  workflow_id: string
  status:      'running' | 'paused' | 'completed' | 'failed'
  created_by:  string
  created_at:  number
  updated_at:  number
}

// 每轮执行对应一行（主键为 instance_id + step_id + execute_seq），历史记录完整保留。
// 查询当前状态时取 execute_seq 最大的那行。
export type StepState = {
  instance_id:   string
  step_id:       string
  execute_seq:   number          // 执行轮次，从 0 开始，每次循环回跳递增
  status:        'pending' | 'paused' | 'dispatched' | 'running' | 'completed' | 'failed'
  output:        string | null   // JSON 字符串
  dispatched_at: number | null   // 用于超时检测
  inject_input:  string | null   // JSON 字符串，condition 回跳时注入的额外字段
  created_at:    number          // 记录写入时间，用于按写入顺序排序
}

// 每轮执行产生的边状态事实。与 step_states 一样按 execute_seq 保留历史，
// 恢复内存 graph 时只取 from_step_id 当前最新轮次对应的边状态。
export type EdgeState = {
  instance_id:      string
  // 产生这条边状态的上游节点。
  from_step_id:     string
  // 被这条边影响的下游节点。
  to_step_id:       string
  // 上游节点的执行轮次。边状态必须绑定到 from 节点轮次，避免 revert/loop 后旧分支污染新路径。
  from_execute_seq: number
  // 与内存 Graph.Edge.kind 对齐：普通依赖、condition 分支、异常跳转。
  kind:             'normal' | 'condition' | 'error'
  // 仅 condition 边有 yes/no；normal/error 为 null。
  branch:           'yes' | 'no' | null
  // 与内存 Graph.Edge.status 对齐，用于重启后原样恢复 graph。
  status:           'unreach' | 'passed' | 'skipped'
  updated_at:       number
}

// ── 任务图类型定义 ────────────────────────────────────────────

export type StepType = 'start' | 'task' | 'review' | 'validate' | 'condition' | 'join' | 'end'

export type BaseStep = {
  id:            string
  type:          StepType
  name:          string
  description:   string
  dependsOn?:    string[]
  onError?:      string
}

export type StartStep = BaseStep & {
  type: 'start'
}

// input（workflowProgressPath / taskProgressPath 等）由引擎运行时自动注入，不属于任务图定义字段，故不在此声明。
// output（TaskOutput）是执行结果，存储在 step_states.output（DB 层），见下方 TaskOutput 定义。
/** 节点级定时提醒配置。不填时内建兜底、30 分钟一次。 */
export type StepReminder = {
  intervalMinutes?: number
}

/** 30 分钟一次的内建提醒间隔 */
export const DEFAULT_REMINDER_INTERVAL_MINUTES = 30

export type ExtraReplyField = {
  type?:       'number'
  name:        string    // 字段名，如 "prUrl"
  description: string    // 内容描述，如 "Pull Request 链接"
  required?:   boolean   // 是否必填，默认 false
}

/** Agent 完成节点后向 WFE 提交结果前的确认策略。 */
export type ReplyMode = 'manual' | 'auto'

export type TaskStep = BaseStep & {
  type:              'task'
  owner:             string
  reminder:          StepReminder  // 必填，不配 intervalMinutes 则使用默认 30 分钟
  replyMode?:         ReplyMode     // 默认 manual；auto 表示无需用户确认即可回复 WFE
  extraReplyFields?: ExtraReplyField[]
}

// input 同 TaskStep，由引擎自动注入（含 taskId / executeSeq）。
// output（ReviewOutput）存储在 step_states.output，见下方 ReviewOutput 定义。
export type ReviewStep = BaseStep & {
  type:       'review'
  owner:      string
  reminder:   StepReminder  // 必填，不配 intervalMinutes 则使用默认 30 分钟
  replyMode?: ReplyMode     // 默认 manual；auto 表示无需用户确认即可回复 WFE
}

// input 同 ReviewStep，由引擎自动注入。
// output（ValidateOutput）由引擎执行脚本后自动产出，存储在 step_states.output，见下方 ValidateOutput 定义。
export type ValidateStep = BaseStep & {
  type:   'validate'
  script: string
}

export type ConditionStep = BaseStep & {
  type:        'condition'
  /**
   * 条件表达式，必须是合法的 JavaScript 表达式（返回 truthy/falsy）。
   * 表达式中可用 `stepId.output.field` 引用上游节点的输出字段，引擎会在求值前将其替换为实际值。
   *
   * 示例：
   *   "review-doc.output.asExpected == '是'"
   *   "task-a.output.score >= 60"
   *   "review-doc.output.asExpected == '是' && task-a.output.score >= 60"
   */
  when:        string
  gotoOnYes:   string[]                    // 条件为真时跳转的节点 id 列表（支持多目标并行）
  gotoOnNo:    string[]                    // 条件为假时跳转的节点 id 列表（支持多目标并行）
  injectInput?: Record<string, string>     // 跳转时注入的额外字段（格式：{ targetField: 'stepId.output.field' }）
}

export type JoinStep = BaseStep & {
  type: 'join'
  // 无需额外字段，join 节点存在的唯一意义就是 all 模式（等待所有入边全部完成）
  // reminder 字段天然复用 BaseStep 的 reminder（BaseStep 无 reminder，这里显式声明为可选）
  reminder?: StepReminder
}

export type EndStep = BaseStep & {
  type:   'end'
  status: 'success' | 'failed'
  reason?: string
}

export type WorkflowStep = StartStep | TaskStep | ReviewStep | ValidateStep | ConditionStep | JoinStep | EndStep

export type ReportConfig = {
  reporter?:        string  // 汇报人账号（定时提醒发给谁），不填则兜底使用 createdBy
  intervalMinutes:  number
}

export type WorkflowDefinitionJSON = {
  workflowId:       string
  name:             string
  description:      string
  createdBy:        string
  requirementFrom:  string
  groupId?:         string | true // 字符串表示固定沟通群 ID；boolean true 表示自动建立实例级大群
  reportConfig?:    ReportConfig
  steps:            WorkflowStep[]
}

/** 对外创建工作流时使用的输入结构；workflowId 缺省时由 WFE 自动生成。 */
export type WorkflowDefinitionInput = Omit<WorkflowDefinitionJSON, 'workflowId'> & {
  workflowId?: string
}

// ── step_auto_groups ──────────────────────────────────────────

export type StepAutoGroup = {
  instance_id: string
  step_id:     string
  group_id:    string
  created_at:  number
}

// ── 节点输出类型 ───────────────────────────────────────────────

export type Artifact = {
  name: string
  path: string
}

export type TaskOutput = {
  status: '进行中' | '成功' | '失败'
  detail: string
  artifacts?: Artifact[]
  [key: string]: unknown   // extraReplyFields 额外字段直接打平存储
}

export type ReviewOutput = {
  asExpected: '是' | '否'
  detail:     string
  artifacts?: Artifact[]
}

export type ValidateOutput = {
  asExpected: '是' | '否'
  detail:     string
}

export type StepOutput = TaskOutput | ReviewOutput | ValidateOutput | Record<string, unknown>

// ── WorkflowTemplateJSON ───────────────────────────────────

/**
 * 工作流模版 JSON —— WorkflowDefinitionJSON 的全量可选版本。
 * 可预先定义部分字段（名称、描述、流程骨架等），不做 DAG 校验。
 * 基于模版补全所有必填字段后，可通过 template_save / template_start 走完整的 save/start 流程。
 */
export type WorkflowTemplateJSON = {
  workflowId?:      string
  name?:            string
  description?:     string
  createdBy?:       string
  requirementFrom?: string
  groupId?:         string | true
  reportConfig?:    ReportConfig
  steps?:           WorkflowStep[]
}

// ── ScheduledReminder（定时提醒）─────────────────────────────────

/**
 * 定时提醒状态：
 * - active:    活跃，等待触发
 * - fired:     已触发完毕（一次性触发后 / 周期性达到 maxFires 后）
 * - cancelled: 已被用户主动取消
 */
export type ScheduledReminderStatus = 'active' | 'fired' | 'cancelled'

/** 提醒类型：once 一次性 / recurring 周期性 */
export type ScheduledReminderType = 'once' | 'recurring'

/**
 * 定时提醒 DB 行结构。
 *
 * 独立于 workflow 实例，由 agent 通过 MCP 接口自主创建。
 * 到时间后 WFE 通过 teamchat 向 creator_id 发送提醒消息。
 */
export type ScheduledReminder = {
  id:            string                    // 提醒 ID（UUID）
  creator_id:    string                    // 创建者用户 ID（agent 或人）
  report_to:     string                    // 提醒触发后 agent 应向谁汇报结果（person ID），必填
  title:         string                    // 提醒标题 / 简述
  content:       string | null             // 提醒详细内容（消息正文）
  schedule_type: ScheduledReminderType     // once 一次性 / recurring 周期性
  trigger_at:    number | null             // 一次性提醒的触发时间（Unix ms），once 时必填
  cron_expr:     string | null             // 周期性提醒的 cron 表达式，recurring 时必填
  status:        ScheduledReminderStatus   // 提醒状态
  context:       string | null             // JSON 字符串，agent 自由存放的上下文信息，触发时原样回传
  fired_count:   number                    // 已触发次数
  max_fires:     number | null             // 周期性提醒最大触发次数，null 表示不限
  last_fired_at: number | null             // 上次触发时间（Unix ms）
  group_id:      string | null             // 关联的通知群 ID，提醒消息发送到此群
  created_at:    number                    // 创建时间（Unix ms）
  updated_at:    number                    // 更新时间（Unix ms）
}
/** 实例 runtime JSON 的内部结构，不属于工作流定义语法；节点执行事实仍以 step_states 为准。 */
export interface WorkflowRuntime {
  /** 按群保存引擎受管成员，用于安全减员，不接管任意人工加入人员。 */
  managedMembers?: Record<string, string[]>
  /** 最近暂停或回退确定的恢复节点及轮次，不能仅凭所有 paused 状态推断。 */
  frontier: Array<{ stepId: string; executeSeq: number }>
  /** 来源节点已失效转移的最大轮次，<= 此值的历史边不再用于调度恢复。 */
  edgeCutoffs: Record<string, number>
  /** 按应用顺序追加；保存旧定义引用供同轮输入交接，最新记录负责同步重试门禁。 */
  upgrades: Array<{
    id: string
    from: string
    to: string
    reason: string
    actor: string
    at: number
    /** 本次追加绑定的租约；退群不释放，仍随原实例结束统一回收。 */
    leaseIds: string[]
    /** 此次切换时的恢复快照，不随后续暂停覆盖，用于追溯同轮原输入。 */
    frontier: Array<{ stepId: string; executeSeq: number }>
    /** 只有文件及群同步均成功才为 true；error 保存实际失败原因以支持原参数重试。 */
    synced: boolean
    error?: string
  }>
}
