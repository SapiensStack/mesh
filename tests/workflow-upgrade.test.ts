import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkflowDefinitionJSON } from '../src/db/schema.js'

const mocks = vi.hoisted(() => ({
  directory: '',
  databasePath: `/tmp/wfe-upgrade-${process.pid}.db`,
  send: vi.fn(async () => {}),
  bind: vi.fn(async () => {}),
  release: vi.fn(async () => {}),
  members: new Set<string>(),
  additions: vi.fn(async (_path: string, body: { memberIds: string[] }) => { for (const member of body.memberIds) mocks.members.add(member) }),
  remove: vi.fn(async (_method: string, url: string) => { mocks.members.delete(decodeURIComponent(url.split('/').at(-1)!)) }),
}))

vi.mock('../src/config.js', () => ({ Config: {
  db: { path: mocks.databasePath },
  get taskLibraryPath() { return mocks.directory },
  env: 'test', teamchat: { url: 'http://unused', token: 'test' },
  publicUrl: 'http://unused', internalUrl: 'http://unused',
} }))
vi.mock('../src/teamchat/client.js', () => ({
  sendDirect: mocks.send, sendGroup: mocks.send, getSelfId: () => 'engine', getSelfName: () => 'engine', getUserKind: async () => 'agent',
  bindAgentLeasesToWorkflow: mocks.bind, releaseAgentLeasesByWorkflow: mocks.release,
}))
vi.mock('../src/teamchat/api.js', () => ({
  getTeamchatApi: async () => ({ created_by: 'engine', members: [...mocks.members].map(id => ({ id })) }),
  postTeamchatApi: mocks.additions, requestTeamchatApi: mocks.remove,
}))
vi.mock('../src/teamchat/auto-group.js', () => ({ ensureAutoGroup: async () => undefined, ensureWorkflowAutoGroup: async () => undefined }))
vi.mock('../src/teamchat/auto-group-cleanup.js', () => ({ handleWorkflowEndedAutoGroups: async () => {} }))
vi.mock('../src/teamchat/workflow-ended.js', () => ({ notifyWorkflowEndedOwners: async () => {} }))
vi.mock('../src/monitor/step-reminder.js', () => ({ registerStepReminder: vi.fn(), unregisterStepReminder: vi.fn(), unregisterAllStepReminders: vi.fn() }))
vi.mock('../src/report/service.js', () => ({ registerReportSchedule: vi.fn(), unregisterReportSchedule: vi.fn(), sendWorkflowEndReport: async () => {} }))
import db from '../src/db/index.js'
import * as repo from '../src/db/repository.js'
import { defaultDeps, Scheduler, scheduler } from '../src/engine/scheduler.js'
import { upgradeWorkflow } from '../src/engine/upgrade.js'
import { initWorkflowProgress } from '../src/progress/writer.js'

function definition(workflowId = 'old'): WorkflowDefinitionJSON {
  return {
    workflowId, name: '升级测试', description: '升级测试', createdBy: 'manager', requirementFrom: 'requester',
    steps: [
      { id: 'start', type: 'start', name: '开始', description: '开始' },
      { id: 'implement', type: 'task', name: '实现', description: '实现与验证', owner: 'dev', reminder: {}, dependsOn: ['start'] },
      { id: 'review', type: 'review', name: '检查', description: '交付检查', owner: 'reviewer', reminder: {}, dependsOn: ['implement'] },
      { id: 'condition', type: 'condition', name: '判断', description: '判断', dependsOn: ['review'], when: 'review.output.asExpected == "是"', gotoOnYes: ['end'], gotoOnNo: ['implement'], injectInput: { revisionNote: 'review.output.detail' } },
      { id: 'end', type: 'end', name: '完成', description: '完成', status: 'success' },
    ],
  }
}

function insertTest(old: WorkflowDefinitionJSON, workflowId = 'new'): WorkflowDefinitionJSON {
  const target = structuredClone(old)
  target.workflowId = workflowId
  target.steps.push({ id: 'special-test', type: 'task', name: '专项测试', description: '专项测试', owner: 'tester', reminder: {}, dependsOn: ['implement'] })
  target.steps.find(step => step.id === 'review')!.dependsOn = ['special-test']
  return target
}

function save(target: WorkflowDefinitionJSON) {
  repo.insertDefinition({ workflow_id: target.workflowId, name: target.name, definition: JSON.stringify(target), created_by: target.createdBy, created_at: Date.now(), updated_at: Date.now() })
}

async function waitForStep(instanceId: string, stepId: string, engine = scheduler) {
  await vi.waitFor(() => {
    const state = repo.getStepState(instanceId, stepId)
    expect(state?.status).toBe('dispatched')
    expect(engine._pendingResumes.has(`${instanceId}:${stepId}:${state!.execute_seq}`)).toBe(true)
  })
}

async function complete(instanceId: string, stepId: string, pass = true, engine = scheduler) {
  repo.updateStepStatus(instanceId, stepId, 'completed', { output: stepId === 'review' ? { asExpected: pass ? '是' : '否', detail: '检查结果' } : { status: '成功', detail: '任务结果' } })
  engine.resolveCallback(instanceId, stepId)
  await new Promise(resolve => setTimeout(resolve, 0))
}

function apply(instanceId: string, targetWorkflowId = 'new', expectedWorkflowId = 'old', leaseIds?: string[]) {
  return upgradeWorkflow({ instanceId, targetWorkflowId, expectedWorkflowId, reason: '增加专项测试', callerAgentId: 'manager', leaseIds })
}

describe('运行实例升级（真实 SQLite / scheduler / progress）', () => {
  // 数据库、调度器与文件使用真实实现，群和租约调用使用 mock，避免触达实际成员和外部资源。
  // 每例先独立准备定义与实例，再暂停、应用、恢复；临时目录及 SQLite 文件在钩子中回收。
  afterAll(() => {
    db.close()
    for (const suffix of ['', '-shm', '-wal']) fs.rmSync(`${mocks.databasePath}${suffix}`, { force: true })
  })
  beforeEach(() => {
    mocks.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-upgrade-'))
    db.exec('DELETE FROM edge_states; DELETE FROM step_states; DELETE FROM workflow_instances; DELETE FROM workflow_definitions; DELETE FROM step_auto_groups;')
    vi.clearAllMocks()
    mocks.bind.mockResolvedValue(undefined)
    mocks.send.mockResolvedValue(undefined)
    mocks.members.clear()
  })
  afterEach(async () => {
    const rows = db.prepare("SELECT instance_id FROM workflow_instances WHERE status = 'running'").all() as Array<{ instance_id: string }>
    for (const row of rows) await scheduler.pause(row.instance_id)
    fs.rmSync(mocks.directory, { recursive: true, force: true })
  })

  it('A 执行中插入测试，仅升级指定实例，恢复同轮并走新路径', async () => {
    // A 本轮延续后走新增测试；另一个引用旧定义的实例不受切换影响，也不迁移其进度。
    const old = definition()
    const instanceId = await scheduler.start(old)
    const otherId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await waitForStep(otherId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    const result = await apply(instanceId)
    expect(result.upgrade.synced).toBe(true)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_runtime'").get()).toBeUndefined()
    const stored = db.prepare('SELECT workflow_id, runtime FROM workflow_instances WHERE instance_id = ?').get(instanceId) as { workflow_id: string; runtime: string }
    expect(stored.workflow_id).toBe('new')
    expect(JSON.parse(stored.runtime)).toEqual(repo.getWorkflowRuntime(instanceId))
    expect(repo.getInstance(otherId)?.workflow_id).toBe('old')
    expect(JSON.parse(repo.getDefinition('old')!.definition)).toEqual(old)
    await scheduler.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement')
    expect(repo.getStepState(instanceId, 'implement')?.execute_seq).toBe(0)
    await complete(instanceId, 'implement')
    await waitForStep(instanceId, 'special-test')
    expect(repo.getStepState(instanceId, 'review')).toBeUndefined()
    await complete(instanceId, 'special-test')
    await waitForStep(instanceId, 'review')
    expect(fs.readFileSync(path.join(mocks.directory, instanceId, 'progress.md'), 'utf8')).toContain('专项测试')
  })

  it('只有预建 pending 且未到达的节点可以移除，不改变历史状态', async () => {
    // 连续升级后再模拟运行中重启，确认被移除的 pending 历史行不会再次参与调度。
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    repo.resetStepForLoop(instanceId, 'review')
    await scheduler.pause(instanceId)
    const target = structuredClone(old)
    target.workflowId = 'new'
    target.steps = target.steps.filter(step => step.id !== 'review' && step.id !== 'condition')
    target.steps.find(step => step.id === 'end')!.dependsOn = ['implement']
    save(target)
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    expect(repo.getStepState(instanceId, 'review')?.status).toBe('pending')
    save({ ...target, workflowId: 'newer' })
    expect((await apply(instanceId, 'newer', 'new')).upgrade.synced).toBe(true)
    await scheduler.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement')
    const rebooted = new Scheduler(defaultDeps)
    await rebooted.recoverRunningInstance(instanceId)
    await waitForStep(instanceId, 'implement', rebooted)
    await complete(instanceId, 'implement', true, rebooted)
    await vi.waitFor(() => expect(repo.getInstance(instanceId)?.status).toBe('completed'))
  })

  it('B 已派发时不追补测试；重启、多轮循环及再次升级均按新图推进', async () => {
    // B 已开始则保持本轮原输入；循环回到 A 才执行新增测试，再次升级仍保留当前轮次和输入。
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await complete(instanceId, 'implement')
    await waitForStep(instanceId, 'review')
    await scheduler.pause(instanceId)
    const target = insertTest(old)
    save(target)
    await apply(instanceId)
    const rebooted = new Scheduler(defaultDeps)
    await rebooted.resumePaused(instanceId)
    await waitForStep(instanceId, 'review', rebooted)
    expect(mocks.send).toHaveBeenLastCalledWith('reviewer', expect.stringContaining('### 实现（implement，执行#1）'))
    expect(repo.getStepState(instanceId, 'special-test')).toBeUndefined()
    await complete(instanceId, 'review', false, rebooted)
    await waitForStep(instanceId, 'implement', rebooted)
    expect(repo.getStepState(instanceId, 'implement')?.execute_seq).toBe(1)
    await complete(instanceId, 'implement', true, rebooted)
    await waitForStep(instanceId, 'special-test', rebooted)
    await complete(instanceId, 'special-test', true, rebooted)
    await waitForStep(instanceId, 'review', rebooted)
    await rebooted.pause(instanceId)
    const next = structuredClone(target)
    next.workflowId = 'newer'
    next.name = '再次升级'
    save(next)
    await apply(instanceId, 'newer', 'new')
    const recovered = new Scheduler(defaultDeps)
    await recovered.resumePaused(instanceId)
    await waitForStep(instanceId, 'review', recovered)
    expect(mocks.send).toHaveBeenLastCalledWith('reviewer', expect.stringContaining('### 专项测试（special-test，执行#1）'))
    expect(repo.getStepHistory(instanceId, 'special-test')).toHaveLength(1)
    await complete(instanceId, 'review', true, recovered)
    await vi.waitFor(() => expect(repo.getInstance(instanceId)?.status).toBe('completed'))
    expect(mocks.release).toHaveBeenCalledWith({ workflowInstanceId: instanceId, reason: 'workflow_completed' })
  })

  it('已执行节点 ID、内容、owner 和环境不可更改，旧轮历史不能规避', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    const changed = insertTest(old)
    const step = changed.steps.find(step => step.id === 'implement')!
    if (step.type === 'task') step.owner = 'other'
    save(changed)
    await expect(apply(instanceId)).rejects.toThrow('不能修改已执行节点')
    const moved = insertTest(old, 'moved')
    moved.requirementFrom = 'other'
    save(moved)
    await expect(apply(instanceId, 'moved')).rejects.toThrow('requirementFrom')
    repo.resetStepForLoop(instanceId, 'implement')
    await expect(apply(instanceId)).rejects.toThrow('不能修改已执行节点')
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
  })

  it('租约绑定失败保持旧图，成功后追加至原实例且重试无重复记录', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    mocks.bind.mockRejectedValueOnce(new Error('lease not ready'))
    await expect(apply(instanceId, 'new', 'old', ['lease-1'])).rejects.toThrow('not ready')
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
    expect(repo.getWorkflowRuntime(instanceId)?.upgrades).toHaveLength(0)
    expect((await apply(instanceId, 'new', 'old', ['lease-1'])).upgrade.synced).toBe(true)
    await apply(instanceId, 'new', 'old', ['lease-1'])
    expect(repo.getWorkflowRuntime(instanceId)?.upgrades).toHaveLength(1)
    const content = fs.readFileSync(path.join(mocks.directory, instanceId, 'progress.md'), 'utf8')
    expect(content.match(/## special-test\n/g)).toHaveLength(1)
    expect(content.match(/<!-- wfe-upgrade:/g)).toHaveLength(1)
    expect(mocks.bind).toHaveBeenLastCalledWith(expect.objectContaining({ workflowInstanceId: instanceId, leaseIds: ['lease-1'] }))
  })

  it('增减受管群成员，保留循环成员和人工成员，不回收整实例租约', async () => {
    const old = definition()
    old.groupId = true
    old.steps.push({ id: 'unused', type: 'task', name: '旧任务', description: '旧任务', owner: 'obsolete', reminder: {} })
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    repo.setAutoGroup(instanceId, '__workflow_auto_group__', 'shared')
    for (const member of ['engine', 'manager', 'requester', 'dev', 'reviewer', 'obsolete', 'manual']) mocks.members.add(member)
    await scheduler.pause(instanceId)
    const target = insertTest(old)
    target.steps = target.steps.filter(step => step.id !== 'unused')
    save(target)
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    expect(mocks.members).toEqual(new Set(['engine', 'manager', 'requester', 'dev', 'reviewer', 'tester', 'manual']))
    expect(mocks.release).not.toHaveBeenCalled()
    expect(fs.readFileSync(initWorkflowProgress(instanceId, old.name, []), 'utf8')).toContain('状态：升级后移除／不再执行')
  })

  it('切换事务 CAS 失败不改变关联或记录；升级定义不可覆盖或删除', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    const before = repo.getWorkflowRuntime(instanceId)!
    expect(() => repo.switchWorkflowDefinition(instanceId, 'wrong', 'new', before)).toThrow('已变化')
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
    await apply(instanceId)
    expect(() => repo.deleteDefinition('old')).toThrow('不能删除')
    const row = repo.getDefinition('old')!
    expect(() => repo.upsertDefinition({ ...row, definition: '{}' })).toThrow('不能覆盖')
    expect(repo.getWorkflowRuntime(instanceId)?.upgrades).toHaveLength(1)
  })

  it('文件替换失败及章节缺失均阻止恢复，重试保留历史且补齐章节', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    const progressPath = path.join(mocks.directory, instanceId, 'progress.md')
    fs.appendFileSync(progressPath, '\n已有历史资料，不可丢失\n')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk unavailable') })
    const failed = await apply(instanceId)
    rename.mockRestore()
    expect(failed.upgrade.error).toContain('disk unavailable')
    await expect(scheduler.resumePaused(instanceId)).rejects.toThrow('同步未完成')
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    fs.writeFileSync(progressPath, fs.readFileSync(progressPath, 'utf8').replace('<!-- wfe-step-end:special-test -->', ''))
    await expect(new Scheduler(defaultDeps).resumePaused(instanceId)).rejects.toThrow('进度文件未就绪')
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    expect(fs.readFileSync(progressPath, 'utf8')).toContain('已有历史资料，不可丢失')
    expect(fs.readFileSync(progressPath, 'utf8').match(/## special-test\n/g)).toHaveLength(1)
  })

  it('群增员成功但减员失败时如实保留已完成操作，可幂等重试', async () => {
    const old = definition()
    old.groupId = true
    old.steps.push({ id: 'obsolete', type: 'task', name: '旧', description: '旧', owner: 'obsolete', reminder: {} })
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    repo.setAutoGroup(instanceId, '__workflow_auto_group__', 'shared')
    for (const member of ['engine', 'manager', 'requester', 'dev', 'reviewer', 'obsolete']) mocks.members.add(member)
    const target = insertTest(old)
    target.steps = target.steps.filter(step => step.id !== 'obsolete')
    save(target)
    mocks.remove.mockRejectedValueOnce(new Error('remove failed'))
    expect((await apply(instanceId)).upgrade.synced).toBe(false)
    expect(mocks.members.has('tester')).toBe(true)
    expect(mocks.members.has('obsolete')).toBe(true)
    await expect(scheduler.resumePaused(instanceId)).rejects.toThrow('同步未完成')
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    expect(mocks.members.has('obsolete')).toBe(false)
    expect(mocks.additions).toHaveBeenCalledTimes(1)
  })

  it('旧派发仍在异步收尾时拒绝切换，收尾后可安全升级', async () => {
    let releaseSend!: () => void
    mocks.send.mockImplementationOnce(() => new Promise<void>(resolve => { releaseSend = resolve }))
    const old = definition()
    const instanceId = await scheduler.start(old)
    await vi.waitFor(() => expect(repo.getStepState(instanceId, 'implement')?.status).toBe('dispatched'))
    await scheduler.pause(instanceId)
    save(insertTest(old))
    await expect(apply(instanceId)).rejects.toThrow('仍在收尾')
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
    releaseSend()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
    await scheduler.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement')
    expect(repo.getStepHistory(instanceId, 'implement')).toHaveLength(1)
  })

  it('在途并行汇合拒绝升级，不切换成无法继续的图', async () => {
    const old: WorkflowDefinitionJSON = {
      ...definition(), steps: [
        { id: 'start', type: 'start', name: '开始', description: '开始' },
        { id: 'left', type: 'task', name: '左', description: '左', owner: 'left', reminder: {}, dependsOn: ['start'] },
        { id: 'right', type: 'task', name: '右', description: '右', owner: 'right', reminder: {}, dependsOn: ['start'] },
        { id: 'join', type: 'join', name: '汇合', description: '汇合', dependsOn: ['left', 'right'] },
        { id: 'end', type: 'end', name: '结束', description: '结束', status: 'success', dependsOn: ['join'] },
      ],
    }
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'left')
    await waitForStep(instanceId, 'right')
    await complete(instanceId, 'left')
    await scheduler.pause(instanceId)
    save({ ...old, workflowId: 'new' })
    await expect(apply(instanceId)).rejects.toThrow(/在途并行汇合|依赖无法从当前恢复位置/)
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
  })

  it('新增汇合不能要求已越过的历史分支补执行', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await complete(instanceId, 'implement')
    await waitForStep(instanceId, 'review')
    await scheduler.pause(instanceId)
    const target = structuredClone(old)
    target.workflowId = 'new'
    target.steps = target.steps.filter(step => step.id !== 'condition')
    target.steps.push({ id: 'new-join', type: 'join', name: '汇合', description: '汇合', dependsOn: ['implement', 'review'] })
    target.steps.find(step => step.id === 'end')!.dependsOn = ['new-join']
    save(target)
    await expect(apply(instanceId)).rejects.toThrow('依赖无法从当前恢复位置继续的分支')
    expect(repo.getInstance(instanceId)?.workflow_id).toBe('old')
  })

  it('当前节点删除、重编号、失去后续路径以及非创建者操作均拒绝', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    const target = insertTest(old)
    target.steps = target.steps.filter(step => step.id !== 'implement')
    target.steps.find(step => step.id === 'special-test')!.dependsOn = ['start']
    const condition = target.steps.find(step => step.type === 'condition')!
    if (condition.type === 'condition') condition.gotoOnNo = ['special-test']
    save(target)
    await expect(apply(instanceId)).rejects.toThrow(/恢复节点|不能删除/)
    await expect(upgradeWorkflow({ instanceId, expectedWorkflowId: 'old', targetWorkflowId: 'new', reason: 'unauthorized', callerAgentId: 'other' })).rejects.toThrow('创建者')
    await expect(apply(instanceId, 'new', 'stale')).rejects.toThrow('已变化')
  })

  it('追加绑定期间不能恢复或并发升级', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    let finishBinding!: () => void
    mocks.bind.mockImplementationOnce(() => new Promise<void>(resolve => { finishBinding = resolve }))
    const applying = apply(instanceId, 'new', 'old', ['lease-1'])
    await vi.waitFor(() => expect(mocks.bind).toHaveBeenCalled())
    await expect(scheduler.resumePaused(instanceId)).rejects.toThrow('正在升级')
    await expect(apply(instanceId, 'new', 'old', ['lease-1'])).rejects.toThrow('正在升级')
    expect(scheduler.isUpgrading(instanceId)).toBe(true)
    finishBinding()
    expect((await applying).upgrade.synced).toBe(true)
    expect(scheduler.isUpgrading(instanceId)).toBe(false)
  })

  it('resume 加载旧图期间发生升级时，不得恢复旧调度或越过同步门禁', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    const resuming = scheduler.resumePaused(instanceId)
    const upgrading = apply(instanceId)
    await expect(resuming).rejects.toThrow(/正在升级|定义已变化/)
    expect((await upgrading).upgrade.synced).toBe(true)
    expect(repo.getInstance(instanceId)?.status).toBe('paused')
  })

  it('暂停中断留下活跃状态时拒绝升级；重启后先恢复再暂停可继续', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    db.prepare("UPDATE step_states SET status = 'dispatched' WHERE instance_id = ? AND step_id = 'implement'").run(instanceId)
    save(insertTest(old))
    await expect(apply(instanceId)).rejects.toThrow('暂停尚未完成')
    const rebooted = new Scheduler(defaultDeps)
    await rebooted.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement', rebooted)
    await rebooted.pause(instanceId)
    expect((await apply(instanceId)).upgrade.synced).toBe(true)
  })

  it('升级后回退仍从指定历史节点重做，暂停恢复不误拉起下游旧任务', async () => {
    const old = definition()
    const instanceId = await scheduler.start(old)
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    save(insertTest(old))
    await apply(instanceId)
    await scheduler.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement')
    await complete(instanceId, 'implement')
    await waitForStep(instanceId, 'special-test')
    await complete(instanceId, 'special-test')
    await waitForStep(instanceId, 'review')
    await scheduler.revert(instanceId, 'implement')
    await waitForStep(instanceId, 'implement')
    await scheduler.pause(instanceId)
    const next = insertTest(old, 'newer')
    save(next)
    await apply(instanceId, 'newer', 'new')
    await scheduler.resumePaused(instanceId)
    await waitForStep(instanceId, 'implement')
    expect(repo.getStepState(instanceId, 'review')?.status).toBe('paused')
    expect(repo.getStepState(instanceId, 'implement')?.execute_seq).toBe(1)
  })
})
