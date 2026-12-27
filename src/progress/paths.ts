import path from 'path'
import fs from 'fs'
import { Config } from '../config.js'

function ensureDirectory(directory: string, mode: number): string {
  fs.mkdirSync(directory, { recursive: true })
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory()) throw new Error(`工作流目录不是普通目录：${directory}`)
  const groupId = process.getegid!()
  if (stat.gid !== groupId) fs.chownSync(directory, stat.uid, groupId)
  fs.chmodSync(directory, mode)
  return directory
}

export function initInstanceDirectory(instanceId: string): string {
  return ensureDirectory(path.join(Config.taskLibraryPath, instanceId), 0o2755)
}

export function initStepDirectory(instanceId: string, stepId: string): string {
  return ensureDirectory(path.join(initInstanceDirectory(instanceId), stepId), 0o2755)
}

export function executionDirectory(instanceId: string, stepId: string, executeSeq: number): string {
  return path.join(Config.taskLibraryPath, instanceId, stepId, 'executions', String(executeSeq + 1))
}

export function initExecutionDirectory(instanceId: string, stepId: string, executeSeq: number): string {
  const stepDirectory = initStepDirectory(instanceId, stepId)
  ensureDirectory(path.join(stepDirectory, 'executions'), 0o2755)
  const directory = executionDirectory(instanceId, stepId, executeSeq)
  return ensureDirectory(directory, 0o2775)
}
