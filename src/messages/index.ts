/**
 * 统一消息模版出口
 *
 * 所有 builder 从此处导出，消费方只需 import from '../messages/index.js'
 *
 * 模版清单：
 *   task.ts          → buildTaskMessage           (#1 #2 #3)
 *   review.ts        → buildReviewMessage         (#4 #6)
 *   workflow.ts      → buildWorkflowCompleteMessage / buildWorkflowErrorMessage
 *                       buildWorkflowTerminatedNotice               (#5 #8 #9)
 *   revert.ts        → buildStepPausedNotice
 *   report.ts        → buildReportReminderMessage                   (#7)
 *   timeout.ts       → buildTimeoutNudgeMessage                     (#13)
 *   callback-error.ts→ buildJsonParseErrorHint / buildTaskFormatErrorHint
 *                       buildReviewFormatErrorHint                  (#10 #11 #12)
 *   callback-success.ts → buildCallbackSuccessMessage
 *   reminder.ts      → buildScheduledReminderMessage                (定时提醒)
 */

export type { ContinueScene, MessageScene, TaskMessageParams } from './task.js'
export type { ReviewMessageParams }                 from './review.js'
export type {
  WorkflowEndParams, WorkflowErrorParams, WorkflowTerminatedNoticeParams,
}                                                   from './workflow.js'
export type { StepPausedNoticeParams }              from './revert.js'
export type { ReportReminderParams }                from './report.js'
export type { TimeoutNudgeParams }                  from './timeout.js'
export type {
  JsonParseErrorParams, TaskFormatErrorParams, TaskFormatErrorKind,
  ReviewFormatErrorParams, ReviewFormatErrorKind,
}                                                   from './callback-error.js'
export type { ScheduledReminderMessageParams }      from './reminder.js'
export type { CallbackSuccessParams }                from './callback-success.js'

export { buildTaskMessage }                         from './task.js'
export { buildReviewMessage }                       from './review.js'
export {
  buildWorkflowCompleteMessage,
  buildWorkflowErrorMessage,
  buildWorkflowTerminatedNotice,
}                                                   from './workflow.js'
export { buildStepPausedNotice }                    from './revert.js'
export { buildReportReminderMessage }               from './report.js'
export { buildTimeoutNudgeMessage }                 from './timeout.js'
export {
  buildStrictCallbackConfirmationHint,
  buildJsonParseErrorHint,
  buildTaskFormatErrorHint,
  buildReviewFormatErrorHint,
}                                                   from './callback-error.js'
export { buildScheduledReminderMessage }            from './reminder.js'
export { buildCallbackSuccessMessage }               from './callback-success.js'
