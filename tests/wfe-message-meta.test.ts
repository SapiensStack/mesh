import { describe, expect, it } from 'vitest'
import { findSabioMeta } from '@sanguinius/sabio-client-sdk'
import {
  buildReviewMessage,
  buildStepPausedNotice,
  buildTaskMessage,
  buildTimeoutNudgeMessage,
  buildWorkflowCompleteMessage,
  buildWorkflowErrorMessage,
  buildWorkflowTerminatedNotice,
} from '../src/messages/index.js'

function readWfeMeta(content: string) {
  const meta = findSabioMeta(content, 'wfe', 1)
  expect(meta).not.toBeNull()
  return meta!.fields
}

const baseMessageParams = {
  instanceId: 'inst_1',
  stepId: 'step_1',
  stepName: '实现协议',
  taskProgressPath: '/tmp/task.md',
  workflowProgressPath: '/tmp/workflow.md',
  workflowReportPath: '/tmp/report.md',
  stepReportPath: '/tmp/step-report.md',
  selfName: 'wfe',
  requirementFrom: 'requester',
  createdBy: 'manager',
}

describe('WFE 消息 meta', () => {
  it('task 和 review 在 meta 中提供显示名称，保留完整技术标识', () => {
    for (const buildMessage of [buildTaskMessage, buildReviewMessage]) {
      const content = buildMessage({
        ...baseMessageParams,
        executeSeq: 0,
        scene: 'dispatch',
        workflowName: '客户导出 · PRODUCT-1144',
        stepName: '开发 / 验证 & 交付',
      })
      expect(readWfeMeta(content)).toMatchObject({
        instanceId: 'inst_1', stepId: 'step_1',
        workflowName: '客户导出 · PRODUCT-1144', stepName: '开发 / 验证 & 交付',
      })
    }
  })

  it.each(['dispatch', 'resume', 'continue', 'reminder'] as const)('%s 消息包含阻塞汇报与求助规则', (scene) => {
    for (const replyMode of ['auto', 'manual'] as const) {
      const content = buildTaskMessage({
        ...baseMessageParams,
        executeSeq: 0,
        scene,
        replyMode,
        injectInput: { revisionNote: '补齐验收证据' },
      })
      expect(content).toContain('不要提交 `status=失败`')
      expect(content).toContain('`status=进行中`')
      expect(content).toContain('需求发起人 `requester`')
      expect(content).toContain('同时知会流程创建者 `manager`')
      expect(content).toContain('满足完成条件才能回复成功')
      expect(content).toContain('引擎禁止提交 `失败` 终态')
      expect(content).not.toContain('无法处理时应提交失败')
    }
  })

  it('真人表单消息也提供求助规则，发起人与创建者相同时不重复知会', () => {
    const content = buildTaskMessage({
      ...baseMessageParams,
      executeSeq: 0,
      scene: 'dispatch',
      taskFormUrl: 'https://wfe.example.com/task',
      createdBy: 'requester',
    })
    expect(content).toContain('需求发起人 `requester`')
    expect(content).toContain('`status=进行中`')
    expect(content).toContain('https://wfe.example.com/task')
    expect(content).not.toContain('同时知会流程创建者')
  })

  it('task 和 review 派发消息携带完整节点上下文', () => {
    expect(readWfeMeta(buildTaskMessage({
      executeSeq: 0,
      ...baseMessageParams,
      scene: 'dispatch',
      replyMode: 'auto',
    }))).toMatchObject({ type: 'task', event: 'dispatch', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })

    expect(readWfeMeta(buildReviewMessage({
      executeSeq: 0,
      ...baseMessageParams,
      scene: 'resume',
    }))).toMatchObject({ type: 'review', event: 'resume', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })
  })

  it('task 和 review 消息在正文中声明回复模式', () => {
    expect(buildTaskMessage({
      executeSeq: 0,
      ...baseMessageParams,
      scene: 'dispatch',
      replyMode: 'auto',
    })).toContain('**回复模式：自动。**')

    expect(buildReviewMessage({
      executeSeq: 0,
      ...baseMessageParams,
      scene: 'dispatch',
    })).toContain('**回复模式：手动。**')
  })

  it('task 和 review 目标节点消息保留回滚原因原文', () => {
    const revertReason = '验收未通过：\n1. 修正字段映射\n2. 补充异常场景'

    for (const content of [
      buildTaskMessage({
        executeSeq: 0,
        ...baseMessageParams,
        scene: 'dispatch',
        revertReason,
        revertedBy: 'manager',
      }),
      buildReviewMessage({
        executeSeq: 0,
        ...baseMessageParams,
        scene: 'dispatch',
        revertReason,
        revertedBy: 'manager',
      }),
    ]) {
      expect(content).toContain('**回滚原因（原文）：**')
      expect(content).toContain(revertReason)
      expect(content).toContain('**操作人：** manager')
    }
  })

  it('节点定向的超时、暂停和终止消息保留节点类型与 ID', () => {
    expect(readWfeMeta(buildTimeoutNudgeMessage({
      workflowName: '协议改造',
      instanceId: 'inst_1',
      stepId: 'step_1',
      stepName: '实现协议',
      stepType: 'review',
      selfName: 'wfe',
    }))).toMatchObject({ type: 'review', event: 'timeout', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })

    expect(readWfeMeta(buildStepPausedNotice({
      instanceId: 'inst_1',
      targetStepId: 'step_0',
      step: {
        id: 'step_1',
        type: 'task',
        name: '实现协议',
        description: '实现消息元数据协议',
        owner: 'developer',
        reminder: {},
      },
      selfName: 'wfe',
    }))).toMatchObject({ type: 'task', event: 'paused', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })

    expect(readWfeMeta(buildWorkflowTerminatedNotice({
      name: '协议改造',
      instanceId: 'inst_1',
      stepId: 'step_1',
      stepType: 'task',
      stepName: '实现协议',
      selfName: 'wfe',
    }))).toMatchObject({ type: 'task', event: 'failed', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })
  })

  it('工作流级完成和异常消息标记为 workflow 类型', () => {
    expect(readWfeMeta(buildWorkflowCompleteMessage({
      name: '协议改造',
      instanceId: 'inst_1',
      status: 'success',
      selfName: 'wfe',
    }))).toMatchObject({ type: 'workflow', event: 'completed', instanceId: 'inst_1', stepId: '', selfName: 'wfe' })

    expect(readWfeMeta(buildWorkflowErrorMessage({
      name: '协议改造',
      instanceId: 'inst_1',
      stepId: 'step_1',
      stepName: '实现协议',
      error: new Error('failed'),
      selfName: 'wfe',
    }))).toMatchObject({ type: 'workflow', event: 'error', instanceId: 'inst_1', stepId: 'step_1', selfName: 'wfe' })
  })
})
