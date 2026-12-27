import type { TaskOutput, ReviewOutput } from '../db/schema.js'

export function formatStepOutput(output: TaskOutput | ReviewOutput): string {
  const resultField = 'status' in output ? 'status' : 'asExpected'
  const fields = Object.entries(output)
    .filter(([key]) => !['detail', resultField, 'artifacts'].includes(key))
    .map(([key, value]) => `**${key}：** ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  const artifacts = output.artifacts?.map(artifact => `- [${artifact.name}](${artifact.path})`) ?? []
  return [output.detail, ...fields, ...(artifacts.length ? ['**本轮交付物：**', ...artifacts] : [])].join('\n\n')
}
