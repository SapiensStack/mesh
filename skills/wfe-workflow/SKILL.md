---
name: wfe-workflow
description: Create, simplify, launch, inspect, and safely adjust workflows on the WFE (Workflow Engine). Use when asked to design or start a workflow, adapt a template to requirement complexity, orchestrate multi-step agent collaboration, inspect a running instance, or let a project manager handle requirement, technical-solution, and execution-rule changes raised while a workflow is running. Triggers on phrases like "create a workflow", "start a workflow", "simplify a workflow", "design a task flow", "launch a process", "workflow change", "requirement change", "精简工作流", "方案变更", "规则调整", or when a project manager needs to move a running instance back to an appropriate completed node.
---

# WFE 工作流技能

使用本技能按需求设计任务图 JSON，**默认优先采用满足交付要求的最小必要流程**，复用模板中适用的工作，保存并启动工作流实例。

---

## 创建并启动工作流的标准流程

> 以下是创建与启动的操作协议，不是要求执行模板中的全部业务节点。默认遵循全部步骤；只有需求方明确要求跳过预览 review 时，才按下文的直接启动规则处理。

### 第一步：查找模版并确定创建方式

1. 根据任务描述判断是否有匹配的模版：先调用 `workflow_template_list` 列出当前调用者创建的模版和 `system` 公共模版：
   ```json
   {}
   ```
   返回模版列表，包含 `templateId`、`name`、`description`。据此判断：
   - **有合适模版**：调用 `workflow_template_get` 查看模版详情，按下方规划原则判断原样补全或结构精简，再进入交互式配置确认。
   - **无合适模版**：按下方任务图规范从零设计完整 JSON，进入下方交互式配置确认。

**以最小必要流程为默认规划起点，不以完整模版为默认执行清单。** 读取匹配模版作为参考，仅保留完成本次需求、提供必要验证证据及履行既有审批责任所需的工作；能够合并且不损失职责与证据的工作不单独设节点。只有能说明独立必要性时才增加节点；完整模版确有必要时才原样采用，不为追求节点最少而省略必要工作。

先读取需求全文、外链及必要的相关实现，判断验收是否明确、是否需要方案决策或多角色协作、已有验证能否复用、评审是否重复；不只按标题或代码行数判断，不设固定评分或强制档位。信息不足时先调查或澄清。

- 保留有独立交付或责任价值的节点；合并重复工作；删除本次不适用的工作；补充需求必需但模版未覆盖的工作。
- 引用已有需求、方案和 MR 审批结论，避免重复编写与同目的审批；复用并执行适用测试，按实际变化选择验证层级，不默认重新生成全部 API/E2E 测试。
- 合并后在目标节点描述中写清输入、承接职责、交付物和完成条件。精简不能免除既有审批、安全和发布授权，也不能把验证失败写成成功。
- 不额外创建评估工作流或强制生成规划文档；将实质调整及理由并入现有确认摘要。

按以下规则选择保存工具，review 通过后再用已保存的 ID 启动：

| 创建方式 | 保存工具 |
| --- | --- |
| 原样补全模版，无需结构裁剪 | `workflow_create_from_template` |
| 基于模版删除、合并或重组步骤 | `workflow_save`，提交完整最终定义 |
| 无匹配模版，从零设计 | `workflow_save`，提交完整定义 |

**`overrides.steps` 按 ID 合并，不是完整替换；省略节点或传空数组不会删除模版节点。** 精简图不得再通过模版 merge 保存或启动。

### 第二步：交互式确认工作流配置

> 在保存工作流定义前，必须先通过交互方式与需求方确认配置项。不得在缺少关键配置时自行猜测并直接保存。

交互原则：
- 每轮最多询问 3-6 个问题；问题应可直接回答，不要求用户手写完整 JSON。
- 对低风险字段可以给出建议默认值，但必须明确说明会如何落到 JSON 字段。
- 对高影响字段必须得到明确确认，包括 `requirementFrom`、负责人 `owner`、审批人、节点回复模式、消息路由、定时汇报、循环/失败分支。`createdBy` 由当前 MCP 鉴权身份自动确定，不向用户询问，也不要伪造。
- 如用户已在需求中明确给出某配置，不重复追问；在保存前摘要中列出即可。
- `task` 和 `review` 节点必须写 `reminder` 字段；用户未指定提醒间隔时使用 `{}`，表示从节点派发并注册提醒时起，每隔 30 分钟提醒一次。

必须按以下配置清单收集并确认：

1. 顶层基础信息
   - `workflowId`：可选，但优先由调用方生成并显式传入，建议格式 `wf-{YYYYMMDD}-{序号}`；调用方无法确定时才省略并由 WFE 自动生成。
   - `name`：流程名称。
   - `description`：流程目的和范围。
   - `createdBy`：由当前 MCP 鉴权身份自动写入，流程完成或异常时通知此人；调用工具时无需传入。
   - `requirementFrom`：需求来源人账号，必填。

2. 消息路由
   - 固定群：`groupId: "已有群ID"`。
   - 实例级自动大群：`groupId: true`，适合需要全流程统一讨论上下文的场景。
   - per-step 自动小群：不设置 `groupId`，适合各节点独立沟通。
   - 只有用户明确提供已有群 ID 时才使用字符串 `groupId`；需要统一上下文时优先建议 `groupId: true`。

3. 定时汇报
   - 是否启用 `reportConfig`。
   - 启用时确认 `reporter`（不填则兜底 `createdBy`）和 `intervalMinutes`。
   - 不启用时不写 `reportConfig`。

4. 流程结构
   - 顺序执行、审批循环、并行 fan-out + join、多终态、失败终态等结构。
   - 每个节点的 `id`、`type`、`name`、`description`、`dependsOn`。
   - 并行汇合必须使用 `join`；`join.dependsOn` 至少包含两个上游节点，且 join 不能出现在循环回跳路径上。

5. 执行与审批节点
   - 分配 `task.owner` 时，优先选择职责和能力与任务匹配的 agent 成员承担具体执行工作；需求方已明确指定 owner，或没有合适 agent 时，可选择 person 成员。
   - 分配 `review.owner` 时，优先选择具备相应业务责任或审核能力的 person 成员承担评审、验收和决策工作；需求方已明确指定 owner，或没有合适 person 时，可选择 agent 成员。
   - 成员类型只是分工优先级，最终仍须结合职责匹配、可用性和需求方确认确定 owner，不得仅按 agent/person 类型机械分配。
   - 每个 `task` 的 `owner`、任务描述、`reminder.intervalMinutes`（或 `{}`，从节点派发并注册提醒时起默认每 30 分钟提醒）。
   - 每个 `review` 的 `owner`、审批描述、`reminder.intervalMinutes`（或 `{}`，从节点派发并注册提醒时起默认每 30 分钟提醒）。
   - `task/review.replyMode` 默认为 `manual`；只有需求方明确要求某个 Agent 节点自动提交结果时才配置为 `auto`。真人节点和未明确指定的节点保持 `manual`。
   - 如果某个 owner 是临时 agent，必须使用临时 agent 技能返回的 `userId`，并记录对应 `leaseId`，用于启动时绑定。
   - 若下游判断需要结构化字段，必须在 task 上配置 `extraReplyFields`，逐项确认 `name`、`description`、`required`。

6. 条件、循环与注入
   - 每个 `condition` 的 `when` 必须是合法 JavaScript 表达式，字符串值必须加引号，例如 `review-a.output.asExpected == '是'`。
   - `gotoOnYes` 和 `gotoOnNo` 都必须是非空数组，且不能指向完全相同的目标集合。
   - 回跳重做时优先配置 `injectInput`，将审批意见或失败详情注入下一轮任务。

7. 异常与结束
   - 关键节点是否配置 `onError`；不配置时节点异常会使流程直接 failed。
   - 至少一个 `end` 节点，且有且只有一个 `status: "success"` 的 end。
   - 可配置多个 `status: "failed"` 的 end，并用 `reason` 说明失败原因。

### 第三步：保存前摘要确认

生成工作流定义后，调用保存工具前必须先向需求方展示确认摘要，并等待明确确认。

摘要必须包含：
- 创建方式：原样补全哪个模版、基于哪个模版精简，或从零创建；说明使用的保存工具。
- 精简说明（适用时）：实质合并／删除／新增及理由、职责去向、验证范围和未确认项；不要求逐节点映射表。
- 顶层配置：`workflowId`（注明自动生成或显式指定）、`name`、鉴权身份对应的创建者、`requirementFrom`、`groupId`、`reportConfig`。
- 节点清单：每个节点的 `id/type/name/owner/dependsOn`。
- 临时 agent 租约：如果 workflow 使用临时 agent owner，列出对应 `owner userId` 和 `leaseId`。
- 分支与循环：每个 condition 的 `when/gotoOnYes/gotoOnNo/injectInput`。
- 并行汇合：每个 join 的所有上游。
- 输出契约：每个 task 的 `extraReplyFields`。
- 回复策略：每个 task/review 的 `replyMode`；未配置时按 `manual` 说明。
- 提醒策略：每个 task/review/join 的 reminder。
- 异常和终态：`onError`、success end、failed end。

确认不通过时，根据反馈修改定义并重新展示摘要。确认通过后才能保存。

### 第四步：保存工作流定义

- **原样补全模版**：调用 `workflow_create_from_template` 补全必填字段并保存：
     ```json
     {
       "templateId": "模版ID",
       "overrides": {
         "workflowId": "wf-{日期}-{序号}",
         "requirementFrom": "requester",
         "name":       "流程名称（可覆盖模版默认值）",
         "steps": [
           { "id": "task-a", "owner": "qa", "reminder": {} }
         ]
       }
     }
     ```
- `workflowId` 可选但推荐由调用方生成并显式传入；模版和 overrides 均未提供时由 WFE 自动生成。`requirementFrom` 必填，其余字段按需补全或覆盖模版默认值。
- `steps` 按 `step.id` 逐节点 merge，只需写需要补全/覆盖的节点字段。
- **原样补全模版后直接启动**：仅在需求方明确要求跳过预览 review时调用 `workflow_start_from_template`。参数与 `workflow_create_from_template` 相同；如果使用临时 agent owner，还必须传入对应 `leaseIds`：
     ```json
     {
       "templateId": "模版ID",
       "overrides": {
         "workflowId": "wf-{日期}-{序号}",
         "requirementFrom": "requester",
         "steps": [
           { "id": "task-a", "owner": "temp-agent-user-id", "reminder": {} }
         ]
       },
       "leaseIds": ["lease-id"]
     }
     ```

- **基于模版精简或从零创建**：调用 `workflow_save` 将完整定义存入数据库：
     ```json
     {
       "definition": { ...工作流定义 JSON }
     }
     ```
- 精简时在顶层 `description` 简短记录目的、实际来源 `templateId`、读取的 `updatedAt`、主要调整与验证范围；时间仅供追溯，不代表版本锁或自动来源关联。不要增加 `skip`、`adaptation` 等未知字段。
- `workflow_save` 不继承模版字段；完整整理最终定义、owner/reminder、适用的消息路由及汇报配置，不复制运行时凭据，`replyMode` 仍按原授权规则确定。
- 保存前同步改写删除／合并节点后的 `dependsOn`、`when`、`injectInput`、`extraReplyFields` 及产物交接；删除 review 时检查关联审批循环，删除并行分支时重建 join，只剩一条分支则改为串行。检查 `onError`、失败终态和孤立节点，不把失败路径改成成功路径。保存成功不代表输出引用、业务职责或验证已正确。
- 若需求方明确要求精简图直接启动，仍先 `workflow_save`，成功后跳过第五步预览等待，用返回 ID 按第六步调用启动接口。不得用 `workflow_start_from_template` 重新合并精简图。
- 校验规则：
  - `workflowId` 可省略，但优先由调用方生成并显式传入；省略时 WFE 会按 `wf_{name-slug}_{YYMMDD}_{8位随机串}` 自动生成并在响应中返回。
  - 显式提供的 `workflowId` 在库中已存在时会报错（不允许覆盖），需优先更换为新的 ID；调用方无法确定新 ID 时也可省略后重新保存。
  - 调用输入必须包含 `name`、`description`、`requirementFrom`、`steps` 字段；`createdBy` 由 WFE 使用当前鉴权身份覆盖。
  - `task` / `review` 节点必须包含 `owner` 和 `reminder` 字段。

两种方式均返回相同格式：
```json
{ "workflowId": "wf-20260508-001", "previewUrl": "http://..../web/?workflowId=wf-20260508-001", "message": "..." }
```

---

### 第五步：发送预览链接给需求方 review

保存工具成功后返回格式：
```json
{ "workflowId": "wf-20260508-001", "previewUrl": "http://..../web/?workflowId=wf-20260508-001", "message": "..." }
```

**必须**将返回中的 `previewUrl` 直接发给需求方，请其在浏览器打开 review 工作流设计。需求方在预览页可看到完整的任务图和流程图，确认设计无误后返回确认。

### 第六步：根据 review 结果处理

> ⚠️ **Review 通过时，定义已保存且 workflowId 已确定，必须直接启动该 ID，不能重新查询模版、重新设计或重新保存。Review 不通过时才按下文修改并以新 ID 保存。**

**Review 通过：**直接用已保存的 `workflowId` 调用 `workflow_start` 启动工作流实例：

```json
{ "workflowId": "wf-20260508-001" }
```

如果本次 workflow 使用了临时 agent owner，必须同时传入这些临时 agent 对应的 `leaseIds`：

```json
{
  "workflowId": "wf-20260508-001",
  "leaseIds": ["lease_backend_001", "lease_frontend_001"]
}
```

`leaseIds` 不写入 workflow definition，只作为 `workflow_start` 的启动参数。WFE 会在派发任何节点前绑定租约；绑定失败时不要把 workflow 视为已启动。

**Review 不通过：**

1. 根据需求方意见修改工作流定义
2. 优先显式指定一个新的 `workflowId`（如增加后缀 `-v2`）；调用方无法确定时可删除旧 ID 让 WFE 重新生成
3. 重新调用 `workflow_save` 存入新定义
4. 再次发送新的预览链接给需求方，重复此流程直至 review 通过

启动后不直接覆盖原定义。精简不赋予运行中改图权限；确需改变结构时按下文先暂停、确认新定义，再升级原实例。不把 `workflow_revert` 当成改图接口，也不把终止当作暂停。

---

## 任务图 JSON 速查

### 最小结构

```json
{
  "workflowId": "wf-{日期}-{序号}",
  "name": "流程名称",
  "description": "流程目的说明",
  "requirementFrom": "requester",
  "steps": [
    { "id": "start",  "type": "start",  "name": "开始", "description": "流程起始节点" },
    { "id": "task-a", "type": "task",   "name": "执行任务", "description": "任务内容说明", "owner": "qa", "dependsOn": ["start"], "reminder": {} },
    { "id": "end-ok", "type": "end",    "name": "完成", "description": "流程结束", "status": "success", "dependsOn": ["task-a"] }
  ]
}
```

### 顶层字段

| 字段 | 必填 | 说明 |
|------|------|------|
| `workflowId` | 否 | 工作流唯一 ID；推荐调用方按 `wf-{YYYYMMDD}-{序号}` 生成并传入，省略时由 WFE 自动生成 |
| `name` | 是 | 流程名称 |
| `description` | 是 | 流程目的和范围 |
| `createdBy` | 无需传入 | WFE 使用当前 MCP 鉴权身份覆盖，完成/异常时通知该创建者 |
| `requirementFrom` | 是 | 需求来源人账号 |
| `groupId` | 否 | 字符串表示固定群 ID；`true` 表示实例级自动大群；不设置表示 per-step 自动小群 |
| `reportConfig` | 否 | 定时汇报配置，启用时 `intervalMinutes` 必填 |
| `steps` | 是 | 节点列表 |

### 节点类型

| 类型 | 关键字段 | 用途 |
|------|---------|------|
| `start` | — | 流程入口，有且仅有一个 |
| `task` | `owner`、`reminder` | 派发任务给 agent/person，等待回复 |
| `review` | `owner`、`reminder` | 发送审批请求，等待 是/否 回复 |
| `condition` | `when`、`gotoOnYes`、`gotoOnNo`、`injectInput?` | 条件分支 / 循环回跳 |
| `join` | `dependsOn`（多个）、`reminder?` | 并行分支汇合点，等待所有入边完成（all 模式） |
| `end` | `status: success\|failed` | 终止节点，至少要有一个 success 的 end |

### 节点公共字段

所有节点必须配置 `id`、`type`、`name`、`description`。除 `start` 外，节点通常需要通过 `dependsOn` 指向上游节点。关键节点可选配 `onError` 指向失败终态；不配置时节点异常会使流程直接 failed。

### 常见流程模式

**顺序执行**：`start → task-a → task-b → end-ok`
- 每个节点通过 `dependsOn` 指向上一个节点

**审批循环（打回重做）**：
```
start → task-a → review-a → cond-a →(是)→ end-ok
                                    →(否)→ task-a   （循环）
```
- `cond-a.when`：`"review-a.output.asExpected == '是'"`
- `cond-a.gotoOnNo`：`["task-a"]`（回跳）
- `cond-a.injectInput`：`{ "revisionNote": "review-a.output.detail" }`（将审批意见注入下一轮）

**多终态（通过/失败）**：
```
cond-a →(是)→ end-ok   （status: success）
       →(否)→ end-fail （status: failed）
```

**并行执行（fan-out + join 汇合）**：
```
start → task-a ─→ task-b ─→ join-1 → task-d → end-ok
               └→ task-c ─→
```
- `task-b` 和 `task-c` 各自声明 `dependsOn: ["task-a"]`（fan-out）
- `join-1` 声明 `dependsOn: ["task-b", "task-c"]`，等两者全部完成后继续
- 任意一条入边 skipped，join 节点直接 skipped 传播下游
- join 节点不能出现在循环回跳路径上

### 群聊模式

`groupId` 有三种语义：

- `groupId: "已有群ID"`：使用指定的固定沟通群，引擎所有调度消息发往该群并 @mention 收件人。
- `groupId: true`：引擎为每个 workflow instance 自动建立一个包含全流程相关人的大群，所有 task/review 节点复用该群。群成员包含所有 task/review owner、`createdBy`、`requirementFrom`（如有）和引擎自身。
- 不设置 `groupId`：引擎按 task/review 节点自动建立 per-step 小群，同一节点的派发、提醒、恢复和错误提示复用该小群。

固定群示例：
```json
{ "groupId": "business", ... }
```

实例级自动大群示例：
```json
{ "groupId": true, ... }
```

**需要全流程统一讨论上下文时优先使用 `groupId: true`。** 只有需求方明确提供已有群 ID 时才使用字符串 `groupId`。

### 定时汇报（可选）

设置 `reportConfig` 后，引擎会基于 workflow 开始时间按间隔定时提醒汇报人整理进展并上报：
```json
{
  "reportConfig": {
    "reporter": "manager",
    "intervalMinutes": 60
  }
}
```
- `reporter`：汇报人账号（可选，不填则兜底使用 `createdBy`）
- `intervalMinutes`：提醒间隔分钟数，第一次提醒时间为 `workflowStartedAt + intervalMinutes`

### 节点级提醒（task / review 必填）

`task` 和 `review` 节点必须配置 `reminder` 字段。用户未指定提醒节奏时写 `{}`，表示使用默认 30 分钟一次；指定节奏时写 `{"intervalMinutes": 60}`。

```json
{ "id": "task-a", "type": "task", "name": "执行任务", "description": "任务内容说明", "owner": "qa", "dependsOn": ["start"], "reminder": {} }
```

**定时汇报步骤（引擎提醒后必须遵守）：**

> ⚠️ **收到引擎定时提醒后，必须无条件执行以下步骤，不得以任何理由（包括「已在等上级回复」、「尊重上级时间」等）跳过或延迟。每次提醒就是一次独立的汇报任务。**

1. 调用 MCP 工具 `workflow_progress` 查询当前进展
2. 整理内容后，**必须使用 `teamchat_send` 工具发给自己的上级**，征求指导意见，等待上级回复
3. 上级给出意见后，调用 MCP 工具 `workflow_report` 将汇报内容和上级意见一并写入引擎
4. **严禁自行伪造或跳过上级意见的环节，直接将内容交给引擎写入文档**

汇报记录写入任务知识库：
- `{instanceId}/report.md`：整体汇报记录
- `{instanceId}/{stepId}/report.md`：节点级上级指导意见

### 实例归属不明确时：先查询再确认

当与上级或需求方沟通过程中，不清楚对方说的是哪次工作流运行实例时（如没有提到具体的 instanceId，或同一个工作流有多个实例），不能假设，应先调用 `workflow_list_instances` 查询当前实例，然后向对方确认：

```
1. 调用 workflow_list_instances 查询当前运行中（或近期）的实例列表
2. 整理实例信息（工作流名称、创建时间、实例 ID），通过 teamchat 发给对方确认
3. 得到确认后，再进行后续操作（如汇报、终止等）
```

> ❗ 不得按自己的假设操作错误的实例。

### 运行中收到需求或方案变更时

当收到需求新增、需求变更、技术方案调整或开发规则调整时，统一判断并调整流程，当前节点 owner 不负责执行工作流回退。

**需要新增、删除或重组后续节点时，使用流程升级，而不是回退或重新启动：**

1. 明确实例和调整意图，取得暂停授权后调用 `workflow_pause`；再通过 `workflow_get_instance`、`workflow_step_history` 读取暂停位置和完整历史，规划满足新要求的最小必要流程。
2. 保留全部已执行节点的原 ID、职责、owner 和输出契约，以及本轮待继续节点；仅修改未来路由及未执行工作。创建者、需求来源、群路由不变。
3. 确认调整摘要、当前轮与后续循环的生效位置，用 `workflow_save` 保存独立新定义；发送预览链接，取得需求方确认后应用。不得覆盖旧定义，不调用 `workflow_start` 创建新实例。
4. 使用以下参数调用 `workflow_upgrade`：
   ```json
   {
     "instanceId": "原实例ID",
     "expectedWorkflowId": "原定义ID",
     "targetWorkflowId": "已确认的新定义ID",
     "reason": "调整原因与范围",
     "leaseIds": ["新增临时 owner 的 ready 租约ID"]
   }
   ```
   没有新增临时成员时省略 `leaseIds`。租约追加绑定原实例，退群不等于释放租约，仍在实例结束时统一回收。
5. 确认返回 `upgrade.synced: true` 后，才调用 `workflow_resume` 恢复**同一实例**。同步包括进度章节和受管群成员增减，不手改状态文件或历史记录。
6. 同步失败时原实例保持暂停，用 `workflow_get_instance` 检查实际关联和 `runtime.upgrades`，按原参数重试升级；不重复 start、不申请替代租约、不将部分成功描述为完成。租约校验在切换前失败时，先修复租约再重试；已绑定但切换失败时检查绑定实况，不自行回收。

本轮已经派发 B 时，在 A→B 中插入 T 不会追补本轮 T，下一次循环经 A 才走 A→T→B；若要求本轮先执行 T，需另行确认回退。部分完成的并行汇合暂不支持升级；遇到旧调度尚在收尾则等待后重试。缺少暂停位置的历史已暂停实例需先确认恢复并重新暂停，不擅自恢复。

**不改变流程结构、仅需重做历史产物时，沿用以下回退流程：**

1. 调用 `workflow_progress` 查询实例、当前活跃节点、历史节点状态和负责人；实例不明确时先按上一节确认实例。
2. 检查需求方是否明确指定了要回退的目标节点：
   - 已明确指定：不再识别或推断目标节点；校验该节点已经到达且当前不处于 `dispatched/running/paused`。校验通过后按需求方指令调用 `workflow_revert`；校验不通过时说明原因，不改为其他目标节点。
   - 未明确指定：继续执行“识别 → 确认 → 执行”流程，不得根据一条自然语言消息直接改变工作流状态。
3. 在未明确指定目标节点时判断处理方式：
   - 仅补充或调整当前节点的执行要求：明确回复“在当前节点继续处理”，将新要求纳入当前任务，不调用 `workflow_revert`。
   - 变更了某个已完成上游节点的产物或决策：选择语义最匹配的已完成节点作为建议回退目标。
   - 目标节点尚未到达、当前仍是 `dispatched/running/paused`，或无法可靠判断目标：说明限制并向需求方澄清，不调用 `workflow_revert`。
4. 使用 `teamchat_send` 在原工作流群中发出确认信息，必须包含实例 ID、识别出的变更类型、建议目标节点、受影响的当前任务，以及“确认后才执行”的说明。
5. 等待提出变更的需求方明确确认。仅有讨论、补充信息、疑问或其他成员的附和均不算确认。
6. 收到明确确认后调用 `workflow_revert`，将原始变更内容写入 `reason`，将当前鉴权身份写入 `revertedBy`；调用成功后在原群同步结果。

必须遵守以下边界：

- 节点 owner 只处理节点任务，不调用 `workflow_revert` 调整流程。
- 不根据节点名称相似度强行选择目标；存在多个合理目标时列出候选并请需求方指定。
- 不回退到当前活跃节点。当前节点内的变更直接继续处理；需要重启当前节点时说明当前 WFE 暂不支持，并请工作流创建者决定后续操作。
- 仅在需求方未明确指定回退节点时执行意图识别和目标节点建议；需求方已明确指定时严格按指定节点校验，不自行改选节点。
- 对未明确指定节点的变更，不因“可能是需求变更”而暂停、终止或回退流程；没有明确确认时保持工作流状态不变。

确认消息示例：

```text
识别为“技术方案变更”。实例 inst_xxx 当前处于 development，建议回退到已完成的 solution-design 节点；执行后当前开发任务会暂停并重新派发。请确认是否执行该回退。
```

### 上级主动询问时的汇报规范

上级经由 teamchat 直接私聊汇报人询问进展时，引擎不介入，汇报人必须主动按以下步骤处理：

1. 收到上级询问后，调用 MCP 工具 `workflow_progress` 获取最新进展
2. 整理进展，使用 `teamchat_send` 回复上级，等待上级给出指导意见
3. 收到上级回复后，调用 MCP 工具 `workflow_report` 将汇报和意见写入引擎
4. **同样严禁跳过上级意见环节，此规范适用于所有汇报场景**

---

## 汇报机制

当工作流进行中，汇报人（通常是工作流的创建者）通过 **MCP 工具**与引擎交互。

### 查询进展：`workflow_progress`

```json
// 通过 instanceId 查询
{ "instanceId": "xxx" }

// 通过 workflowId 查询（自动查找最新 running 实例）
{ "workflowId": "wf-20260428-001" }
```

返回结构化数据，包含 instanceId、工作流名称、实例状态、各节点的状态/负责人/输出。

### 存储汇报到任务知识库：`workflow_report`

整理进展并收到上级意见后调用：

```json
{
  "instanceId":    "xxx",
  "submittedBy":   "manager",
  "summary":       "整体进展汇报 + 上级意见",
  "stepFeedbacks": [
    { "stepId": "节点ID", "content": "针对该节点的上级指导意见" }
  ]
}
```

- `summary`：必填，整体进展摘要及上级整体意见
- `stepFeedbacks`：可选，上级针对具体节点的意见列表；写入对应节点目录下的 `report.md`

返回：`{ reportNo: N, message: "已记录第N次汇报" }`

### 节点级定时提醒：`reminder`

`task` 和 `review` 节点**必须**配置 `reminder` 字段。`intervalMinutes` 可选，不填时默认每 30 分钟提醒一次。提醒从节点派发并注册提醒时开始计时，例如节点在 10:29 注册且间隔 30 分钟时，提醒点是 10:59、11:29；不按 workflow 开始时间或自然时刻对齐。节点完成或实例终止时提醒自动停止。

```json
{
  "id": "task-a",
  "type": "task",
  "name": "功能开发",
  "description": "功能开发",
  "owner": "qa",
  "reminder": { "intervalMinutes": 60 },
  "dependsOn": ["start"]
}
```

### 终止实例：`workflow_terminate`

终止一个正在运行的工作流实例（仅限 running 状态）：

```json
{
  "instanceId": "xxx",
  "reason": "需求变更无需继续执行"
}
```

- `instanceId`：必填
- `reason`：可选，终止原因，会包含在返回消息中

返回：`{ instanceId, message }` —— 实例状态将被标记为 `failed`，定时汇报同时停止。

### 查询实例列表：`workflow_list_instances`

```json
{
  "status":     ["running"],
  "workflowId": "wf-20260428",
  "page":       1,
  "pageSize":   20
}
```

全部参数可选，返回分页列表 `{ list, total, page, pageSize }`。

### 查询实例详情：`workflow_get_instance`

```json
{ "instanceId": "xxx" }
```

返回实例信息、工作流定义和各节点当前状态 `{ instance, definition, stepStates }`。

### 查询节点执行历史：`workflow_step_history`

```json
{
  "instanceId": "xxx",
  "stepId":     "task-a"
}
```

返回该节点的完整执行历史（包括循环回跳的每一轮）`{ instanceId, stepId, history }`。

---

## Agent 回复消息格式

> **标准回复格式**：task/review 回复应作为一条独立协议消息发送，格式为 `@{引擎账号名} {JSON}`。`@{引擎账号名}` 位于消息开头，JSON 前后不附加解释、计划或其他正文。引擎默认使用 `strict` 模式，正文中引用该格式不会触发回调；仅在兼容旧系统的 `loose` 模式下允许从正文中提取回调 JSON。

agent 收到派发消息后，通过 teamchat 回复引擎（私聊或群里 @mention 引擎账号）：

**task 回复：**
```json
{
  "instanceId": "...", "stepId": "task-a", "type": "task",
  "status": "成功", "detail": "执行结果"
}
```
task 新提交的 `status` 只允许：`进行中` / `成功`。引擎拒绝 `失败` 终态，不保存该次输出、不完成节点、不调度后续；历史失败输出仍可查询。

**task 阻塞处理：** 遇到失败、权限不足、依赖缺失或需求未决时，不提交 `status: "失败"` 的终态回复。按节点 `replyMode` 向 WFE 汇报 `status: "进行中"`，在 `detail` 中如实说明阻塞；尚未产出的必填额外交付字段可暂不填写。同时通过 teamchat 向 `requirementFrom` 指定的需求发起人反馈求助，并知会 `createdBy` 指定的流程创建者（两者相同时无需重复）。求助包含实例、节点、阻塞事实、已尝试处理及证据、交付影响和需要的决策、资源或权限。等待指导期间保持进行中；收到指导不等于成功，须实际满足完成条件才能回复成功。取消、终止或调整流程由有权限的创建者或管理员处理，不将需求发起人自动视为有操作权限。此规则适用于自动、手动及打回重做场景；失败提交被拒绝后须改报进行中，不能把拒绝当成已完成汇报。引擎不会自动代发求助。

> **`detail` 规范：** 推荐使用 markdown 格式；**不超过 1000 字符**。详细报告写入派发消息指定的本轮目录，通过可选字段 `artifacts: [{"name":"报告","path":"./report.md"}]` 登记；无文件交付可省略。相对路径基于本轮目录解析，禁止登记历史轮次文件；`detail` 仅作摘要和参考链接。

**review 回复：**
```json
{
  "instanceId": "...", "stepId": "review-a", "type": "review",
  "asExpected": "是", "detail": "审批意见"
}
```
`asExpected` 枚举：`是`（通过）/ `否`（打回）

> **`detail` 规范：** 推荐使用 markdown 格式；**不超过 1000 字符**。详细报告写入派发消息指定的本轮目录，通过可选字段 `artifacts: [{"name":"报告","path":"./report.md"}]` 登记；无文件交付可省略。相对路径基于本轮目录解析，禁止登记历史轮次文件；`detail` 仅作摘要和参考链接。

> `instanceId`、`stepId` 从引擎的派发消息中获取，原样带回即可。

---

## 完整规范

完整字段说明、校验规则、更多示例，参见：
→ [`references/workflow-json-spec.md`](references/workflow-json-spec.md)
