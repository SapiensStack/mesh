import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setTaskLibraryPath } from '../src/config.js'
import { executionDirectory, initExecutionDirectory } from '../src/progress/paths.js'
import { initTaskProgress, initWorkflowProgress } from '../src/progress/writer.js'
import { appendStepReport } from '../src/report/writer.js'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-permissions-'))
  setTaskLibraryPath(root)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function expectDirectory(directory: string, mode: number) {
  const stat = fs.statSync(directory)
  expect(stat.mode & 0o7777).toBe(mode)
  expect(stat.gid).toBe(process.getegid!())
}

describe('共享工作流目录权限', () => {
  it.each([0o022, 0o077])('umask=%i 时交付目录仍组可写，状态目录不可写', mask => {
    const previous = process.umask(mask)
    try {
      const directory = initExecutionDirectory('instance', 'task', 0)
      expectDirectory(path.join(root, 'instance'), 0o2755)
      expectDirectory(path.join(root, 'instance', 'task'), 0o2755)
      expectDirectory(path.dirname(directory), 0o2755)
      expectDirectory(directory, 0o2775)
      const file = path.join(directory, 'report.md')
      fs.writeFileSync(file, '报告')
      expect(fs.statSync(file).gid).toBe(process.getegid!())
      expect(fs.statSync(root).mode & 0o7777).toBe(0o700)
    } finally {
      process.umask(previous)
    }
  })

  it('修正当前轮旧目录，保留文件内容且不修改历史轮和旁路节点', () => {
    const current = executionDirectory('instance', 'task', 1)
    const history = executionDirectory('instance', 'task', 0)
    const unrelated = executionDirectory('instance', 'other', 0)
    for (const directory of [current, history, unrelated]) {
      fs.mkdirSync(directory, { recursive: true })
      fs.chmodSync(directory, 0o755)
    }
    const file = path.join(current, 'report.md')
    fs.writeFileSync(file, '已有报告')
    initExecutionDirectory('instance', 'task', 1)
    expectDirectory(current, 0o2775)
    expect(fs.readFileSync(file, 'utf8')).toBe('已有报告')
    expect(fs.statSync(history).mode & 0o7777).toBe(0o755)
    expect(fs.statSync(unrelated).mode & 0o7777).toBe(0o755)
  })

  it('进度和指导意见使用相同的状态目录权限，不开放交付写权限', () => {
    const workflowProgress = initWorkflowProgress('instance', '流程', ['task'])
    const taskProgress = initTaskProgress('instance', 'task', '开发', 'owner')
    appendStepReport({ instanceId: 'instance', stepId: 'review', stepName: '审批', reportNo: 1, reportedAt: 'now', content: '指导意见' })
    for (const stepId of ['task', 'review']) expectDirectory(path.join(root, 'instance', stepId), 0o2755)
    for (const file of [workflowProgress, taskProgress, path.join(root, 'instance', 'review', 'report.md')]) {
      expect(fs.statSync(file).mode & 0o022).toBe(0)
    }
  })

  it('拒绝目录符号链接，避免修改链接指向的共享卷外部路径', () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.chmodSync(outside, 0o700)
    fs.symlinkSync(outside, path.join(root, 'instance'))
    expect(() => initExecutionDirectory('instance', 'task', 0)).toThrow('不是普通目录')
    expect(fs.statSync(outside).mode & 0o7777).toBe(0o700)
  })

  it('权限设置失败时向上抛错，不将不可写目录视为初始化成功', () => {
    vi.spyOn(fs, 'chmodSync').mockImplementation(() => { throw new Error('EPERM') })
    expect(() => initExecutionDirectory('instance', 'task', 0)).toThrow('EPERM')
  })

  it('修正为 WFE 的有效组且保留原属主，chown 失败不吞错', () => {
    const directory = path.join(root, 'instance')
    fs.mkdirSync(directory)
    const stat = fs.lstatSync(directory)
    const originalLstat = fs.lstatSync.bind(fs)
    vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      const result = originalLstat(...args)
      if (args[0] === directory) return Object.assign(result, { gid: process.getegid!() + 1 })
      return result
    })
    const chown = vi.spyOn(fs, 'chownSync').mockImplementation(() => { throw new Error('EPERM chown') })
    expect(() => initExecutionDirectory('instance', 'task', 0)).toThrow('EPERM chown')
    expect(chown).toHaveBeenCalledWith(directory, stat.uid, process.getegid!())
  })
})
