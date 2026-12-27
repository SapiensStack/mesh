/**
 * 崩溃恢复：引擎启动时扫描所有 running 实例，调用 scheduler.recoverRunningInstance 恢复执行。
 *
 * scheduler.recoverRunningInstance 内部会：
 *   - 扫描图中所有可执行节点（canExecute === 'yes'，状态为 pending/dispatched/running）
 *   - dispatched 节点：重新注册 waitForCallback，并重新发送催报消息给 Agent
 *   - running 节点：重新触发执行（condition 重新求值）
 *   - pending 节点：直接执行
 */
import { getRunningInstances } from '../db/repository.js'
import { scheduler } from './scheduler.js'

export async function recoverInstances(): Promise<void> {
  const instances = getRunningInstances()
  if (instances.length === 0) {
    console.log('[recovery] no running instances to recover')
    return
  }

  console.log(`[recovery] found ${instances.length} running instance(s), recovering...`)

  for (const instance of instances) {
    console.log(`[recovery] resuming instance: ${instance.instance_id}`)
    await scheduler.recoverRunningInstance(instance.instance_id)
  }
}
