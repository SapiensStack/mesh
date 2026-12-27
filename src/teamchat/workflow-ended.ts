import type { WorkflowDefinitionJSON } from '../db/schema.js'
import { buildWorkflowCompleteMessage } from '../messages/index.js'

export async function notifyWorkflowEndedOwners(params: {
  instanceId: string
  definition: WorkflowDefinitionJSON
  status: 'completed' | 'failed'
  selfName: string
  sendDirect: (to: string, content: string) => Promise<void>
}): Promise<void> {
  const owners = new Set(params.definition.steps.flatMap(step =>
    step.type === 'task' || step.type === 'review' ? [step.owner] : [],
  ))
  const message = buildWorkflowCompleteMessage({
    name: params.definition.name,
    instanceId: params.instanceId,
    status: params.status === 'completed' ? 'success' : 'failed',
    selfName: params.selfName,
  })
  await Promise.all([...owners].map(async owner => {
    try {
      await params.sendDirect(owner, message)
      console.log(`[workflow-ended] notified ${owner}: ${params.instanceId} ${params.status}`)
    } catch (error) {
      console.error(`[workflow-ended] failed to notify ${owner}: ${params.instanceId}`, error)
    }
  }))
}
