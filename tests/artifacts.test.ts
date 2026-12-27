import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/db/repository.js', () => import('./helpers/mock-db.js'))
vi.mock('../src/monitor/step-reminder.js', () => ({ registerStepReminder: vi.fn(), unregisterStepReminder: vi.fn() }))

import * as repo from './helpers/mock-db.js'
import { setTaskLibraryPath } from '../src/config.js'
import { resolveArtifacts } from '../src/progress/artifacts.js'
import { executionDirectory, initExecutionDirectory } from '../src/progress/paths.js'
import { completeTaskStep, getTaskStepInfo } from '../src/task/complete.js'
import { completeReviewStep, getReviewStepInfo } from '../src/review/complete.js'
import { formatUpstreamOutputs, getUpstreamOutputs } from '../src/engine/utils.js'
import { appendTaskProgress, appendReviewProgress, initTaskProgress, initWorkflowProgress } from '../src/progress/writer.js'
import type { TaskOutput, TaskStep, ReviewStep, WorkflowDefinitionJSON } from '../src/db/schema.js'
import { TaskExecutor } from '../src/executors/task.js'
import { ReviewExecutor } from '../src/executors/review.js'
import type { ExecutorContext } from '../src/executors/base.js'
import { buildGraph } from '../src/engine/graph.js'
import { registerStepReminder } from '../src/monitor/step-reminder.js'
import { buildTaskFormatBlock } from '../src/messages/format-templates.js'
import { ConditionExecutor } from '../src/executors/condition.js'

let root: string
const instanceId = 'instance-artifacts'

beforeEach(() => {
  vi.clearAllMocks()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-artifacts-'))
  setTaskLibraryPath(root)
  repo.resetDb()
  const now = Date.now()
  repo.upsertDefinition({
    workflow_id: 'wf-artifacts', name: '交付测试', created_by: 'manager', created_at: now, updated_at: now,
    definition: JSON.stringify({
      workflowId: 'wf-artifacts', name: '交付测试', description: '多轮交付',
      requirementFrom: 'requester', createdBy: 'manager',
      steps: [
        { id: 'task', type: 'task', name: '开发', owner: 'dev', extraReplyFields: [{ name: 'evidence', description: '证据' }] },
        { id: 'review', type: 'review', name: '审批', owner: 'reviewer' },
      ],
    }),
  })
  repo.createInstance({ instance_id: instanceId, workflow_id: 'wf-artifacts', status: 'running', created_by: 'manager', created_at: now, updated_at: now })
  for (const stepId of ['task', 'review']) {
    repo.resetStepForLoop(instanceId, stepId)
    repo.updateStepStatus(instanceId, stepId, 'dispatched')
    initExecutionDirectory(instanceId, stepId, 0)
  }
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function submit(stepId: string, artifacts?: unknown, detail = '本轮结果') {
  return stepId === 'task'
    ? completeTaskStep({ instanceId, stepId, status: '成功', detail, artifacts })
    : completeReviewStep({ instanceId, stepId, asExpected: '是', detail, artifacts })
}

describe('数字额外字段', () => {
  function configureNumberField(typed = true) {
    const row = repo.getDefinition('wf-artifacts')!
    const definition = JSON.parse(row.definition) as WorkflowDefinitionJSON
    const task = definition.steps.find(step => step.id === 'task') as TaskStep
    task.extraReplyFields = [{ name: 'bugCount', description: '待修复 Bug 数', required: true, ...(typed ? { type: 'number' as const } : {}) }]
    repo.upsertDefinition({ ...row, definition: JSON.stringify(definition) })
  }

  it.each([0, 1, '0', '1', '-1.5e1'])('声明数字字段时规范化 %j', value => {
    configureNumberField()
    const output = completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '测试完成', fields: { bugCount: value } })
    expect(output.bugCount).toBe(Number(value))
    expect(repo.getStepOutput(instanceId, 'task')?.bugCount).toBe(Number(value))
  })

  it.each(['', ' ', null, false, [], {}, 'unknown', 'NaN', 'Infinity', '1e999', '0x0', '00', NaN, Infinity])('拒绝无效数字 %j 且不完成节点', value => {
    configureNumberField()
    expect(() => completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '测试完成', fields: { bugCount: value } })).toThrow('必须为有限数字')
    expect(repo.getStepState(instanceId, 'task')?.status).toBe('dispatched')
    expect(repo.getStepOutput(instanceId, 'task')).toBeNull()
  })

  it('未声明类型时保留数字字符串', () => {
    configureNumberField(false)
    const output = completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '测试完成', fields: { bugCount: '0' } })
    expect(output.bugCount).toBe('0')
  })

  it.each([true, false])('提交后严格比较遵循声明类型：%s', async typed => {
    configureNumberField(typed)
    completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '测试完成', fields: { bugCount: '0' } })
    const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
    const gate = {
      id: 'gate', type: 'condition' as const, name: '测试判断', description: '零 Bug 才通过', dependsOn: ['task'],
      when: "task.output.status === '成功' && task.output.bugCount === 0", gotoOnYes: ['end-ok'], gotoOnNo: ['end-fail'],
    }
    definition.steps.push(gate,
      { id: 'end-ok', type: 'end', name: '通过', description: '通过', status: 'success' },
      { id: 'end-fail', type: 'end', name: '未通过', description: '未通过', status: 'failed' })
    repo.resetStepForLoop(instanceId, 'gate')
    const context = {
      instanceId, repo, graph: buildGraph(definition), workflowProgressPath: '/mock/progress.md',
      progress: { updateWorkflow: vi.fn() },
    } as unknown as ExecutorContext
    const result = await new ConditionExecutor().execute(gate, context)
    expect(result).toMatchObject({ kind: 'condition_forward', gotoStepIds: [typed ? 'end-ok' : 'end-fail'] })
  })

  it('进行中可省略必填数字，成功时不能省略', () => {
    configureNumberField()
    completeTaskStep({ instanceId, stepId: 'task', status: '进行中', detail: '测试中' })
    expect(() => completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '测试完成' })).toThrow('缺少必填字段 bugCount')
  })

  it('数字字段回复示例不加引号并说明只是占位', () => {
    const message = buildTaskFormatBlock(instanceId, 'task', 'wfe', '/progress.md', [{ name: 'bugCount', description: '待修复 Bug 数', type: 'number' }])
    expect(message).toContain('"bugCount":0')
    expect(message).not.toContain('"bugCount":"')
    expect(message).toContain('请填写真实值')
  })
})

it('阻塞进展可省略必填交付字段，终态仍须提供交付字段', () => {
  const row = repo.getDefinition('wf-artifacts')!
  const definition = JSON.parse(row.definition) as WorkflowDefinitionJSON
  const task = definition.steps.find(step => step.id === 'task') as TaskStep
  task.extraReplyFields = [{ name: 'evidence', description: '交付证据', required: true }]
  repo.upsertDefinition({ ...row, definition: JSON.stringify(definition) })

  const output = completeTaskStep({ instanceId, stepId: 'task', status: '进行中', detail: '权限不足，已向需求发起人求助' })
  expect(output.status).toBe('进行中')
  expect(output.evidence).toBeUndefined()
  expect(repo.getStepState(instanceId, 'task')?.status).toBe('running')
  expect(() => completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '未提供证据' })).toThrow('缺少必填字段 evidence')
  expect(repo.getStepState(instanceId, 'task')?.status).toBe('running')
  completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '问题已解决', fields: { evidence: '已验证' } })
  expect(repo.getStepState(instanceId, 'task')?.status).toBe('completed')
})

it.each(['dispatched', 'running'] as const)('%s 节点拒绝失败终态且保留原状态和输出', status => {
  const previousOutput = status === 'running' ? { status: '进行中', detail: '等待权限，已求助' } : undefined
  repo.updateStepStatus(instanceId, 'task', status, previousOutput ? { output: previousOutput } : {})
  const previousState = repo.getStepState(instanceId, 'task')
  expect(() => completeTaskStep({ instanceId, stepId: 'task', status: '失败', detail: '缺少权限' })).toThrow('禁止提交 task 失败终态')
  expect(repo.getStepState(instanceId, 'task')).toEqual(previousState)
  expect(repo.getStepOutput(instanceId, 'task')).toEqual(previousOutput ?? null)
  expect(repo.getInstance(instanceId)?.status).toBe('running')
})

describe.each(['task', 'review'])('%s 交付物提交', stepId => {
  it.each([undefined, []])('无文件交付可省略或传空数组：%j', artifacts => {
    expect(submit(stepId, artifacts).artifacts).toEqual(artifacts)
    expect(repo.getStepState(instanceId, stepId)?.status).toBe('completed')
  })

  it.each(['./report.md', 'absolute'])('接受本轮文件并持久化绝对路径：%s', input => {
    const file = path.join(executionDirectory(instanceId, stepId, 0), 'report.md')
    fs.writeFileSync(file, '本轮报告')
    const output = submit(stepId, [{ name: ' 报告 ', path: input === 'absolute' ? file : input }])
    expect(output.artifacts).toEqual([{ name: '报告', path: file }])
    expect(repo.getStepOutput(instanceId, stepId)).toEqual(output)
  })

  it.each([null, {}, [{}], [{ name: '', path: './report.md' }], [{ name: '报告', path: 1 }]])('拒绝错误结构且不更新状态：%j', artifacts => {
    expect(() => submit(stepId, artifacts)).toThrow('artifacts')
    expect(repo.getStepState(instanceId, stepId)?.status).toBe('dispatched')
    expect(repo.getStepOutput(instanceId, stepId)).toBeNull()
  })

  it.each(['missing', 'directory', 'previous-relative', 'previous-absolute', 'sibling-prefix', 'symlink'])('拒绝无效文件且不推进：%s', kind => {
    const directory = executionDirectory(instanceId, stepId, 0)
    let target = './missing.md'
    if (kind === 'directory') target = '.'
    if (kind.startsWith('previous')) {
      repo.resetStepForLoop(instanceId, stepId)
      repo.updateStepStatus(instanceId, stepId, 'dispatched')
      initExecutionDirectory(instanceId, stepId, 1)
      const previousFile = path.join(directory, 'report.md')
      fs.writeFileSync(previousFile, '旧报告')
      target = kind === 'previous-relative' ? '../1/report.md' : previousFile
    }
    if (kind === 'sibling-prefix') {
      fs.mkdirSync(`${directory}-other`)
      target = path.join(`${directory}-other`, 'report.md')
      fs.writeFileSync(target, '其他目录')
    }
    if (kind === 'symlink') {
      const outside = path.join(root, 'outside.md')
      fs.writeFileSync(outside, '外部报告')
      fs.symlinkSync(outside, path.join(directory, 'link.md'))
      target = './link.md'
    }
    expect(() => submit(stepId, [{ name: '报告', path: target }])).toThrow('交付物')
    expect(repo.getStepState(instanceId, stepId)?.status).toBe('dispatched')
    expect(repo.getStepOutput(instanceId, stepId)).toBeNull()
  })

  it('可引用历史参考，但不能把历史文件登记为交付物', () => {
    const reference = path.join(root, 'reference.md')
    fs.writeFileSync(reference, '历史参考资料')
    expect(submit(stepId, undefined, `[参考](${reference}) [外链](https://example.test/report)`).detail)
      .toBe(`[参考](${reference}) [外链](https://example.test/report)`)
  })

  it('同名历史文件不能兜底缺失的本轮链接', () => {
    fs.writeFileSync(path.join(root, instanceId, stepId, 'old.md'), '旧文件')
    expect(() => submit(stepId, undefined, '[报告](./old.md)')).toThrow('本地外链文件无效')
    expect(repo.getStepOutput(instanceId, stepId)).toBeNull()
  })

  it('两轮同名报告独立保存并写入同一份进度文件', () => {
    const workflowPath = initWorkflowProgress(instanceId, '交付测试', [stepId])
    const progressPath = initTaskProgress(instanceId, stepId, '节点', 'owner')
    const files: string[] = []
    for (const executeSeq of [0, 1]) {
      if (executeSeq > 0) {
        repo.resetStepForLoop(instanceId, stepId)
        repo.updateStepStatus(instanceId, stepId, 'dispatched')
      }
      const directory = initExecutionDirectory(instanceId, stepId, executeSeq)
      const file = path.join(directory, 'report.md')
      files.push(file)
      fs.writeFileSync(file, `报告版本${executeSeq + 1}`)
      const output = submit(stepId, [{ name: '报告', path: './report.md' }])
      if ('status' in output) appendTaskProgress(progressPath, workflowPath, stepId, output, executeSeq + 1)
      else appendReviewProgress(progressPath, workflowPath, stepId, output, executeSeq + 1)
      expect(fs.existsSync(path.join(directory, 'progress.md'))).toBe(false)
    }
    expect(repo.getStepHistory(instanceId, stepId).map(state => JSON.parse(state.output!).artifacts[0].path)).toEqual(files)
    for (const file of files) {
      expect(fs.readFileSync(progressPath, 'utf8')).toContain(file)
      expect(fs.readFileSync(workflowPath, 'utf8')).toContain(file)
    }
    expect(fs.readFileSync(files[0], 'utf8')).toBe('报告版本1')
    expect(fs.readFileSync(files[1], 'utf8')).toBe('报告版本2')
    const info = stepId === 'task' ? getTaskStepInfo(instanceId, stepId) : getReviewStepInfo(instanceId, stepId)
    expect(info.executionRound).toBe(2)
    expect(info.artifactDirectory).toBe(path.dirname(files[1]))
    expect(info.output?.artifacts?.[0].path).toBe(files[1])
  })
})

it('允许真实目标仍位于本轮目录的符号链接', () => {
  const directory = executionDirectory(instanceId, 'task', 0)
  const file = path.join(directory, 'report.md')
  fs.writeFileSync(file, '本轮报告')
  fs.symlinkSync(file, path.join(directory, 'link.md'))
  expect(resolveArtifacts([{ name: '报告', path: './link.md' }], directory)).toEqual([{ name: '报告', path: file }])
})

it('额外字段和交付物完整进入进度与上游交接，使用实际轮次', () => {
  const directory = executionDirectory(instanceId, 'task', 0)
  const file = path.join(directory, 'report.md')
  fs.writeFileSync(file, '本轮报告')
  const output: TaskOutput = completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '已完成', fields: { evidence: '[证据](./report.md)' }, artifacts: [{ name: '报告', path: './report.md' }] })
  expect(output.evidence).toBe(`[证据](${file})`)
  const workflowPath = initWorkflowProgress(instanceId, '交付测试', ['task'])
  const progressPath = initTaskProgress(instanceId, 'task', '开发', 'dev')
  appendTaskProgress(progressPath, workflowPath, 'task', output, 1)
  const handoff = formatUpstreamOutputs([{ depId: 'task', name: '开发', execute_seq: 3, output }], instanceId)!
  expect(handoff).toContain('执行#4')
  expect(handoff).toContain(`**上游交付目录（只读参考）：** \`${executionDirectory(instanceId, 'task', 3)}\``)
  expect(handoff).toContain('**status：** 成功')
  for (const content of [handoff, fs.readFileSync(progressPath, 'utf8'), fs.readFileSync(workflowPath, 'utf8')]) {
    expect(content).toContain(`**evidence：** [证据](${file})`)
    expect(content).toContain(`[报告](${file})`)
  }
})

it('仅交接最近 task 的输出，轮次取实际 execute_seq 而非图距离', () => {
  const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
  const upstream = definition.steps.find(step => step.type === 'task')!
  definition.steps.push({ ...upstream, id: 'near', dependsOn: ['task'] }, { ...upstream, id: 'target', dependsOn: ['near'] })
  repo.updateStepStatus(instanceId, 'task', 'completed', { output: { status: '成功', detail: '远端输出' } })
  repo.resetStepForLoop(instanceId, 'near')
  repo.resetStepForLoop(instanceId, 'near')
  repo.resetStepForLoop(instanceId, 'near')
  repo.updateStepStatus(instanceId, 'near', 'completed', { output: { status: '成功', detail: '近端输出' } })
  const graph = buildGraph(definition)
  for (const edge of graph.edges) edge.status = 'passed'
  const outputs = getUpstreamOutputs('target', instanceId, graph, definition, repo)
  expect(outputs.map(item => [item.depId, item.execute_seq])).toEqual([['near', 2]])
})

it('并行汇合保留各分支最近交接，缺失输出不回退到更早环节', () => {
  const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
  const task = definition.steps.find(step => step.id === 'task') as TaskStep
  const review = definition.steps.find(step => step.id === 'review') as ReviewStep
  review.dependsOn = ['task']
  definition.steps.push(
    { ...task, id: 'parallel', dependsOn: ['task'] },
    { ...task, id: 'target', dependsOn: ['review', 'parallel'] },
  )
  completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '更早开发结果' })
  completeReviewStep({ instanceId, stepId: 'review', asExpected: '是', detail: '最近审批结果' })
  repo.resetStepForLoop(instanceId, 'parallel')
  repo.updateStepStatus(instanceId, 'parallel', 'completed', { output: { status: '成功', detail: '并行结果' } })
  const graph = buildGraph(definition)
  for (const edge of graph.edges) edge.status = 'passed'
  const collect = () => getUpstreamOutputs('target', instanceId, graph, definition, repo)
  expect(collect().map(item => item.depId)).toEqual(['parallel', 'review'])
  repo.getStepState(instanceId, 'parallel')!.output = null
  expect(collect().map(item => item.depId)).toEqual(['review'])
  repo.getStepState(instanceId, 'review')!.output = '{invalid-json'
  expect(collect()).toEqual([])
})

describe.each(['task', 'review'])('%s 轮次派发和恢复', stepId => {
  it.each(['dispatch', 'continue', 'restart'])('%s 使用同一当前轮目录且进度采用自身轮次', async mode => {
    repo.resetStepForLoop(instanceId, stepId)
    if (mode !== 'dispatch') repo.updateStepStatus(instanceId, stepId, 'dispatched')
    if (mode === 'continue') repo.pauseStep(instanceId, stepId)
    const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
    const workflowProgressPath = initWorkflowProgress(instanceId, '交付测试', [stepId])
    initTaskProgress(instanceId, stepId, '节点', 'owner')
    const directory = executionDirectory(instanceId, stepId, 1)
    const send = vi.fn(async () => {})
    const progress = {
      initTask: initTaskProgress,
      appendTask: vi.fn(appendTaskProgress),
      appendReview: vi.fn(appendReviewProgress),
      updateWorkflow: vi.fn(),
    }
    const ctx: ExecutorContext = {
      instanceId, definition, workflowProgressPath, workflowStartedAt: Date.now(),
      graph: buildGraph(definition), repo, send, progress, selfName: 'wfe',
      getUserKind: async () => 'agent', continueScene: 'workflow_resume',
      workflowReportPath: path.join(root, instanceId, 'report.md'),
      stepReportPath: currentStepId => path.join(root, instanceId, currentStepId, 'report.md'),
      waitForCallback: async (currentStepId, executeSeq) => {
        expect(currentStepId).toBe(stepId)
        expect(executeSeq).toBe(1)
        expect(fs.statSync(directory).isDirectory()).toBe(true)
        fs.writeFileSync(path.join(directory, 'report.md'), '第二轮交付')
        submit(stepId, [{ name: '报告', path: './report.md' }])
        return 'completed'
      },
    }
    const step = definition.steps.find(item => item.id === stepId)!
    if (step.type === 'task') {
      const executor = new TaskExecutor()
      await (mode === 'restart' ? executor.resume(step, ctx) : executor.execute(step, ctx))
    } else if (step.type === 'review') {
      const executor = new ReviewExecutor()
      await (mode === 'restart' ? executor.resume(step, ctx) : executor.execute(step, ctx))
    }
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][1]).toContain('**当前执行轮次：** 2')
    expect(send.mock.calls[0][1]).toContain(directory)
    expect(registerStepReminder).toHaveBeenCalledWith(expect.objectContaining({ executeSeq: 1 }))
    expect(repo.getStepState(instanceId, stepId)?.execute_seq).toBe(1)
    const append = stepId === 'task' ? progress.appendTask : progress.appendReview
    expect(append).toHaveBeenCalledWith(expect.any(String), workflowProgressPath, stepId, expect.objectContaining({ artifacts: [{ name: '报告', path: path.join(directory, 'report.md') }] }), 2)
    expect(fs.existsSync(path.join(directory, 'progress.md'))).toBe(false)
  })
})

describe.each(['task', 'review'] as const)('%s 接收上游审批交付物', type => {
  it.each(['dispatch', 'continue', 'restart', 'reminder'].flatMap(mode => ['direct', 'condition'].map(route => ({ mode, route }))))('$route/$mode 保留审批结果、实际轮次和本轮产物', async ({ mode, route }) => {
    const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
    const review = definition.steps.find(step => step.id === 'review')!
    review.dependsOn = ['task']
    const target: TaskStep | ReviewStep = { ...review, id: 'target', type, name: '下游节点', dependsOn: [route === 'condition' ? 'gate' : 'review', 'unrelated'], reminder: { intervalMinutes: 1 } }
    definition.steps.push(target, { ...review, id: 'unrelated', name: '旁路审批', dependsOn: ['task'] })
    if (route === 'condition') {
      definition.steps.push({
        id: 'gate', type: 'condition', name: '审批判断', description: '审批后进入下游', dependsOn: ['review'],
        when: 'review.output.asExpected === "是"', gotoOnYes: ['target'], gotoOnNo: ['unrelated'],
      })
      repo.resetStepForLoop(instanceId, 'gate')
      repo.updateStepStatus(instanceId, 'gate', 'completed')
    }
    completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '开发完成' })
    completeReviewStep({ instanceId, stepId: 'review', asExpected: '否', detail: '旧轮审批意见' })
    repo.resetStepForLoop(instanceId, 'review')
    repo.updateStepStatus(instanceId, 'review', 'dispatched')
    const directory = initExecutionDirectory(instanceId, 'review', 1)
    const file = path.join(directory, 'acceptance.md')
    fs.writeFileSync(file, '验收报告')
    const output = completeReviewStep({
      instanceId, stepId: 'review', asExpected: '是', detail: '本轮验收通过',
      artifacts: [{ name: '验收报告', path: './acceptance.md' }],
    })
    repo.resetStepForLoop(instanceId, 'unrelated')
    repo.updateStepStatus(instanceId, 'unrelated', 'completed', {
      output: { asExpected: '是', detail: '不应泄漏的旁路审批' },
    })
    repo.resetStepForLoop(instanceId, 'target')
    if (mode === 'restart') repo.updateStepStatus(instanceId, 'target', 'dispatched')
    if (mode === 'continue') repo.pauseStep(instanceId, 'target')
    const workflowProgressPath = initWorkflowProgress(instanceId, '交付测试', ['task', 'review', 'target'])
    initTaskProgress(instanceId, 'target', '下游节点', target.owner)
    const send = vi.fn<ExecutorContext['send']>(async () => {})
    const graph = buildGraph(definition)
    for (const edge of graph.edges) edge.status = edge.from === 'unrelated' || edge.to === 'unrelated' ? 'skipped' : 'passed'
    const ctx: ExecutorContext = {
      instanceId, definition, workflowProgressPath, workflowStartedAt: Date.now(),
      graph, repo, send, selfName: 'wfe',
      progress: { initTask: initTaskProgress, appendTask: vi.fn(), appendReview: vi.fn(), updateWorkflow: vi.fn() },
      getUserKind: async () => 'agent', continueScene: 'workflow_resume',
      workflowReportPath: path.join(root, instanceId, 'report.md'),
      stepReportPath: stepId => path.join(root, instanceId, stepId, 'report.md'),
      waitForCallback: async () => 'paused',
    }
    if (target.type === 'task') {
      const executor = new TaskExecutor()
      await (mode === 'restart' ? executor.resume(target, ctx) : executor.execute(target, ctx))
    } else {
      const executor = new ReviewExecutor()
      await (mode === 'restart' ? executor.resume(target, ctx) : executor.execute(target, ctx))
    }
    if (mode === 'reminder') {
      const reminders = await vi.importActual<typeof import('../src/monitor/step-reminder.js')>('../src/monitor/step-reminder.js')
      vi.useFakeTimers()
      try {
        reminders.registerStepReminder(vi.mocked(registerStepReminder).mock.calls[0][0])
        await vi.advanceTimersByTimeAsync(60_000)
        expect(send).toHaveBeenCalledTimes(2)
      } finally {
        reminders.unregisterAllStepReminders(instanceId)
        vi.useRealTimers()
      }
    }
    for (const [, message] of send.mock.calls) {
      if (type === 'task') {
        expect(message).toContain('需求发起人 `requester`')
        expect(message).toContain('流程创建者 `manager`')
        expect(message).toContain('不要提交 `status=失败`')
        expect(message).toContain('`status=进行中`')
      }
      expect(message).toContain('审批（review，执行#2）')
      expect(message).toContain(`**上游交付目录（只读参考）：** \`${directory}\``)
      expect(message).not.toContain(`**上游交付目录（只读参考）：** \`${executionDirectory(instanceId, 'task', 0)}\``)
      expect(message).not.toContain(`**上游交付目录（只读参考）：** \`${executionDirectory(instanceId, 'review', 0)}\``)
      expect(message).not.toContain(`**上游交付目录（只读参考）：** \`${executionDirectory(instanceId, 'unrelated', 0)}\``)
      expect(message).toContain('**asExpected：** 是')
      expect(message).toContain(output.detail)
      expect(message).toContain(`[验收报告](${file})`)
      expect(message).not.toContain('旧轮审批意见')
      expect(message).not.toContain('不应泄漏的旁路审批')
      expect(message).not.toContain('**status：** undefined')
      expect(message).not.toContain('开发（task，执行#1）')
      expect(message).not.toContain('开发完成')
      expect(message).toContain('更早环节的输出请查询工作流进度文件')
      expect(message).toContain(workflowProgressPath)
    }
  })
})

it.each(['task', 'review'] as const)('%s 条件回跳交接排除自身，且不沿重置节点的旧边取数', type => {
  const definition = JSON.parse(repo.getDefinition('wf-artifacts')!.definition) as WorkflowDefinitionJSON
  const task = definition.steps.find(step => step.id === 'task') as TaskStep
  const review = definition.steps.find(step => step.id === 'review') as ReviewStep
  review.dependsOn = ['task']
  definition.steps.push({
    id: 'gate', type: 'condition', name: '回跳', description: '测试回跳', dependsOn: ['review'],
    when: 'true', gotoOnYes: [type], gotoOnNo: [],
  })
  completeTaskStep({ instanceId, stepId: 'task', status: '成功', detail: '开发输出' })
  completeReviewStep({ instanceId, stepId: 'review', asExpected: '否', detail: '整改意见' })
  repo.resetStepForLoop(instanceId, 'gate')
  repo.updateStepStatus(instanceId, 'gate', 'completed')
  const graph = buildGraph(definition)
  for (const edge of graph.edges) edge.status = 'passed'
  const collect = () => type === 'task'
    ? getUpstreamOutputs(task.id, instanceId, graph, definition, repo)
    : getUpstreamOutputs(review.id, instanceId, graph, definition, repo)
  expect(collect().map(item => item.depId)).toEqual([type === 'task' ? 'review' : 'task'])
  repo.resetStepForLoop(instanceId, 'gate')
  if (type === 'review') {
    graph.edges.find(edge => edge.from === 'task' && edge.to === 'review')!.status = 'unreach'
  }
  expect(collect()).toEqual([])
})

it('合法 task 额外字段 asExpected 完整保存在输出、进度和交接中', () => {
  const row = repo.getDefinition('wf-artifacts')!
  const definition = JSON.parse(row.definition) as WorkflowDefinitionJSON
  const task = definition.steps.find(step => step.id === 'task') as TaskStep
  task.extraReplyFields = [{ name: 'asExpected', description: '业务预期结果', required: true }]
  repo.upsertDefinition({ ...row, definition: JSON.stringify(definition) })
  const output = completeTaskStep({
    instanceId, stepId: 'task', status: '成功', detail: '已完成', fields: { asExpected: '业务结果值' },
  })
  expect(repo.getStepOutput(instanceId, 'task')).toEqual(output)
  const workflowPath = initWorkflowProgress(instanceId, '交付测试', ['task', 'review'])
  const progressPath = initTaskProgress(instanceId, 'task', '开发', 'dev')
  appendTaskProgress(progressPath, workflowPath, 'task', output, 1)
  const handoff = formatUpstreamOutputs([{ depId: 'task', name: '开发', execute_seq: 0, output }], instanceId)!
  for (const content of [handoff, fs.readFileSync(progressPath, 'utf8'), fs.readFileSync(workflowPath, 'utf8')]) {
    expect(content).toContain('**asExpected：** 业务结果值')
  }
  const reviewPath = initTaskProgress(instanceId, 'review', '审批', 'reviewer')
  appendReviewProgress(reviewPath, workflowPath, 'review', { asExpected: '是', detail: '通过' }, 1)
  expect(fs.readFileSync(reviewPath, 'utf8').match(/asExpected/g)).toHaveLength(1)
})
