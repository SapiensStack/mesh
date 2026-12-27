/**
 * 测试用工作流定义 fixtures
 *
 * 分类：
 *   valid/   - 合法定义（validateDefinition 应通过）
 *   invalid/ - 非法定义（validateDefinition 应抛出异常）
 *
 * 边完全由以下字段声明：
 *   dependsOn   → normal 边
 *   gotoOnYes / gotoOnNo → condition 边
 *   onError     → error 边
 * start 节点无入边，直接可执行。
 */
import type { WorkflowDefinitionJSON } from '../../src/db/schema.js'

// ═══════════════════════════════════════════════════════════════
// 合法定义
// ═══════════════════════════════════════════════════════════════

// ── V1：简单顺序，无 condition，无 end-fail ────────────────────
/**
 * start → task-a → end-ok
 */
export const simpleTaskFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-simple-task',
  name: '简单任务流程',
  description: '简单顺序执行流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',     description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '执行任务A', description: '执行任务', owner: 'qa',       dependsOn: ['start'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点',      status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── V2：简单顺序 + onError → end-fail ─────────────────────────
/**
 * start → task-a → end-ok
 *             └──(onError)──→ end-fail
 */
export const onErrorFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-on-error',
  name: '异常处理流程',
  description: '带异常处理的顺序流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始',     description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '执行任务', description: '执行任务', owner: 'qa',  dependsOn: ['start'], onError: 'end-fail', reminder: {} },
    { id: 'end-ok',   type: 'end',   name: '成功', description: '结束节点',     status: 'success', dependsOn: ['task-a'] },
    { id: 'end-fail', type: 'end',   name: '失败', description: '结束节点',     status: 'failed',  reason: '任务执行失败' },
  ],
}

// ── V3：有 condition，无循环回跳，有 end-fail ──────────────────────────────────────────────────────────────────────────
/**
 * start → task-a → cond-a → end-ok   (yes)
 *                         → end-fail (no)
 */
export const conditionForwardFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-cond-forward',
  name: 'condition 向前跳转流程',
  description: '条件节点向前跳转流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始',     description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '执行任务', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断结果', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['end-fail'],
      dependsOn: ['task-a'],
    },
    { id: 'end-ok',   type: 'end', name: '成功', description: '结束节点',   status: 'success' },
    { id: 'end-fail', type: 'end', name: '未通过', description: '结束节点', status: 'failed' },
  ],
}

// ── V4：有 condition，无循环，有 end-fail ──────────────────────
/**
 * start → task-a → review-a → cond-a → end-ok   (是)
 *                                     → end-fail (否)
 */
export const reviewPassFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-review-pass',
  name: '审批通过流程',
  description: '含审批节点的流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',     name: '开始',         description: '流程入口' },
    { id: 'task-a',   type: 'task',      name: '执行任务', description: '执行任务',     owner: 'qa',      dependsOn: ['start'], reminder: {} },
    { id: 'review-a', type: 'review',    name: '审批', description: '审批节点',         owner: 'BOSS',  dependsOn: ['task-a'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断审批结果', description: '条件判断',
      when: 'review-a.output.asExpected == "是"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['end-fail'],
      dependsOn: ['review-a'],
    },
    { id: 'end-ok',   type: 'end', name: '成功', description: '结束节点', status: 'success' },
    { id: 'end-fail', type: 'end', name: '失败', description: '结束节点', status: 'failed',  reason: '审批未通过' },
  ],
}

// ── V5：有 condition，有循环回跳，无 end-fail ──────────────────
/**
 * start → task-a → review-a → cond-a → end-ok (是)
 *           ↑          └──────────────→ task-a (否，注入 revisionNote)
 */
export const reviewLoopFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-review-loop',
  name: '审批循环流程',
  description: '审批打回循环重做流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',     name: '开始',     description: '流程入口' },
    { id: 'task-a',   type: 'task',      name: '执行任务', description: '执行任务', owner: 'qa',     dependsOn: ['start'], reminder: {} },
    { id: 'review-a', type: 'review',    name: '审批', description: '审批节点',     owner: 'BOSS', dependsOn: ['task-a'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断审批', description: '条件判断',
      when: 'review-a.output.asExpected == "是"',
      gotoOnYes:   ['end-ok'],
      gotoOnNo:    ['task-a'],
      injectInput: { revisionNote: 'review-a.output.detail' },
      dependsOn:   ['review-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束节点', status: 'success' },
  ],
}

// ── V6：有 condition，有循环回跳，有 end-fail（onError）────────
/**
 * start → task-a → review-a → cond-a → end-ok  (是，forward)
 *           ↑                        → task-a   (否，回跳，含 revisionNote)
 *           └──(onError)─────────────→ end-fail
 */
export const reviewLoopWithFailFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-review-loop-fail',
  name: '审批循环含失败出口流程',
  description: '审批循环含失败出口流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',     name: '开始',     description: '流程入口' },
    { id: 'task-a',   type: 'task',      name: '执行任务', description: '执行任务', owner: 'qa',     dependsOn: ['start'], onError: 'end-fail', reminder: {} },
    { id: 'review-a', type: 'review',    name: '审批', description: '审批节点',     owner: 'BOSS', dependsOn: ['task-a'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断审批', description: '条件判断',
      when: 'review-a.output.asExpected == "是"',
      gotoOnYes:   ['end-ok'],
      gotoOnNo:    ['task-a'],
      injectInput: { revisionNote: 'review-a.output.detail' },
      dependsOn:   ['review-a'],
    },
    { id: 'end-ok',   type: 'end', name: '成功', description: '结束节点', status: 'success' },
    { id: 'end-fail', type: 'end', name: '失败', description: '结束节点', status: 'failed', reason: '任务异常' },
  ],
}
// ── V7：多个 condition + 嵌套循环回跳 ────────────────────────
/**
 * 内层循环：cond-b 不通过 → 回跳 task-b
 * 外层循环：cond-a 不通过 → 回跳 task-a（范围包含内层）
 *
 * start → task-a → task-b → review-b → cond-b ─(否)─→ task-b       （内层回跳）
 *   ↑        ↑                                ─(是)─→ review-a → cond-a ─(否)─→ task-a  （外层回跳）
 *            └────────────────────────────────────────────────────────────────────┘
 *                                                                     ─(是)─→ end-ok
 */
export const multiConditionLoopFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-multi-cond-loop',
  name: '多 condition 嵌套循环流程',
  description: '多条件嵌套循环回跳流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',  name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',   name: '任务A', description: '执行任务',  owner: 'qa',     dependsOn: ['start'], reminder: {} },
    { id: 'task-b',   type: 'task',   name: '任务B', description: '执行任务',  owner: 'qa',     dependsOn: ['task-a'], reminder: {} },
    { id: 'review-b', type: 'review', name: '审批B', description: '审批节点',  owner: 'BOSS', dependsOn: ['task-b'], reminder: {} },
    {
      id: 'cond-b', type: 'condition', name: '内层判断', description: '条件判断',
      when: 'review-b.output.asExpected == "是"',
      gotoOnYes:   ['review-a'],
      gotoOnNo:    ['task-b'],
      injectInput: { revisionNote: 'review-b.output.detail' },
      dependsOn:   ['review-b'],
    },
    { id: 'review-a', type: 'review', name: '审批A', description: '审批节点',  owner: 'BOSS', dependsOn: ['cond-b'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '外层判断', description: '条件判断',
      when: 'review-a.output.asExpected == "是"',
      gotoOnYes:   ['end-ok'],
      gotoOnNo:    ['task-a'],
      injectInput: { revisionNote: 'review-a.output.detail' },
      dependsOn:   ['review-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束节点', status: 'success' },
  ],
}

// ── V8：节点存在多条入边（diamond 汇聚，无循环） ───────────────
/**
 * start → cond-a → task-b ─┐
 *                → task-c ─┴→ task-d → end-ok
 *
 * 注意：task-d 依赖 task-b 和 task-c（多条 normal 入边）
 * 但 task-b 和 task-c 各自只有一条 normal 出边，合法
 */
export const multiInEdgeFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-multi-in-edge',
  name: '多入边汇聚流程',
  description: '多入边汇聚并行流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'task-b', type: 'task',  name: '任务B', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c', type: 'task',  name: '任务C', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    // task-d 有两条 normal 入边（task-b 和 task-c），合法
    { id: 'task-d', type: 'task',  name: '汇总', description: '执行任务',  owner: 'qa', dependsOn: ['task-b', 'task-c'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点',  status: 'success', dependsOn: ['task-d'] },
  ],
}

// ── V9：多入边 + end-fail ──────────────────────────────────────
/**
 * 同 V8，但 task-a 有 onError → end-fail
 */
export const multiInEdgeWithFailFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-multi-in-edge-fail',
  name: '多入边含失败出口流程',
  description: '多入边含失败出口流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], onError: 'end-fail', reminder: {} },
    { id: 'task-b',   type: 'task',  name: '任务B', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c',   type: 'task',  name: '任务C', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-d',   type: 'task',  name: '汇总', description: '执行任务',  owner: 'qa', dependsOn: ['task-b', 'task-c'], reminder: {} },
    { id: 'end-ok',   type: 'end',   name: '成功', description: '结束节点',  status: 'success', dependsOn: ['task-d'] },
    { id: 'end-fail', type: 'end',   name: '失败', description: '结束节点',  status: 'failed',  reason: '任务异常' },
  ],
}

// ── V10：condition 带 onError ──────────────────────────────────
/**
 * start → task-a → cond-a → end-ok  (yes)
 *                         → end-fail (no)
 *              └──(onError)──→ end-fail  (when 解析失败)
 */
export const conditionNoMatchFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-cond-no-match',
  name: '条件无匹配流程',
  description: '条件无匹配时走 onError 的流程',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',     name: '开始',     description: '流程入口' },
    { id: 'task-a',   type: 'task',      name: '执行任务', description: '执行任务', owner: 'qa',  dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '条件判断', description: '条件判断', onError: 'end-fail',
      when: 'task-a.output.status == "不存在的值"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['end-fail'],
      dependsOn: ['task-a'],
    },
    { id: 'end-ok',   type: 'end', name: '成功', description: '结束节点', status: 'success' },
    { id: 'end-fail', type: 'end', name: '失败', description: '结束节点', status: 'failed',  reason: '条件无匹配' },
  ],
}


// ── V11：condition gotoOn 目标同时声明 dependsOn（复现重复边 bug）────────────────
/**
 * 场景：condition 的 gotoOnYes/gotoOnNo 目标节点，同时在 dependsOn 里声明了相同的上游节点。
 * 此时 buildGraph 不应产生重复边（normal + condition 各一条），
 * 应只保留 condition 边，并能正确跟进到对应 end 节点。
 *
 * start → task-a → cond-a ──(Yes)──→ end-ok
 *                         └──(No)───→ end-fail
 * end-ok / end-fail 同时声明 dependsOn: ['cond-a']（与 gotoOn 重叠）
 */
export const conditionWithDependsOnEndFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-cond-dependson-end',
  name: 'condition 目标节点共用 dependsOn 流程',
  description: 'gotoOnYes/gotoOnNo 目标节点同时声明 dependsOn',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '执行任务', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断结果', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['end-fail'],
      dependsOn: ['task-a'],
    },
    // end 节点同时声明 dependsOn，与 gotoOn 重叠：这是 bug 触发条件
    { id: 'end-ok',   type: 'end', name: '成功',  description: '结束节点', status: 'success', dependsOn: ['cond-a'] },
    { id: 'end-fail', type: 'end', name: '未通过', description: '结束节点', status: 'failed',  dependsOn: ['cond-a'] },
  ],
}

// ── V12：condition 未命中分支经中间节点传播 skipped 到 join ─────
/**
 * start → task-a → cond-a ─(yes)→ task-b ─┐
 *                         └(no) → task-c ─┴→ join-1 → end-ok
 *
 * 当 yes 命中时，task-c 不写 step_states，但 task-c → join-1 的 skipped
 * 仍需要持久化，保证重启后 join 不会等待已跳过的分支。
 */
export const conditionSkipThroughJoinFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-cond-skip-through-join',
  name: 'condition skipped 传播到 join 流程',
  description: 'condition 未命中分支经过中间节点传播 skipped 到 join',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断结果', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['task-b'],
      gotoOnNo:  ['task-c'],
      dependsOn: ['task-a'],
    },
    { id: 'task-b', type: 'task', name: '任务B', description: '执行任务', owner: 'qa', reminder: {} },
    { id: 'task-c', type: 'task', name: '任务C', description: '执行任务', owner: 'qa', reminder: {} },
    { id: 'join-1', type: 'join', name: '汇合', description: '汇合节点', dependsOn: ['task-b', 'task-c'] },
    { id: 'end-ok', type: 'end',  name: '成功', description: '结束节点', status: 'success', dependsOn: ['join-1'] },
  ],
}

// ═══════════════════════════════════════════════════════════════
// 非法定义（validateDefinition 应抛出异常）
// ═══════════════════════════════════════════════════════════════

// ── I1：step id 重复 ───────────────────────────────────────────
export const dupStepIdFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-dup-id',
  name: '非法：step id 重复',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'task-a', type: 'task',  name: '任务A副本', description: '执行任务', owner: 'qa', dependsOn: ['start'] , reminder: {}}, // 重复
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点', status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── I2：缺少 start 节点 ────────────────────────────────────────
export const noStartFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-no-start',
  name: '非法：缺少 start 节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'task-a', type: 'task', name: '任务A', description: '执行任务', owner: 'qa', reminder: {} },
    { id: 'end-ok', type: 'end',  name: '成功', description: '结束节点',  status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── I3：多个 start 节点 ────────────────────────────────────────
export const multiStartFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-multi-start',
  name: '非法：多个 start 节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start-a', type: 'start', name: '开始A', description: '流程入口A' },
    { id: 'start-b', type: 'start', name: '开始B', description: '流程入口B' },
    { id: 'task-a',  type: 'task',  name: '任务A', description: '执行任务',  owner: 'qa', dependsOn: ['start-a'], reminder: {} },
    { id: 'end-ok',  type: 'end',   name: '成功', description: '结束节点',   status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── I4：start 节点有入边 ───────────────────────────────────────
// start 声明 dependsOn，形成一条指向它的 normal 入边
export const startHasInEdgeFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-start-in-edge',
  name: '非法：start 节点有入边',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'task-a', type: 'task',  name: '任务A（伪上游）', description: '伪上游任务', owner: 'qa', reminder: {} },
    { id: 'start',  type: 'start', name: '开始', description: '流程入口', dependsOn: ['task-a'] } as any,
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点', status: 'success', dependsOn: ['start'] },
  ],
}

// ── I5：缺少 end 节点 ─────────────────────────────────────────
export const noEndFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-no-end',
  name: '非法：缺少 end 节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',     description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '执行任务', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    // 没有 end 节点
  ],
}

// ── I6：悬空引用 - dependsOn ──────────────────────────────────
export const danglingDependsOnFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-dangling-depends',
  name: '非法：dependsOn 引用不存在节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start', 'ghost-node'] , reminder: {}}, // ghost-node 不存在
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点', status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── I7：悬空引用 - gotoOnYes ──────────────────────────────────
export const danglingGotoYesFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-dangling-goto-yes',
  name: '非法：gotoOnYes 引用不存在节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['ghost-yes'], // 不存在
      gotoOnNo:  ['end-fail'],
      dependsOn: ['task-a'],
    },
    { id: 'end-fail', type: 'end', name: '失败', description: '结束节点', status: 'failed' },
  ],
}

// ── I8：悬空引用 - gotoOnNo ───────────────────────────────────
export const danglingGotoNoFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-dangling-goto-no',
  name: '非法：gotoOnNo 引用不存在节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['ghost-no'], // 不存在
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束节点', status: 'success' },
  ],
}

// ── I9：悬空引用 - onError ────────────────────────────────────
export const danglingOnErrorFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-dangling-onerror',
  name: '非法：onError 引用不存在节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], onError: 'ghost-err' , reminder: {}}, // 不存在
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点', status: 'success', dependsOn: ['task-a'] },
  ],
}

// ── I10：原来的"非法：normal 出边 > 1"，现已合法（fan-out 放开）────────────────
// task-a 同时被 task-b 和 task-c 依赖（fan-out），合法定义，validateDefinition 应通过
// 但这里没有 join 节点，end-ok 有两条 normal 入边，只要任意一条 passed 就会触发（any 语义）
// 此 fixture 用于测试"放开 fan-out 限制后，validateDefinition 不再报错"
export const multiNormalOutEdgeFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-multi-normal-out',
  name: '合法：fan-out（普通节点多条 normal 出边）',
  description: 'fan-out 合法定义，validateDefinition 应通过',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'task-b', type: 'task',  name: '任务B', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c', type: 'task',  name: '任务C', description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束节点',  status: 'success', dependsOn: ['task-b', 'task-c'] },
  ],
}

// ── I11：非 condition 节点 error 出边 > 1 ────────────────────
// 构造方式：task-a 有 onError: 'end-fail'，同时 task-b 也有 onError: 'end-fail'
// 这样 end-fail 有两条 error 入边，但 task-a 只有一条 error 出边——实际上 error 出边 > 1
// 只能靠同一个节点声明两次 onError，但 schema 只允许一个字段
// → 此规则在当前 schema 下无法从定义层触发，跳过（schema 已天然防住）
// 保留注释说明这个 case 被 schema 覆盖，不需要 fixture

// ── I12：condition gotoOnYes == gotoOnNo ──────────────────────
export const condSameTargetFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-cond-same-target',
  name: '非法：condition gotoOnYes 与 gotoOnNo 指向同一节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok'], // 与 gotoOnNo 相同
      gotoOnNo:  ['end-ok'],
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束节点', status: 'success' },
  ],
}

// ── I13：多个 success end 节点 ────────────────────────────────
export const multiSuccessEndFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-multi-success-end',
  name: '非法：多个 success end 节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok1'],
      gotoOnNo:  ['end-ok2'],
      dependsOn: ['task-a'],
    },
    { id: 'end-ok1', type: 'end', name: '成功1', description: '结束节点', status: 'success' }, // 两个 success end，非法
    { id: 'end-ok2', type: 'end', name: '成功2', description: '结束节点', status: 'success' },
  ],
}

// ── I14：缺少 success end 节点（只有 failed end） ─────────────
export const noSuccessEndFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-no-success-end',
  name: '非法：缺少 success end 节点',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '任务A', description: '执行任务',  owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'end-fail', type: 'end',   name: '失败', description: '结束节点',   status: 'failed', dependsOn: ['task-a'] },
  ],
}

// ═══════════════════════════════════════════════════════════════
// 字段级校验：非法定义（字段缺失 / 类型错误）
// ═══════════════════════════════════════════════════════════════

// ── F1：顶层 name 缺失 ────────────────────────────────────────
export const missingTopLevelNameFlow = {
  workflowId: 'test-field-no-name',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F2：顶层 description 缺失 ────────────────────────────────
export const missingTopLevelDescriptionFlow = {
  workflowId: 'test-field-no-desc',
  name: '非法：顶层 description 缺失',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F3：顶层 createdBy 缺失 ───────────────────────────────────
export const missingCreatedByFlow = {
  workflowId: 'test-field-no-createdby',
  name: '非法：createdBy 缺失',
  description: '非法定义测试',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F3b：顶层 requirementFrom 缺失 ────────────────────────────
export const missingRequirementFromFlow = {
  workflowId: 'test-field-no-requirement-from',
  name: '非法：requirementFrom 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F4：节点缺少 description ──────────────────────────────────
export const missingStepDescriptionFlow = {
  workflowId: 'test-field-step-no-desc',
  name: '非法：节点 description 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始' } as any,  // 故意缺少 description
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F5：节点缺少 name ─────────────────────────────────────────
export const missingStepNameFlow = {
  workflowId: 'test-field-step-no-name',
  name: '非法：节点 name 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', description: '流程入口' },  // 缺少 name
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F6：task 节点缺少 owner ───────────────────────────────────
export const missingTaskOwnerFlow = {
  workflowId: 'test-field-task-no-owner',
  name: '非法：task owner 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', dependsOn: ['start'] , reminder: {}}, // 缺少 owner
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['task-a'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F7：review 节点缺少 owner ─────────────────────────────────
export const missingReviewOwnerFlow = {
  workflowId: 'test-field-review-no-owner',
  name: '非法：review owner 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',  name: '开始',   description: '流程入口' },
    { id: 'review-a', type: 'review', name: '审批',   description: '审批节点', dependsOn: ['start'] , reminder: {}}, // 缺少 owner
    { id: 'end-ok',   type: 'end',    name: '成功',   description: '结束', status: 'success', dependsOn: ['review-a'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F8：condition 节点缺少 when ───────────────────────────────
export const missingConditionWhenFlow = {
  workflowId: 'test-field-cond-no-when',
  name: '非法：condition when 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件节点',
      gotoOnYes: ['end-ok'], gotoOnNo: ['end-ok'],  // 缺少 when
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束', status: 'success' },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F9：condition 节点缺少 gotoOnYes ─────────────────────────
export const missingConditionGotoYesFlow = {
  workflowId: 'test-field-cond-no-goto-yes',
  name: '非法：condition gotoOnYes 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件节点',
      when: 'task-a.output.status == "成功"',
      gotoOnNo: ['end-ok'], // 缺少 gotoOnYes
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束', status: 'success' },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F10：condition 节点缺少 gotoOnNo ──────────────────────────
export const missingConditionGotoNoFlow = {
  workflowId: 'test-field-cond-no-goto-no',
  name: '非法：condition gotoOnNo 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件节点',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['end-ok'], // 缺少 gotoOnNo
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '结束', status: 'success' },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F11：end 节点缺少 status ──────────────────────────────────
export const missingEndStatusFlow = {
  workflowId: 'test-field-end-no-status',
  name: '非法：end status 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', dependsOn: ['task-a'] }, // 缺少 status
  ],
} as unknown as WorkflowDefinitionJSON

// ── F12：end 节点 status 枚举非法 ────────────────────────────
export const invalidEndStatusFlow = {
  workflowId: 'test-field-end-bad-status',
  name: '非法：end status 枚举非法',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'done', dependsOn: ['task-a'] }, // 非法 status
  ],
} as unknown as WorkflowDefinitionJSON

// ── F13：节点 type 枚举非法 ───────────────────────────────────
export const invalidStepTypeFlow = {
  workflowId: 'test-field-step-bad-type',
  name: '非法：节点 type 非法',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',   name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'unknown', name: '未知节点', description: '非法类型节点', owner: 'qa', dependsOn: ['start'] }, // 非法 type
    { id: 'end-ok', type: 'end',     name: '成功',   description: '结束', status: 'success', dependsOn: ['task-a'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── F14：reportConfig.intervalMinutes 缺失 ────────────────────
export const missingReportIntervalFlow = {
  workflowId: 'test-field-report-no-interval',
  name: '非法：reportConfig.intervalMinutes 缺失',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  reportConfig: { reporter: 'manager' }, // 缺少 intervalMinutes
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['start'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ═══════════════════════════════════════════════════════════════
// 节点消息提醒：合法定义（含 reminder 字段）
// ═══════════════════════════════════════════════════════════════

/**
 * start → task-a(含 reminder) → end-ok
 */
export const taskWithReminderFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-task-reminder',
  name: '带提醒的任务流程',
  description: '任务节点配置了定时提醒',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    {
      id: 'task-a', type: 'task', name: '执行任务', description: '需要定期提醒的任务',
      owner: 'qa',
      reminder: { intervalMinutes: 45 },
      dependsOn: ['start'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success', dependsOn: ['task-a'] },
  ],
}

/**
 * start → task-a → review-a(含 reminder) → end-ok
 */
export const reviewWithReminderFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-review-reminder',
  name: '带提醒的审批流程',
  description: '审批节点配置了定时提醒',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',  name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',   name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'review-a', type: 'review', name: '审批',   description: '需要定期提醒的审批',
      owner: 'BOSS',
      reminder: { intervalMinutes: 60 },
      dependsOn: ['task-a'],
    },
    { id: 'end-ok',   type: 'end',    name: '成功',   description: '流程结束', status: 'success', dependsOn: ['review-a'] },
  ],
}

// ═══════════════════════════════════════════════════════════════
// 节点消息提醒：非法定义（reminder 字段校验）
// ═══════════════════════════════════════════════════════════════

// ── F15：task 节点缺少 reminder 字段 ──────────────────────
export const missingReminderCronFlow = {
  workflowId: 'test-field-reminder-missing',
  name: '非法：task 缺少 reminder 字段',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '测试', owner: 'qa', dependsOn: ['start'] },  // 缺少 reminder
    { id: 'end-ok', type: 'end',   name: '成功', description: '结束', status: 'success', dependsOn: ['task-a'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ═══════════════════════════════════════════════════════════════
// DAG 校验：非法定义（存在环路）
// ═══════════════════════════════════════════════════════════════

// ── D1：condition 两条出边都在同一个环内，环路无出口 ──────────
// start → task-a → task-b → cond-a
// cond-a.gotoOnYes → task-a（回指），cond-a.gotoOnNo → task-b（也在环内）
// 两条出边目标不同，但都是环路节点，环路没有指向环外的出口，必然死循环
export const directCycleFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-dag-direct-cycle',
  name: '非法：condition 两条出边均在环内（无出口死循环）',
  description: '非法 DAG 定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'task-b', type: 'task',  name: '任务B',  description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-b.output.status == "成功"',
      gotoOnYes: ['task-a'],  // 回指 task-a，在环内
      gotoOnNo:  ['task-b'],  // 回指 task-b，也在环内，无出口
      dependsOn: ['task-b'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success' },
  ],
}

// ── D2：condition gotoOnYes 回指上游但 gotoOnNo 有出口（合法重试循环）─────
// start → task-a → cond-a，cond-a.gotoOnYes → task-a（重试），gotoOnNo → end-ok（出口）
// 虽然 gotoOnYes 回指上游，但 gotoOnNo 指向环外，该环有出口，属于合法重试循环
export const conditionYesCycleFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-dag-cond-yes-cycle',
  name: '合法：condition gotoOnYes 回指上游（有 gotoOnNo 出口）',
  description: '合法重试循环（环有出口）',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-a.output.status == "成功"',
      gotoOnYes: ['task-a'],  // 回指 task-a，重试语义
      gotoOnNo:  ['end-ok'],  // 出口：条件不满足时前向推进
      dependsOn: ['task-a'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success' },
  ],
}

// ═══════════════════════════════════════════════════════════════
// 并行执行：合法定义（join 节点）
// ═══════════════════════════════════════════════════════════════

// ── P1：标准 fork-join ────────────────────────────────────────
/**
 *          ┌──→ task-b ──┐
 * task-a ──┤             ├──→ join-1 → task-d → end-ok
 *          └──→ task-c ──┘
 */
export const forkJoinFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-fork-join',
  name: '标准并行 fork-join 流程',
  description: '并行执行 task-b / task-c，join-1 汇合后继续',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'],  reminder: {} },
    { id: 'task-b', type: 'task',  name: '任务B',  description: '并行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c', type: 'task',  name: '任务C',  description: '并行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'join-1', type: 'join',  name: '汇合',   description: '等待 task-b 和 task-c 全部完成', dependsOn: ['task-b', 'task-c'] },
    { id: 'task-d', type: 'task',  name: '汇总',   description: '汇总任务', owner: 'qa', dependsOn: ['join-1'], reminder: {} },
    { id: 'end-ok', type: 'end',   name: '成功',   description: '结束节点', status: 'success', dependsOn: ['task-d'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── P2：fork-join 含 end-fail ─────────────────────────────────
/**
 *          ┌──→ task-b ──┐
 * task-a ──┤             ├──→ join-1 → task-d → end-ok
 *          └──→ task-c ──┘
 *   └──(onError)──→ end-fail
 */
export const forkJoinWithFailFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-fork-join-fail',
  name: '并行 fork-join 含失败出口流程',
  description: '并行执行含异常路径',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'],  onError: 'end-fail', reminder: {} },
    { id: 'task-b',   type: 'task',  name: '任务B',  description: '并行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c',   type: 'task',  name: '任务C',  description: '并行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'join-1',   type: 'join',  name: '汇合',   description: '等待 task-b 和 task-c 全部完成', dependsOn: ['task-b', 'task-c'] },
    { id: 'task-d',   type: 'task',  name: '汇总',   description: '汇总任务', owner: 'qa', dependsOn: ['join-1'], reminder: {} },
    { id: 'end-ok',   type: 'end',   name: '成功',   description: '结束节点', status: 'success', dependsOn: ['task-d'] },
    { id: 'end-fail', type: 'end',   name: '失败',   description: '结束节点', status: 'failed',  reason: '任务异常' },
  ],
} as unknown as WorkflowDefinitionJSON

// ═══════════════════════════════════════════════════════════════
// 并行执行：非法定义（join 节点校验）
// ═══════════════════════════════════════════════════════════════

// ── JP1：join 节点只有 1 条入边 ────────────────────────────────
export const joinSingleInEdgeFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-join-single-in',
  name: '非法：join 节点入边不足 2 条',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',  description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'],  reminder: {} },
    { id: 'join-1', type: 'join',  name: '汇合',  description: '只有 1 条入边', dependsOn: ['task-a'] },
    { id: 'end-ok', type: 'end',   name: '成功',  description: '结束节点',  status: 'success', dependsOn: ['join-1'] },
  ],
} as unknown as WorkflowDefinitionJSON

// ── JP2：join 节点处于循环回跳路径上 ─────────────────────────
// cond-a.gotoOnNo → task-a → task-b → join-1，形成 join-1 → cond-a → join-1 的环
export const joinInLoopFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-invalid-join-in-loop',
  name: '非法：join 节点处于循环回跳路径上',
  description: '非法定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start',     name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',      name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'],  reminder: {} },
    { id: 'task-b', type: 'task',      name: '任务B',  description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'join-1', type: 'join',      name: '汇合',   description: '非法汇合', dependsOn: ['task-a', 'task-b'] },
    {
      id: 'cond-a', type: 'condition', name: '判断',   description: '条件判断',
      when: 'join-1.output.status == "成功"',
      gotoOnYes: ['end-ok'],
      gotoOnNo:  ['task-a'],   // 回跳到 task-a，经 task-b → join-1，形成环
      dependsOn: ['join-1'],
    },
    { id: 'end-ok', type: 'end',       name: '成功',   description: '结束节点', status: 'success' },
  ],
} as unknown as WorkflowDefinitionJSON

// ── D3：更长的无出口死循环（四节点环，无 condition 出口）────────
// start → task-a → task-b → task-c → cond-a
// cond-a.gotoOnYes → task-a（回指起点），cond-a.gotoOnNo → task-b（回指中间节点）
// 均在环内，环路无出口
export const indirectCycleFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-dag-indirect-cycle',
  name: '非法：四节点无出口死循环',
  description: '非法 DAG 定义测试',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',  type: 'start', name: '开始',   description: '流程入口' },
    { id: 'task-a', type: 'task',  name: '任务A',  description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
    { id: 'task-b', type: 'task',  name: '任务B',  description: '执行任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-c', type: 'task',  name: '任务C',  description: '执行任务', owner: 'qa', dependsOn: ['task-b'], reminder: {} },
    {
      id: 'cond-a', type: 'condition', name: '判断', description: '条件判断',
      when: 'task-c.output.status == "成功"',
      gotoOnYes: ['task-a'],  // 回指 task-a（在环内）
      gotoOnNo:  ['task-b'],  // 回指 task-b（也在环内），无出口
      dependsOn: ['task-c'],
    },
    { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success' },
  ],
}

// ═══════════════════════════════════════════════════════════════
// 并行 review：两条独立链各含 task + review
// ═══════════════════════════════════════════════════════════════

/**
 * 并行双链 review 流程：
 *
 *   start → task-a → review-a ──┐
 *         → task-b → review-b ──┴──→ join-1 → end-ok
 *
 * 用于验证并行场景下 review 节点只取本链路上游 task 的 output，
 * 不受另一条链路 task/review 完成时序的干扰。
 */
export const parallelReviewFlow: WorkflowDefinitionJSON = {
  workflowId: 'test-parallel-review',
  name: '并行双链审批流程',
  description: '验证并行场景 review 节点 pendingContent 正确隔离',
  createdBy: 'manager',
  requirementFrom: 'requester',
  steps: [
    { id: 'start',    type: 'start',  name: '开始',   description: '流程入口' },
    { id: 'task-a',   type: 'task',   name: '任务A',  description: '链路A任务', owner: 'dev', dependsOn: ['start'],  reminder: {} },
    { id: 'review-a', type: 'review', name: '审批A',  description: '链路A审批', owner: 'boss', dependsOn: ['task-a'], reminder: {} },
    { id: 'task-b',   type: 'task',   name: '任务B',  description: '链路B任务', owner: 'dev', dependsOn: ['start'],  reminder: {} },
    { id: 'review-b', type: 'review', name: '审批B',  description: '链路B审批', owner: 'boss', dependsOn: ['task-b'], reminder: {} },
    { id: 'join-1',   type: 'join',   name: '汇合',   description: '等待两条链路完成', dependsOn: ['review-a', 'review-b'] },
    { id: 'end-ok',   type: 'end',    name: '成功',   description: '结束节点', status: 'success', dependsOn: ['join-1'] },
  ],
} as unknown as WorkflowDefinitionJSON
