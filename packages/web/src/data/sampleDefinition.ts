// ── 类型定义（与 wfe/src/db/schema.ts 保持同步） ───────────────────────────

export type StepReminder = {
  intervalMinutes?: number   // 从节点提醒注册时起计算；不填时内建每 30 分钟一次
}

export type ExtraReplyField = {
  name: string
  description: string
  required?: boolean
}

export type ReplyMode = 'manual' | 'auto'

export type StartStep = {
  id: string; name: string; description: string; type: 'start'
  dependsOn?: string[]; onError?: string
}

export type TaskStep = {
  id: string; name: string; description: string; type: 'task'
  owner: string
  reminder: StepReminder
  replyMode?: ReplyMode
  extraReplyFields?: ExtraReplyField[]
  dependsOn?: string[]; onError?: string
}

export type ReviewStep = {
  id: string; name: string; description: string; type: 'review'
  owner: string
  reminder: StepReminder
  replyMode?: ReplyMode
  dependsOn?: string[]; onError?: string
}

export type ValidateStep = {
  id: string; name: string; description: string; type: 'validate'
  script: string
  dependsOn?: string[]; onError?: string
}

export type ConditionStep = {
  id: string; name: string; description: string; type: 'condition'
  when: string                          // 条件表达式，格式：stepId.field == 值
  gotoOnYes: string[]
  gotoOnNo: string[]
  injectInput?: Record<string, string>  // 格式：{ targetField: 'stepId.field' }
  dependsOn?: string[]; onError?: string
}

export type JoinStep = {
  id: string; name: string; description: string; type: 'join'
  reminder?: StepReminder
  dependsOn?: string[]; onError?: string
}

export type EndStep = {
  id: string; name: string; description: string; type: 'end'
  status: 'success' | 'failed'
  reason?: string
  dependsOn?: string[]; onError?: string
}

export type WfeStep = StartStep | TaskStep | ReviewStep | ValidateStep | ConditionStep | JoinStep | EndStep

export type ReportConfig = {
  reporter?: string        // 汇报人账号，不填则兜底使用 createdBy
  intervalMinutes: number  // 基于 workflow 开始时间计算的汇报间隔
}

export interface WfeDefinition {
  workflowId:       string
  name:             string
  description:      string
  createdBy:        string
  requirementFrom:  string   // 需求方账号
  groupId?:         string | true // 固定沟通群 ID，或 true 表示自动建立实例级大群
  reportConfig?:    ReportConfig
  steps:            WfeStep[]
}
