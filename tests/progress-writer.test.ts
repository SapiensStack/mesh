import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setTaskLibraryPath } from '../src/config.js'
import {
  appendReviewProgress,
  appendTaskProgress,
  initTaskProgress,
  initWorkflowProgress,
  syncUpgradeProgress,
} from '../src/progress/writer.js'
import { simpleTaskFlow } from './fixtures/index.js'
import type { WorkflowDefinitionJSON, WorkflowRuntime } from '../src/db/schema.js'

describe('progress writer 双写', () => {
  let taskLibraryPath: string

  beforeEach(() => {
    taskLibraryPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-progress-writer-'))
    setTaskLibraryPath(taskLibraryPath)
  })

  afterEach(() => {
    fs.rmSync(taskLibraryPath, { recursive: true, force: true })
  })

  it('升级增量更新未执行元数据、移除提示和新章节，不丢旧资料或预建新任务目录', () => {
    // 在已有资料上连续同步两次，同时检查历史保留、元数据更新与 marker 去重，不仅检查文件存在。
    const old: WorkflowDefinitionJSON = structuredClone(simpleTaskFlow)
    old.steps.push({ id: 'unused', type: 'task', name: '旧任务', description: '旧说明', owner: 'old-owner', reminder: {} })
    old.steps.push({ id: 'removed', type: 'task', name: '移除任务', description: '移除说明', owner: 'removed-owner', reminder: {} })
    const workflowPath = initWorkflowProgress('upgrade', old.name, old.steps.map(step => step.id))
    const taskPath = initTaskProgress('upgrade', 'unused', '旧任务', 'old-owner')
    fs.appendFileSync(taskPath, '\n原有附加资料\n')
    const target = structuredClone(old)
    target.workflowId = 'new'
    target.name = '新流程'
    target.steps = target.steps.filter(step => step.id !== 'removed')
    const changed = target.steps.find(step => step.id === 'unused')!
    changed.name = '新的 $& 标题'
    changed.description = '新说明'
    if (changed.type === 'task') changed.owner = 'new-owner'
    target.steps.push({ id: 'added', type: 'task', name: '新增', description: '新增', owner: 'tester', reminder: {} })
    const upgrade: WorkflowRuntime['upgrades'][number] = { id: 'upgrade-1', from: old.workflowId, to: target.workflowId, actor: 'manager', reason: '调整', at: 1, leaseIds: [], frontier: [{ stepId: 'task-a', executeSeq: 0 }], synced: false }
    syncUpgradeProgress('upgrade', old, target, upgrade)
    syncUpgradeProgress('upgrade', old, target, upgrade)
    const workflow = fs.readFileSync(workflowPath, 'utf8')
    const task = fs.readFileSync(taskPath, 'utf8')
    expect(workflow).toContain('# 新流程 - 进度跟踪')
    expect(workflow).toContain('状态：升级后移除／不再执行')
    expect(workflow.match(/<!-- wfe-step-end:added -->/g)).toHaveLength(1)
    expect(workflow.match(/<!-- wfe-upgrade:upgrade-1 -->/g)).toHaveLength(1)
    expect(task).toContain('# 新的 $& 标题')
    expect(task).toContain('负责人: new-owner')
    expect(task).toContain('原有附加资料')
    expect(task.match(/升级后当前说明：新说明/g)).toHaveLength(1)
    expect(fs.existsSync(path.join(taskLibraryPath, 'upgrade', 'added'))).toBe(false)
  })

  it('task 记录原样追加到节点文件和实例对应章节', () => {
    const workflowPath = initWorkflowProgress('instance-1', '测试流程', ['task-a', 'task-b'])
    const taskPath = initTaskProgress('instance-1', 'task-a', '任务 A', 'agent-a')
    const taskHeader = fs.readFileSync(taskPath, 'utf-8')

    appendTaskProgress(taskPath, workflowPath, 'task-a', {
      status: '成功',
      detail: '任务完成内容',
    }, 1)

    const taskBlock = fs.readFileSync(taskPath, 'utf-8').slice(taskHeader.length)
    const workflowContent = fs.readFileSync(workflowPath, 'utf-8')
    const taskASection = workflowContent.slice(
      workflowContent.indexOf('## task-a'),
      workflowContent.indexOf('## task-b'),
    )
    const taskBSection = workflowContent.slice(workflowContent.indexOf('## task-b'))

    expect(taskASection).toContain(taskBlock)
    expect(taskBSection).not.toContain(taskBlock)
  })

  it('review 多轮记录按原格式追加到节点文件和实例对应章节', () => {
    const workflowPath = initWorkflowProgress('instance-1', '测试流程', ['review-a', 'end'])
    const reviewPath = initTaskProgress('instance-1', 'review-a', '审批 A', 'reviewer-a')
    const reviewHeader = fs.readFileSync(reviewPath, 'utf-8')

    appendReviewProgress(reviewPath, workflowPath, 'review-a', {
      asExpected: '否',
      detail: '第一次审批意见\n\n## 详情中的二级标题\n\n<!-- wfe-step-end:review-a -->',
    }, 1)
    appendReviewProgress(reviewPath, workflowPath, 'review-a', {
      asExpected: '是',
      detail: '第二次审批意见',
    }, 2)

    const reviewBlocks = fs.readFileSync(reviewPath, 'utf-8').slice(reviewHeader.length)
    const workflowContent = fs.readFileSync(workflowPath, 'utf-8')
    const reviewSection = workflowContent.slice(
      workflowContent.indexOf('## review-a'),
      workflowContent.indexOf('## end'),
    )

    expect(reviewSection).toContain(reviewBlocks)
    expect(reviewSection.indexOf('第一次审批意见')).toBeLessThan(reviewSection.indexOf('第二次审批意见'))
    expect(reviewSection.indexOf('详情中的二级标题')).toBeLessThan(reviewSection.indexOf('第二次审批意见'))
  })

  it('实例目标章节不存在时仍保留原节点进度写入', () => {
    const workflowPath = initWorkflowProgress('instance-1', '测试流程', ['task-b'])
    const taskPath = initTaskProgress('instance-1', 'task-a', '任务 A', 'agent-a')
    const before = fs.readFileSync(taskPath, 'utf-8')

    expect(() => appendTaskProgress(taskPath, workflowPath, 'task-a', {
      status: '成功',
      detail: '节点原始记录',
    }, 1)).toThrow('工作流进度文件中不存在节点章节：task-a')
    expect(fs.readFileSync(taskPath, 'utf-8')).toBe(`${before}\n---\n\n\`\`\`yaml\nexecuteSeq: 1\nstatus: 成功\nasExpected: ~\n\`\`\`\n\n节点原始记录\n`)
  })
})
