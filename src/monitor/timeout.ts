/**
 * 超时监控：定时扫描 step_states 中正在进行中（dispatched/running）的节点，发催报给 owner
 */
import cron from 'node-cron'
import { getTimedOutSteps, getDefinition, getAutoGroup } from '../db/repository.js'
import { sendDirect, sendGroup, getSelfName } from '../teamchat/client.js'
import { getWorkflowAutoGroupId } from '../teamchat/auto-group.js'
import { Config } from '../config.js'
import type { WorkflowDefinitionJSON, TaskStep, ReviewStep } from '../db/schema.js'
import { buildTimeoutNudgeMessage } from '../messages/index.js'

const TIMEOUT_MS = 3 * 24 * 60 * 60 * 1000  // 默认 3 天

export function startTimeoutMonitor(): void {
  cron.schedule(Config.timeoutCron, async () => {
    console.log('[monitor] scanning for timed-out steps...')
    const timedOut = getTimedOutSteps(TIMEOUT_MS)

    for (const state of timedOut) {
      const defRow = getDefinition(state.workflow_id)
      if (!defRow) continue

      const definition: WorkflowDefinitionJSON = JSON.parse(defRow.definition)
      const step = definition.steps.find(s => s.id === state.step_id)
      if (!step) continue

      const owner = (step as TaskStep | ReviewStep).owner
      if (!owner) continue  // start/condition/end 节点无 owner，跳过

      const msg = buildTimeoutNudgeMessage({
        workflowName: definition.name,
        instanceId:   state.instance_id,
        stepName:     step.name,
        stepId:       state.step_id,
        stepType:     (step as TaskStep | ReviewStep).type,
        selfName:     getSelfName(),
      })
      const workflowAutoGroupId = definition.groupId === true ? getWorkflowAutoGroupId(state.instance_id) : undefined
      if (typeof definition.groupId === 'string') {
        await sendGroup(definition.groupId, `@${owner} ${msg}`)
      } else if (workflowAutoGroupId) {
        await sendGroup(workflowAutoGroupId, `@${owner} ${msg}`)
      } else {
        // 无 groupId 时，优先用该节点的 autoGroup（如有），否则私聊
        const autoGroup = getAutoGroup(state.instance_id, state.step_id)
        if (autoGroup) {
          await sendGroup(autoGroup.group_id, `@${owner} ${msg}`)
        } else {
          await sendDirect(owner, msg)
        }
      }

      console.log(`[monitor] timeout nudge sent to ${owner} for: ${state.instance_id}/${state.step_id}`)
    }
  })

  console.log(`[monitor] timeout monitor started (cron: ${Config.timeoutCron})`)
}
