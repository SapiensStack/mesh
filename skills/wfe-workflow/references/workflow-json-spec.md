# 任务图 JSON 规范

## 顶层结构

```json
{
  "workflowId": "wf-20260427-001",
  "name": "流程名称",
  "description": "流程描述（可选）",
  "requirementFrom": "BOSS",
  "groupId": true,
  "steps": [ ... ]
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `workflowId` | string | ❌ | 工作流唯一 ID；推荐调用方按 `wf-{YYYYMMDD}-{序号}` 生成并传入，省略时由 WFE 自动生成 |
| `name` | string | ✅ | 流程名称 |
| `description` | string | ✅ | 流程描述 |
| `createdBy` | string | ✅（持久化后） | 创建人账号（完成/异常时通知此人）；创建工具使用当前鉴权身份覆盖，调用方无需传入 |
| `requirementFrom` | string | ✅ | 需求来源人账号 |
| `groupId` | string \| true | ❌ | 消息路由配置：字符串表示使用已有沟通群 ID；boolean `true` 表示启动实例时自动建立一个包含全流程相关人的大群；不设置则按 task/review 节点自动建立 per-step 小群 |
| `reportConfig` | object | ❌ | 定时汇报配置，见下方 |
| `steps` | array | ✅ | 节点列表 |

优先由调用方生成并显式传入 `workflowId`，便于识别、引用和版本管理。调用方无法确定时可以省略，WFE 会将流程名称转小写并规范为最长 24 位的英文 slug；无法形成有效 slug 时使用 `workflow`；随后拼接 UTC 日期和 8 位随机串，例如 `wf_requirement-review_260914_V1StGXR8`。无论是否显式传入，保存成功后都必须从返回结果读取最终 `workflowId`，后续调用 `workflow_start`、查询或删除时原样使用。

### reportConfig（定时汇报）

```json
"reportConfig": {
  "reporter": "manager",
  "intervalMinutes": 60
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `reporter` | string | ❌ | 汇报人账号，不填则兜底使用 `createdBy` |
| `intervalMinutes` | number | ✅ | 定时提醒间隔分钟数，基于 workflow 开始时间对齐 |

设置后引擎会按节奏通知 `reporter` 汇报进展。汇报记录写入任务知识库：
- `{instanceId}/report.md`：整体汇报历史
- `{instanceId}/{stepId}/report.md`：节点级上级指导意见（有意见时才创建）

---

## 节点公共字段

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | string | ✅ | 节点唯一标识，同一流程内不重复 |
| `type` | enum | ✅ | `start / task / review / condition / join / end` |
| `name` | string | ✅ | 节点名称 |
| `description` | string | ✅ | 节点描述，执行时随任务一并发给负责人 |
| `dependsOn` | string[] | ❌ | 依赖的上游节点 id 列表；为空表示无依赖（start 节点） |
| `onError` | string | ❌ | 异常时跳转的节点 id；不填则流程直接 failed |

---

## start 节点

```json
{
  "id": "start",
  "type": "start",
  "name": "开始",
  "description": "流程起始节点"
}
```

- 每个流程有且只有一个 start 节点
- start 节点不填 `dependsOn`

---

## task 节点

```json
{
  "id": "task-a",
  "type": "task",
  "name": "执行任务",
  "owner": "qa",
  "description": "任务描述（可选）",
  "replyMode": "auto",
  "dependsOn": ["start"]
}
```

| 专有字段 | 类型 | 必填 | 说明 |
|----------|------|------|------|
| `owner` | string | ✅ | 执行负责人账号（agent 或 person） |
| `reminder` | object | ✅ | 节点级定时提醒，见下方「提醒配置」 |
| `replyMode` | enum | ❌ | `manual` / `auto`，默认 `manual`；仅对 Agent owner 的回复确认行为生效 |
| `extraReplyFields` | object[] | ❌ | 额外回复字段声明，见下方说明 |

**Agent 汇报格式（JSON 发给引擎账号）：**

> 标准格式是一条独立消息：`@{引擎账号名}` 位于消息开头，JSON 前后不附加其他正文。默认 `strict` 模式下，自然语言中引用该示例不视为正式汇报；`loose` 模式仅用于兼容旧行为。

```json
{
  "instanceId": "xxx",
  "stepId": "task-a",
  "type": "task",
  "status": "成功",
  "detail": "执行结果详情"
}
```
- task 新提交的 `status` 只允许：`进行中` / `成功`。引擎拒绝 `失败` 终态，不保存该次输出、不改变原等待状态、不唤醒调度；历史失败输出仍可查询。
- 任务失败或阻塞时，不提交 `失败` 终态；按节点 `replyMode` 汇报 `进行中` 并如实说明阻塞，同时通过 teamchat 向 `requirementFrom` 求助、知会 `createdBy`（同一人无需重复）。求助包含实例、节点、阻塞事实、已尝试处理及证据、交付影响和所需决策、资源或权限。等待指导期间不提交成功，实际满足完成条件后才能成功；取消、终止或调整流程由有权限的创建者或管理员处理。失败提交被拒绝后须改报进行中，不能把拒绝当成已完成汇报；引擎不会自动代发求助。
- `detail` 推荐使用 markdown 格式，**不超过 1000 字符**；详细报告写入派发消息指定的本轮目录，通过可选字段 `artifacts: [{"name":"报告","path":"./report.md"}]` 登记；无文件交付可省略。相对路径基于本轮目录解析，禁止登记历史轮次文件；`detail` 仅作摘要和参考链接。
- 节点配置了 `extraReplyFields` 时，额外字段直接打平到 JSON 顶层一并回复

### `extraReplyFields` 说明

允许在 task 节点上声明额外的回复字段，执行者汇报时需在 JSON 中携带这些字段。

`进行中` 汇报允许省略尚未产出的必填额外字段，不得为通过校验伪造交付物；终态回复仍校验必填额外字段。

```json
"extraReplyFields": [
  { "name": "prUrl",      "description": "Pull Request 链接", "required": true },
  { "name": "testReport", "description": "测试报告路径（可选）" }
]
```

| 子字段 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| `name` | string | ✅ | 字段名，执行者在回复 JSON 中使用此 key |
| `type` | `number` | ❌ | 数字字段；提交时将合法 JSON 数字字符串转换为有限数字，非法类型或值拒绝；未声明时保持原类型 |
| `description` | string | ✅ | 字段描述，派发消息中展示给执行者 |
| `required` | boolean | ❌ | 是否必填，默认 `false`；为 `true` 时终态回复缺失则引擎拒绝回调并提示重新汇报，`进行中` 可省略 |
例如 `{"name":"bugCount","description":"待修复 Bug 数","required":true,"type":"number"}`，回复应填写 `"bugCount":0`。兼容提交的 `"0"` 会保存为数字 `0`；空白、null、布尔值、非有限数字均拒绝。已有流程需显式补充类型声明才启用此行为；历史输出不变，condition 仍遵循 JavaScript 严格比较语义。

额外字段存入节点 output 后，可在下游 condition 节点的 `when` 表达式中引用，如 `task-a.output.prUrl`。

审批回跳时，引擎会为重做节点自动追加成功时必填的 `revisionResponse` 字段，用于逐项记录打回意见的处理动作与验证证据。

**含 `extraReplyFields` 的节点示例：**
```json
{
  "id": "task-dev",
  "type": "task",
  "name": "开发功能",
  "owner": "dev1",
  "description": "完成功能开发并提交 PR",
  "dependsOn": ["start"],
  "reminder": { "intervalMinutes": 60 },
  "extraReplyFields": [
    { "name": "prUrl",      "description": "Pull Request 链接", "required": true },
    { "name": "testReport", "description": "测试报告路径（可选）" }
  ]
}
```

对应的执行者汇报示例：
```json
{
  "instanceId": "abc123",
  "stepId": "task-dev",
  "type": "task",
  "status": "成功",
  "detail": "功能已开发完成",
  "prUrl": "https://github.com/org/repo/pull/42",
  "testReport": "./reports/test-result.md"
}
```

---

## review 节点

```json
{
  "id": "review-a",
  "type": "review",
  "name": "审批",
  "owner": "BOSS",
  "replyMode": "manual",
  "dependsOn": ["task-a"]
}
```

| 专有字段 | 类型 | 必填 | 说明 |
|----------|------|------|------|
| `owner` | string | ✅ | 审批人账号 |
| `reminder` | object | ✅ | 节点级定时提醒，见下方「提醒配置」 |
| `replyMode` | enum | ❌ | `manual` / `auto`，默认 `manual`；仅对 Agent owner 的回复确认行为生效 |

### 回复模式（task / review）

- `manual`：Agent 完成节点后先向用户确认，确认后再回复 WFE；未配置时使用此模式。
- `auto`：Agent 形成最终结果后无需向用户确认，直接回复 WFE。
- 只有需求方明确要求自动提交时才使用 `auto`；真人 owner 仍通过表单或聊天人工提交。

**审批人汇报格式：**

> 标准格式是一条独立消息：`@{引擎账号名}` 位于消息开头，JSON 前后不附加其他正文。默认 `strict` 模式下，自然语言中引用该示例不视为正式审批；`loose` 模式仅用于兼容旧行为。

```json
{
  "instanceId": "xxx",
  "stepId": "review-a",
  "type": "review",
  "asExpected": "是",
  "detail": "审批意见"
}
```
- `asExpected` 枚举：`是`（通过）/ `否`（打回）
- `detail` 推荐使用 markdown 格式，**不超过 1000 字符**；详细报告写入派发消息指定的本轮目录，通过可选字段 `artifacts: [{"name":"报告","path":"./report.md"}]` 登记；无文件交付可省略。相对路径基于本轮目录解析，禁止登记历史轮次文件；`detail` 仅作摘要和参考链接。

---

## 提醒配置（task / review 专有）

`task` 和 `review` 节点可配置 `reminder`。节点派发并注册提醒后开始计时，每经过一个完整间隔触发一次提醒，不按 workflow 开始时间或自然时刻对齐。

```json
"reminder": {
  "intervalMinutes": 60
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `intervalMinutes` | number | ❌ | 从节点派发并注册提醒时起计算的间隔分钟数；不填时内建兜底每 30 分钟一次 |

**提醒行为：**
- 节点派发并注册提醒后开始计时，经过完整间隔后首次发送，此后按相同间隔重复发送
- 消息内容与初次派发一致，含节点名称、描述、进度文件路径、回复模板
- 发送渠道与初次派发一致：固定群、实例级自动大群或 per-step 自动小群都会在群里 @owner；仅自动建群失败时降级私聊 owner
- 节点完成（收到回调）时自动停止提醒
- 实例终止/完成/被终止时，实例下所有节点的提醒均自动停止

---

## condition 节点

```json
{
  "id": "cond-a",
  "type": "condition",
  "name": "判断结果",
  "when": "review-a.output.asExpected == '是'",
  "gotoOnYes": ["end-ok"],
  "gotoOnNo": ["task-a"],
  "injectInput": { "revisionNote": "review-a.output.detail" },
  "dependsOn": ["review-a"]
}
```

| 专有字段 | 类型 | 必填 | 说明 |
|----------|------|------|------|
| `when` | string | ✅ | 条件表达式，**必须是合法的 JavaScript 表达式**，支持引用上游输出字段 |
| `gotoOnYes` | string[] | ✅ | 条件为 true 时跳转的节点 id 列表（支持多目标，触发并行） |
| `gotoOnNo` | string[] | ✅ | 条件为 false 时跳转的节点 id 列表（可指向上游形成循环） |
| `injectInput` | object | ❌ | 跳转时注入额外字段，格式：`{ "目标字段名": "stepId.output.字段名" }` |

### `when` 表达式规范

`when` 必须是**合法的 JavaScript 表达式**，引擎用 `eval` 执行，结果转 Boolean 后决定走向。

**引用上游输出字段：** 使用 `stepId.output.field` 格式，引擎在求值前自动替换为实际值（JSON 序列化）。

```
stepId.output.field
```
- `stepId`：上游节点 id（支持连字符，如 `code-review`）
- `output`：固定关键字
- `field`：输出 JSON 中的字段名

**支持的运算符：**

| 运算符 | 示例 |
|--------|------|
| `==`（相等） | `review-a.output.asExpected == '是'` |
| `!=`（不等） | `review-a.output.asExpected != '否'` |
| `>`、`>=`、`<`、`<=`（数值） | `task-a.output.score >= 60` |
| `&&`（逻辑与） | `review-a.output.asExpected == '是' && task-a.output.score >= 60` |
| `\|\|`（逻辑或） | `review-a.output.asExpected == '是' \|\| task-a.output.score >= 60` |

> ⚠️ **字符串值必须加引号**（单引号 `'` 或双引号 `"` 均可），数字不加引号。忘记加引号是最常见的错误。

**示例：**
```
// 字符串比较（审批是否通过）
"review-a.output.asExpected == '是'"

// 数值比较（分数达标）
"task-a.output.score >= 60"

// 复合条件
"review-a.output.asExpected == '是' && task-a.output.score >= 60"
```

**校验：** `workflow_save` 时引擎自动校验 `when` 是否为合法 JS 表达式，非法表达式直接报错拒绝保存。

**循环回跳**：`gotoOnNo` 指向上游节点即形成循环，靠条件判断自然终止。

---

## join 节点

并行分支的汇合点，等待所有上游并行分支全部完成后再继续执行。

```json
{
  "id": "join-1",
  "type": "join",
  "name": "并行汇合",
  "description": "等待所有并行分支完成",
  "dependsOn": ["task-b", "task-c"],
  "reminder": { "intervalMinutes": 60 }
}
```

| 专有字段 | 类型 | 必填 | 说明 |
|----------|------|------|------|
| `reminder` | object | ❌ | 等待超时提醒配置，格式同 task/review 节点 |

**执行语义（all 模式）：**
- 所有入边全部 `passed` → 执行（继续下游）
- 任意一条入边 `skipped` → 该节点直接 `skipped`，向下游传播
- 其他情况 → 继续等待

**使用规则：**
- `dependsOn` 列出所有需要等待的上游并行节点
- join 节点不能出现在循环回跳路径上（校验层会拒绝）
- fan-out 那侧（多条 normal 出边）通过多个下游节点各自声明 `dependsOn` 同一个上游节点实现

**完整并行示例：**

```
start → task-a ─→ task-b ─→ join-1 → task-d → end-ok
               └→ task-c ─→
```

```json
[
  { "id": "start",  "type": "start", "name": "开始" },
  { "id": "task-a", "type": "task",  "name": "任务A", "owner": "qa",  "dependsOn": ["start"],  "reminder": {} },
  { "id": "task-b", "type": "task",  "name": "任务B", "owner": "qa",  "dependsOn": ["task-a"], "reminder": {} },
  { "id": "task-c", "type": "task",  "name": "任务C", "owner": "dev", "dependsOn": ["task-a"], "reminder": {} },
  { "id": "join-1", "type": "join",  "name": "汇合",  "dependsOn": ["task-b", "task-c"], "reminder": {} },
  { "id": "task-d", "type": "task",  "name": "任务D", "owner": "qa",  "dependsOn": ["join-1"], "reminder": {} },
  { "id": "end-ok", "type": "end",   "name": "完成",  "status": "success", "dependsOn": ["task-d"] }
]
```

---

## end 节点

```json
{ "id": "end-ok",   "type": "end", "name": "成功", "status": "success" }
{ "id": "end-fail", "type": "end", "name": "失败", "status": "failed",  "reason": "审批未通过" }
```

| 专有字段 | 类型 | 必填 | 说明 |
|----------|------|------|------|
| `status` | enum | ✅ | `success` / `failed`，决定流程实例最终状态 |
| `reason` | string | ❌ | 结束原因说明 |

- 每个流程**至少一个**、**最多一个 status=success** 的 end 节点
- 可以有多个 status=failed 的 end 节点
- condition 节点的不同分支可分别指向不同 end 节点

---

## 校验规则

引擎在 `workflow_start` 时自动校验，常见错误：

| 错误 | 原因 |
|------|------|
| `step id 重复` | 两个节点使用了相同的 id |
| `缺少 start 节点` | 没有 type=start 的节点 |
| `start 节点不能有入边` | start 节点设了 dependsOn |
| `缺少 success end 节点` | 没有 status=success 的 end 节点 |
| `status=success 的 end 节点只能有一个` | 存在多个 success end |
| `边引用了不存在的节点` | dependsOn / gotoOnYes / gotoOnNo / onError 指向了不存在的 id |
| `非 join 节点有多条入边` | 只有 join 节点允许声明多个 `dependsOn`，其他节点最多一个上游 |
| `join 节点形成循环` | join 节点的入边路径不能追溯回自身（join 不能出现在循环回跳路径上） |

---

## 派发消息格式

task / review 节点派发时，消息包含以下路径字段，负责人可直接查阅：

| 字段 | 说明 |
|------|------|
| **进度文件** | 当前节点的执行进度 `{instanceId}/{stepId}/progress.md` |
| **工作流进度** | 整体流程进度 `{instanceId}/progress.md` |
| **工作流汇报** | 整体汇报记录 `{instanceId}/report.md`（**仅文件存在时才附上**） |
| **节点指导意见** | 上级对本节点的指导意见 `{instanceId}/{stepId}/report.md`（仅文件存在时附上） |

---

## 汇报机制

工作流执行中，汇报人（通常是工作流的创建者）通过 **MCP 工具**与引擎交互。

### 汇报步骤（定时或主动询问均需遵守）

> ⚠️ **定时提醒场景：收到引擎提醒后必须无条件执行，不得以「已在等上级回复」等理由跳过，每次提醒就是一次独立的汇报任务。**

1. **调用 `workflow_progress`** 查询当前进展

```json
// 通过 instanceId
{ "instanceId": "xxx" }
// 或通过 workflowId（自动查找最新 running 实例）
{ "workflowId": "wf-20260428-001" }
```

2. **使用 `teamchat_send`** 工具发给上级，征求指导意见，等待上级回复

3. **调用 `workflow_report`** 提交汇报（含上级意见）

```json
{
  "instanceId":    "xxx",
  "submittedBy":   "manager",
  "summary":       "整体进展汇报 + 上级整体意见",
  "stepFeedbacks": [
    { "stepId": "节点ID", "content": "针对该节点的上级指导意见" }
  ]
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `instanceId` | ✅ | 工作流实例 ID |
| `submittedBy` | ✅ | 汇报人账号 |
| `summary` | ✅ | 整体汇报内容（含进展摘要 + 上级整体意见） |
| `stepFeedbacks` | ❌ | 针对具体节点的意见列表，每项含 `stepId` + `content` |

引擎处理后：
- 写入 `{instanceId}/report.md`（整体汇报记录）
- 写入 `{instanceId}/{stepId}/report.md`（节点级意见，有 stepFeedbacks 时）
- 返回：`{ reportNo: N, message: "已记录第N次汇报" }`

> ⚠️ **严禁跳过步骤二**，不得自行伪造或省略上级意见直接提交。

---

## 完整示例：审批循环流程（含汇报配置）

```json
{
  "workflowId": "wf-review-loop-001",
  "name": "需求文档审批流程",
  "description": "需求文档撰写及审批通过流程",
  "groupId": true,
  "reportConfig": {
    "reporter": "manager",
    "intervalMinutes": 60
  },
  "steps": [
    {
      "id": "start",
      "type": "start",
      "name": "开始",
      "description": "流程起始，开始需求文档撰写与审批"
    },
    {
      "id": "task-write",
      "type": "task",
      "name": "撰写需求文档",
      "owner": "qa",
      "dependsOn": ["start"]
    },
    {
      "id": "review-doc",
      "type": "review",
      "name": "审批文档",
      "owner": "BOSS",
      "dependsOn": ["task-write"]
    },
    {
      "id": "cond-review",
      "type": "condition",
      "name": "审批结果判断",
      "when": "review-doc.output.asExpected == '是'",
      "gotoOnYes": ["end-ok"],
      "gotoOnNo": ["task-write"],
      "injectInput": { "revisionNote": "review-doc.output.detail" },
      "dependsOn": ["review-doc"]
    },
    {
      "id": "end-ok",
      "type": "end",
      "name": "审批通过",
      "status": "success"
    }
  ]
}
```
