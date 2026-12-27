/**
 * toolsMeta.ts — WFE MCP 工具元数据（静态列表）
 *
 * 与 tools.ts 里 server.tool() 的注册保持同步。
 * 用于启动上报：直接把 name + description 发给 teamchat，
 * 服务端无需再发起网络扫描即可写入工具市场。
 *
 * 注意：每次在 tools.ts 中增删工具时，同步更新此文件。
 */

export interface McpToolMeta {
  name: string
  description: string
}

const WFE_TOOLS: McpToolMeta[] = [
  {
    name: 'ping',
    description: 'WFE 服务连通性测试。返回服务名称和当前时间，用于验证 MCP 配置是否正确。',
  },
  {
    name: 'workflow_save',
    description: '保存工作流定义到数据库。创建人（createdBy）从鉴权身份自动获取；workflowId 未提供时由 WFE 自动生成，已存在时报错（不允许覆盖）。保存成功后应将预览链接发给需求方 review，通过后再调用 workflow_start 启动。',
  },
  {
    name: 'workflow_delete',
    description: '删除已保存的工作流定义。只有创建者可以删除，且存在运行中实例时不允许删除。',
  },
  {
    name: 'workflow_start',
    description: '按 workflowId 启动已保存的工作流实例。使用临时 agent 时传 leaseIds，WFE 会在调度前绑定租约。',
  },
  {
    name: 'workflow_progress',
    description: '查询工作流实例进展。instanceId 和 workflowId 二选一；传 workflowId 时自动查找最新 running 实例。',
  },
  {
    name: 'workflow_report',
    description: '提交汇报记录。汇报人身份从鉴权自动获取。汇报人整理进展和上级意见后调用，写入 report.md。',
  },
  {
    name: 'workflow_terminate',
    description: '终止一个 running 或 paused 工作流实例。将实例状态标记为 failed，同时停止定时汇报。',
  },
  {
    name: 'workflow_revert',
    description: '将 running 工作流实例 revert 到任一已到达过的目标节点，并从该节点重新开始调度。revert 会暂停目标节点下游仍处于 dispatched/running 的节点，历史记录保留。',
  },
  {
    name: 'workflow_pause',
    description: '暂停当前调用者创建的 running 工作流实例，并暂停所有活跃节点。',
  },
  {
    name: 'workflow_resume',
    description: '恢复当前调用者创建的 paused 工作流实例，并重新派发当前可执行节点。',
  },
  {
    name: 'workflow_upgrade',
    // 与存定义、恢复调度分开：这里只应用升级，同步成功后仍需显式 resume。
    description: '暂停后将原实例切换到已保存的新定义，同步进度、群成员和临时租约；同步完成后显式恢复，失败使用相同参数重试。',
  },
  {
    name: 'workflow_list_instances',
    description: '查询工作流实例列表，不限创建者，支持按状态、workflowId 过滤和分页。',
  },
  {
    name: 'workflow_get_instance',
    description: '查询工作流实例详情，包括实例信息、工作流定义和各节点当前状态。',
  },
  {
    name: 'workflow_step_history',
    description: '查询指定节点的完整执行历史（包括循环回跳的多轮执行记录）。',
  },
  {
    name: 'workflow_template_save',
    description: '保存或更新工作流模版（upsert）。模版是工作流定义的草稿，字段全部可选，不做 DAG 校验。可预先定义流程骨架（步骤顺序和类型），将运行时才确定的字段（如 owner、workflowId）留空，由调用方在 workflow_create_from_template 或 workflow_start_from_template 时补全。',
  },
  {
    name: 'workflow_template_get',
    description: '查询当前调用者创建或 system 公共工作流模版的详情。AI 可先查看模版内容，了解流程骨架，再决定需要补全哪些字段后调用 workflow_create_from_template 或 workflow_start_from_template。',
  },
  {
    name: 'workflow_template_list',
    description: '列出当前调用者创建的工作流模版和 system 公共模版，支持分页。',
  },
  {
    name: 'workflow_create_from_template',
    description: '基于模版 + 补全字段，生成完整工作流定义并保存（不启动）。创建人（createdBy）从鉴权身份自动获取。保存成功后将预览链接发给需求方 review，确认后再调用 workflow_start 启动。overrides 中的字段优先级高于模版，steps 按 step.id 逐节点 merge；workflowId 可省略并由 WFE 自动生成，requirementFrom 必填。',
  },
  {
    name: 'workflow_start_from_template',
    description: '基于模版 + 补全字段，生成完整工作流定义，保存并直接启动。创建人（createdBy）从鉴权身份自动获取。返回 instanceId。overrides 中的字段优先级高于模版，steps 按 step.id 逐节点 merge；workflowId 可省略并由 WFE 自动生成，requirementFrom 必填；使用临时 agent 时传 leaseIds。',
  },
  {
    name: 'reminder_create',
    description: '创建定时提醒。支持一次性提醒（指定时间或延迟分钟数）和周期性提醒（cron 表达式）。创建者身份从鉴权自动获取，到时间后 WFE 会通过 IM 向创建者发送提醒消息。',
  },
  {
    name: 'reminder_list',
    description: '查询当前用户的定时提醒列表，支持按状态过滤。',
  },
  {
    name: 'reminder_cancel',
    description: '取消一个活跃的定时提醒。只能取消自己创建的 active 状态提醒。',
  },
]

/** 返回 WFE 所有 MCP 工具的 name + description 列表 */
export function getMcpToolsMeta(): McpToolMeta[] {
  return WFE_TOOLS
}
