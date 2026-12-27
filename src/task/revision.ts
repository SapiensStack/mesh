/** Review 打回后的整改结果字段名。 */
export const REVISION_RESPONSE_FIELD_NAME = 'revisionResponse'

/** 判断当前任务轮次是否携带必须处理的打回意见。 */
export function hasRevisionInput(injectInput?: Record<string, string> | null): boolean {
  return Object.values(injectInput ?? {}).some(value => typeof value === 'string' && value.trim().length > 0)
}
