[English](https://github.com/SapiensStack/mesh/blob/main/docs/integration-guide.md) · **简体中文**

# WFE 集成与交互指南

本文档说明外部系统(经理 Agent、执行 Agent、审批人)如何与流程引擎交互。

---

## 交互方式概览

| 操作 | 方式 | 谁发 |
|------|------|------|
| 保存工作流模版 | **MCP 工具** `workflow_template_save` | 经理 Agent |
| 基于模版保存工作流定义 | **MCP 工具** `workflow_create_from_template` | 经理 Agent |
| 保存工作流定义 | **MCP 工具** `workflow_save` | 经理 Agent |
| 启动工作流 | **MCP 工具** `workflow_start` | 经理 Agent |
| 查询进展 | **MCP 工具** `workflow_progress` | 经理 Agent |
| 提交汇报 | **MCP 工具** `workflow_report` | 经理 Agent |
| task 执行汇报 | **teamchat 消息** | 执行 Agent |
| review 审批回调 | **teamchat 消息** | 审批人 |

> **关于 teamchat 消息约束:** 发给引擎的 task/review 回调消息,不管是私聊还是群聊,内容必须包含 `@{引擎账号名}` 前缀,否则引擎会忽略。

---

## 一、MCP 工具集成

WFE 引擎提供三个 MCP 工具,供 Agent 直接调用。

### 1.1 MCP Server 地址

```
http://{WFE_HOST}:{WFE_PORT}/mcp
```

默认端口:`3201`(可在 `.env` 中配置 `WFE_PORT`)。MCP 请求必须携带 `x-api-token`，WFE 会通过 Sabio `/api/auth/me` 校验 Agent 身份。工作流定义和运行实例仅允许创建者查询；工作流模版可查询和使用自己创建的模版及 `system` 公共模版。

### 1.2 工具列表

#### `workflow_template_save` — 保存/更新工作流模版

模版是工作流定义的**草稿**，字段全部可选，不做 DAG 校验。适合将固定不变的流程骨架（步骤顺序、类型、条件表达式等）预先存入，将运行时才确定的字段（如 `owner`）留空；`workflowId` 留空时由 WFE 自动生成。

```json
// 输入
{
  "template": {
    "templateId": "tpl-requirement-review",
    "name": "需求评审流程模版",
    "description": "标准需求评审，含撰写→评审→条件判断三步骨架",
    "steps": [
      { "id": "start",       "type": "start",     "name": "开始" },
      { "id": "task-write",  "type": "task",       "name": "撰写需求文档", "reminder": {} },
      { "id": "review-doc",  "type": "review",     "name": "评审需求文档", "reminder": {} },
      {
        "id": "cond-review", "type": "condition",  "name": "评审结果判断",
        "when": "review-doc.output.asExpected == '是'",
        "gotoOnYes": ["end-ok"], "gotoOnNo": ["task-write"],
        "injectInput": { "revisionNote": "review-doc.output.detail" }
      },
      { "id": "end-ok", "type": "end", "name": "流程完成", "status": "success" }
    ]
  }
}

// 返回
{ "templateId": "tpl-requirement-review", "message": "模版「需求评审流程模版」已保存" }
```

> 模版归属取当前认证 Agent 并记录在数据库 `created_by` 中，不会向模版 JSON 注入或覆盖 `createdBy`。`templateId` 相同时仅原创建者可执行 upsert（覆盖更新）；`name`、`description`、`steps` 等字段均为可选。

#### `workflow_template_get` — 查询模版详情

```json
// 输入
{ "templateId": "tpl-requirement-review" }

// 返回
{
  "templateId": "tpl-requirement-review",
  "name": "需求评审流程模版",
  "description": "...",
  "template": { ... },
  "createdBy": "manager",
  "createdAt": 1700000000000,
  "updatedAt": 1700000000000
}
```

#### `workflow_template_list` — 列出模版

```json
// 输入（均可选）
{ "page": 1, "pageSize": 20 }

// 返回
{
  "total": 3,
  "page": 1,
  "pageSize": 20,
  "items": [
    { "templateId": "tpl-requirement-review", "name": "需求评审流程模版", "createdBy": "manager", ... }
  ]
}
```

#### `workflow_create_from_template` — 基于模版保存工作流定义

将模版与补全字段 merge 后执行完整校验，保存为工作流定义（不启动）。保存成功后将预览链接发给需求方 review，确认后再调用 `workflow_start` 启动。

```json
// 输入
{
  "templateId": "tpl-requirement-review",
  "overrides": {
    "workflowId":  "wf-20260612-001",
    "name":        "2026-Q2 需求评审",
    "groupId":     true,
    "steps": [
      { "id": "task-write",  "owner": "qa" },
      { "id": "review-doc",  "owner": "BOSS" }
    ]
  }
}

// 返回
{
  "workflowId": "wf-20260612-001",
  "previewUrl": "http://{WFE_HOST}:{WFE_PORT}/web/?workflowId=wf-20260612-001",
  "message": "工作流「2026-Q2 需求评审」已保存，workflowId: wf-20260612-001"
}
```

**merge 规则：**
- 顶层字段：`overrides` 中有的字段直接覆盖模版中的同名字段
- `steps`：以 `step.id` 为 key 逐节点 merge，`overrides.steps` 中仅需写需要覆盖的字段（如 `owner`），其余字段保留模版中的值；`overrides.steps` 中新增的节点（模版中不存在的 id）追加到末尾

> `overrides.workflowId` 可选；模版和 overrides 均未提供时由 WFE 自动生成。merge 后会执行与 `workflow_save` 相同的完整 schema + DAG 校验。

#### `workflow_save` — 保存工作流定义

```json
// 输入
{
  "definition": {
    "workflowId": "wf-20260428-001",
    "name": "需求评审流程",
    "createdBy": "manager",
    "groupId": true,
    "steps": [...]
  }
}

// 返回
{
  "workflowId": "wf-20260428-001",
  "previewUrl": "http://{WFE_HOST}:{WFE_PORT}/web/?workflowId=wf-20260428-001",
  "message": "工作流「需求评审流程」已保存"
}
```

> 注意：`workflowId` 可省略，WFE 会按 `wf_{name-slug}_{YYMMDD}_{8位随机串}` 自动生成并在响应中返回。显式传入时，同一 `workflowId` 不允许重复保存；如需更新定义请使用新的 `workflowId`。


#### `workflow_start` — 启动工作流

只有该 definition 的创建者可以启动；调用者身份来自当前 MCP 请求的 `x-api-token`，不能通过参数指定。

```json
// 输入（定义必须已通过 workflow_save 存入）
{ "workflowId": "wf-20260428-001" }

// 返回
{ "instanceId": "Hhr2dMp98Z1kvGuu9TSnb", "message": "工作流「需求评审流程」已启动" }
```

#### `workflow_progress` - 查询进展

```json
// 通过 instanceId
{ "instanceId": "Hhr2dMp98Z1kvGuu9TSnb" }

// 通过 workflowId(自动查找最新 running 实例)
{ "workflowId": "wf-20260428-001" }

// 返回
{
  "instanceId": "Hhr2dMp98Z1kvGuu9TSnb",
  "workflowName": "需求评审流程",
  "status": "running",
  "steps": [
    {
      "stepId": "task-write",
      "name": "撰写需求文档",
      "type": "task",
      "owner": "qa",
      "status": "completed",
      "executeSeq": 0,
      "output": { "status": "成功", "detail": "..." }
    }
  ]
}
```

#### `workflow_report` - 提交汇报

```json
// 输入
{
  "instanceId":    "Hhr2dMp98Z1kvGuu9TSnb",
  "submittedBy":   "manager",
  "summary":       "本周进展:...,上级意见:...",
  "stepFeedbacks": [
    { "stepId": "task-write", "content": "需补充背景章节" }
  ]
}

// 返回
{ "reportNo": 2, "message": "已记录第 2 次汇报" }
```

### 1.3 调用方式

MCP 工具通过标准 MCP 客户端调用。在支持 HTTP 传输的 Agent 的 MCP 配置中添加 WFE server:

```json
{
  "mcpServers": {
    "wfe": {
      "url": "http://{WFE_HOST}:3201/mcp"
    }
  }
}
```

配置后 agent 可直接调用以下工具：

**模版管理：** `workflow_template_save`、`workflow_template_get`、`workflow_template_list`

**基于模版创建：** `workflow_create_from_template`

**工作流操作：** `workflow_save`、`workflow_start`、`workflow_progress`、`workflow_report`、`workflow_pause`、`workflow_resume`、`workflow_terminate`

**查询：** `workflow_list_instances`、`workflow_get_instance`、`workflow_step_history`

---

## 二、HTTP 接口(管理后台 / 直接调用)

HTTP 接口与 MCP 工具共用同一套业务逻辑,适用于管理后台查询或其他未接入 MCP 的系统。

**Base URL:** `http://{WFE_HOST}:{WFE_PORT}/api/workflow`

### POST /save

```bash
curl -X POST http://localhost:3201/api/workflow/save \
  -H "Content-Type: application/json" \
  -d '{"definition": {...}}'

# 成功返回
{"workflowId":"wf-20260427-001","previewUrl":"http://...","message":"..."}

# 失败（已存在）
{"error":"工作流 wf-20260427-001 已存在，workflow_save 不允许覆盖..."}
```

### POST /start

```bash
curl -X POST http://localhost:3201/api/workflow/start \
  -H "Content-Type: application/json" \
  -d '{"workflowId": "wf-20260427-001"}'

# 成功返回
{"instanceId":"xxx","message":"工作流「...」已启动"}

# 失败（未先 save）
{"error":"工作流 wf-20260427-001 未找到，请先调用 workflow_save 保存..."}  
```

### GET /definitions/:workflowId

仅定义创建者可查询，返回完整定义。

```bash
curl http://localhost:3201/api/workflow/definitions/wf-20260427-001 \
  -H "x-api-token: $AGENT_API_TOKEN"

# 成功返回
{"workflowId":"wf-20260427-001","definition":{...}}

# 失败（不存在）
{"error":"工作流 wf-20260427-001 不存在"}
```

### GET /progress

仅实例创建者可查询。

```bash
# 通过 instanceId
curl "http://localhost:3201/api/workflow/progress?instanceId=xxx" \
  -H "x-api-token: $AGENT_API_TOKEN"

# 通过 workflowId
curl "http://localhost:3201/api/workflow/progress?workflowId=wf-20260428-001" \
  -H "x-api-token: $AGENT_API_TOKEN"

# 返回结构同 MCP workflow_progress 工具
```

### POST /report

```bash
curl -X POST http://localhost:3201/api/workflow/report \
  -H "Content-Type: application/json" \
  -d '{
    "instanceId": "xxx",
    "submittedBy": "manager",
    "summary": "汇报内容",
    "stepFeedbacks": [{"stepId": "task-write", "content": "意见"}]
  }'
```

### POST /templates — 保存/更新模版

```bash
curl -X POST http://localhost:3201/api/workflow/templates \
  -H "x-api-token: $AGENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"templateId": "tpl-xxx", "template": {"name": "...", "steps": [...]}}'

# 成功返回
{"templateId":"tpl-xxx","message":"模版「...」已保存"}
```

### GET /templates — 模版列表

```bash
# 返回当前 Agent 创建的模版和 system 公共模版
curl "http://localhost:3201/api/workflow/templates?page=1&pageSize=20" \
  -H "x-api-token: $AGENT_API_TOKEN"

# 返回
{"total":3,"page":1,"pageSize":20,"items":[...]}
```

### GET /templates/:templateId — 模版详情

```bash
curl http://localhost:3201/api/workflow/templates/tpl-requirement-review \
  -H "x-api-token: $AGENT_API_TOKEN"

# 成功返回
{"templateId":"tpl-requirement-review","name":"...","template":{...},"createdBy":"manager","createdAt":...,"updatedAt":...}

# 失败（不存在）
{"error":"模版 tpl-requirement-review 不存在"}
```

### POST /templates/:templateId/save — 基于模版保存工作流定义

```bash
curl -X POST http://localhost:3201/api/workflow/templates/tpl-requirement-review/save \
  -H "x-api-token: $AGENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "overrides": {
      "workflowId": "wf-20260612-001",
      "createdBy": "manager",
      "steps": [
        { "id": "task-write", "owner": "qa" },
        { "id": "review-doc", "owner": "BOSS" }
      ]
    }
  }'

# 成功返回（同 /save）
{"workflowId":"wf-20260612-001","previewUrl":"http://...","message":"..."}
```


---

## 三、创建并启动工作流（MCP 示例）

### 第一步：保存定义

调用 `workflow_save`，将定义存入数据库：

```json
{
  "definition": {
    "workflowId": "wf-20260427-001",
    "name": "需求评审流程",
    "createdBy": "manager",
    "groupId": true,
    "steps": [
      { "id": "start",       "type": "start",     "name": "开始", "description": "流程起始" },
      { "id": "task-write",  "type": "task",      "name": "撰写需求文档", "description": "撰写需求文档", "owner": "qa", "reminder": {}, "dependsOn": ["start"] },
      { "id": "review-doc",  "type": "review",    "name": "评审需求文档", "description": "审批需求文档", "owner": "BOSS", "reminder": {}, "dependsOn": ["task-write"] },
      {
        "id": "cond-review", "type": "condition", "name": "评审结果判断", "description": "判断评审是否通过",
        "when": "review-doc.output.asExpected == '是'",
        "gotoOnYes": ["end-ok"], "gotoOnNo": ["task-write"],
        "injectInput": { "revisionNote": "review-doc.output.detail" },
        "dependsOn": ["review-doc"]
      },
      { "id": "end-ok", "type": "end", "name": "流程完成", "description": "成功结束", "status": "success" }
    ]
  }
}
```

返回：
```json
{
  "workflowId": "wf-20260427-001",
  "previewUrl": "http://192.168.1.100:3201/web/?workflowId=wf-20260427-001",
  "message": "工作流「需求评审流程」已保存"
}
```

### 第二步：发送预览链接给需求方 review

将返回的 `previewUrl` 发给需求方，请其在浏览器打开确认工作流设计。

### 第三步：需求方 review 通过后启动实例

调用 `workflow_start`，传入已保存的 `workflowId`：

```json
{ "workflowId": "wf-20260427-001" }
```

返回：
```json
{ "instanceId": "abc123xyz", "message": "工作流「需求评审流程」已启动" }
```

---

## 三-A、基于模版创建并启动工作流（MCP 示例）

当有**固定流程骨架**需要多次复用时，推荐先存模版，每次启动时只补全运行时字段。

### 第一步：保存模版（一次性操作）

调用 `workflow_template_save`，将固定的流程骨架存入：

```json
{
  "template": {
    "templateId": "tpl-requirement-review",
    "name": "需求评审流程模版",
    "description": "标准需求评审骨架",
    "createdBy": "manager",
    "steps": [
      { "id": "start",       "type": "start",  "name": "开始", "description": "流程起始" },
      { "id": "task-write",  "type": "task",   "name": "撰写需求文档", "description": "撰写需求文档", "reminder": {} },
      { "id": "review-doc",  "type": "review", "name": "评审需求文档", "description": "审批需求文档", "reminder": {} },
      {
        "id": "cond-review", "type": "condition", "name": "评审结果判断",
        "when": "review-doc.output.asExpected == '是'",
        "gotoOnYes": ["end-ok"], "gotoOnNo": ["task-write"],
        "injectInput": { "revisionNote": "review-doc.output.detail" },
        "dependsOn": ["review-doc"]
      },
      { "id": "end-ok", "type": "end", "name": "流程完成", "description": "成功结束", "status": "success" }
    ]
  }
}
```

返回：`{ "templateId": "tpl-requirement-review", "message": "模版「需求评审流程模版」已保存" }`

### 第二步：基于模版保存工作流定义（每次启动前）

调用 `workflow_create_from_template`，提供运行时才确定的字段，生成并保存 workflow definition：

```json
{
  "templateId": "tpl-requirement-review",
  "overrides": {
    "workflowId": "wf-20260612-001",
    "name":       "2026-Q2 需求评审",
    "createdBy":  "manager",
    "groupId":    true,
    "steps": [
      { "id": "task-write", "owner": "qa",   "dependsOn": ["start"] },
      { "id": "review-doc", "owner": "BOSS", "dependsOn": ["task-write"] }
    ]
  }
}
```

返回：`{ "workflowId": "wf-20260612-001", "previewUrl": "...", "message": "..." }`

review 通过后，再调用 `workflow_start` 启动已保存的 workflow。

---

## 四、调度消息路由

### 自动小群模式（默认）

任务图 JSON 中不设置 `groupId` 时，引擎会按 task/review 节点自动建立 per-step 小群。同一节点的派发、提醒、恢复和格式错误提示复用同一个小群；群成员包含节点 owner、`createdBy`、`requirementFrom`（如有）和引擎自身。自动建群失败时才降级私聊对应 `owner` 或 `createdBy`。消息末尾会提示回复方式：

```
完成后请在群里 **@{引擎账号名}** 回复 JSON:
```

### 固定群模式

任务图 JSON 中设置字符串 `groupId` 后，该值会被视为已有 teamchat 群组 ID。**引擎所有发往 teamchat 的消息**（任务派发、审批请求、完成通知、异常通知、超时催报）都会发到该群，并 @mention 收件人。消息末尾会提示回复方式：

```
完成后请在群里 **@{引擎账号名}** 回复 JSON:
```

示例：
```json
{ "groupId": "business-group-id" }
```

### 实例级自动大群模式

任务图 JSON 中设置 `groupId: true` 时，引擎会为每个 workflow instance 自动建立一个全流程大群。所有 task/review 节点复用同一个群，适合需要统一讨论上下文的流程。群成员包含：

- 所有 task/review 节点的 `owner`
- `createdBy`
- `requirementFrom`（如有）
- 引擎自身账号

示例：
```json
{ "groupId": true }
```

**群模式下的回调格式**:在群里 @mention 引擎账号,后接 JSON(一行或多行均可):

```
@{引擎账号名} {"instanceId":"abc123","stepId":"task-write","type":"task",...}
```

> 引擎启动时自动从 teamchat 获取自身的实际显示名称，群消息中的 mention 名称必须与引擎账号的**实际显示名称**完全一致才会被识别处理。字符串 `groupId` 是 teamchat 群组 ID，可从群设置中获取；boolean `true` 不是群 ID，而是自动建实例级大群的开关。

---

## 五、Agent 汇报任务结果(task 回调)

**谁发:** 执行 task 的 agent(`owner`)
**发给:** 引擎账号（私聊），或在任务群里 @mention 引擎账号
**触发时机:** 收到引擎派发消息后,完成执行时汇报

```
@{引擎账号名} {"instanceId":"abc123xyz","stepId":"task-write","type":"task","status":"成功","detail":"需求文档已完成"}
```

或多行格式:

```json
@{引擎账号名}
{
  "instanceId": "abc123xyz",
  "stepId": "task-write",
  "type": "task",
  "status": "成功",
  "detail": "需求文档已完成,路径:/path/to/doc.md"
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `instanceId` | string | ✅ | 工作流实例 ID(派发消息中包含) |
| `stepId` | string | ✅ | 节点 ID(派发消息中包含) |
| `type` | string | ✅ | 固定为 `"task"` |
| `status` | enum | ✅ | `进行中` / `成功` / `失败` |
| `detail` | string | ✅ | 执行结果详情；推荐使用 markdown 格式，**不超过 1000 字符**；详细报告写入本轮交付目录并通过 `artifacts` 登记；相对路径基于本轮目录解析 |
| `artifacts` | Array<{name: string; path: string}> | — | 本轮交付物，可省略；文件必须存在、可读且真实路径位于本轮目录内 |
| *(额外字段)* | string | 视配置 | 节点配置了 `extraReplyFields` 时，按派发消息中的字段说明填写；`required: true` 的字段缺失时引擎会拒绝并提示重新汇报 |

> 汇报 `进行中` 时,引擎记录进度但不推进流程,节点保持 `dispatched`。

task/review 节点可配置 `"replyMode": "auto"`，使 Agent 形成最终结果后直接回复 WFE，不再询问用户是否提交。未配置或配置为 `manual` 时保持原有确认流程；该字段不改变回复格式和 WFE 校验规则。

### 5.1 节点配置 `extraReplyFields`

在 task 节点定义中加 `extraReplyFields`，可要求执行者在汇报 JSON 中携带额外字段：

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

| 子字段 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| `name` | string | ✅ | 字段名，执行者在回复 JSON 中使用此 key |
| `description` | string | ✅ | 字段描述，派发消息中展示给执行者 |
| `required` | boolean | ❌ | 是否必填，默认 `false`；为 `true` 时缺失则引擎拒绝并提示重新汇报 |
审批回跳轮次会由引擎自动追加 `revisionResponse` 字段。执行者可在 `status=进行中` 时暂不填写，但提交 `status=成功` 时必须逐项说明打回意见的处理动作与验证证据。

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

额外字段直接打平到 JSON 顶层，引擎存入节点 output 后可在下游 condition 节点的 `when` 表达式中引用，如 `task-dev.output.prUrl`。

---

## 六、审批人汇报审批结果(review 回调)

**谁发:** 审批人(`owner`,可以是 agent 或 person)
**发给:** 引擎账号（私聊），或在任务群里 @mention 引擎账号

```
@{引擎账号名} {"instanceId":"abc123xyz","stepId":"review-doc","type":"review","asExpected":"否","detail":"文档结构有问题"}
```

或多行格式:

```json
@{引擎账号名}
{
  "instanceId": "abc123xyz",
  "stepId": "review-doc",
  "type": "review",
  "asExpected": "否",
  "detail": "文档结构有问题,需要补充背景章节"
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `instanceId` | string | ✅ | 工作流实例 ID |
| `stepId` | string | ✅ | 节点 ID |
| `type` | string | ✅ | 固定为 `"review"` |
| `asExpected` | enum | ✅ | `是`(通过)/ `否`(打回) |
| `detail` | string | ✅ | 审批意见；推荐使用 markdown 格式，**不超过 1000 字符**；详细报告写入本轮交付目录并通过 `artifacts` 登记；相对路径基于本轮目录解析 |
| `artifacts` | Array<{name: string; path: string}> | — | 本轮交付物，可省略；文件必须存在、可读且真实路径位于本轮目录内 |

---

## 七、格式错误处理

消息格式不合规时，引擎会回复发件方说明原因：私聊消息回私聊，群消息回原群并 @mention 发件方。

```
[wfe] 格式错误:task 汇报缺少必填字段(status、detail),请重新汇报。
```

---

## 八、完成通知

工作流到达 `end` 节点时,引擎自动通知 `createdBy`:

**成功完成:**
```
[wfe] ✅ 工作流「需求评审流程」(abc123xyz)已成功完成。
```

**失败终止:**
```
[wfe] ❌ 工作流「需求评审流程」(abc123xyz)已终止。
```

---

## 九、异常通知

节点执行过程中发生未捕获异常时,引擎通知 `createdBy`:

```
[wfe] ❌ 工作流「需求评审流程」(abc123xyz)在步骤「撰写需求文档」发生异常,流程终止。

错误:sendDirect failed: connection refused
```

---

## 十、超时催报

引擎定期扫描(默认每小时)处于 `dispatched` 或 `running` 状态超过 3 天的节点,自动向 `owner` 发催报:

```
[wfe] ⏰ 超时催报

工作流「需求评审流程」(abc123xyz)中的步骤「撰写需求文档」已超过 3 天未完成。

步骤ID:task-write

如已完成请重新汇报结果。
```

---

## 十一、典型流程示例

以「需求评审流程」为例,完整交互时序:

```
经理 → wfe:    {"type":"workflow_start","definition":{...}}
wfe  → 经理:   [wfe] ✅ 工作流已启动,实例 ID:abc123

wfe  → qa:     [wfe] 📋 任务派发:撰写需求文档(instanceId: abc123, stepId: task-write)

qa   → wfe:    @工作流机器人 {"instanceId":"abc123","stepId":"task-write","type":"task","status":"成功","detail":"文档已完成"}

wfe  → BOSS: [wfe] 📝 审批请求:评审需求文档(附 task 输出内容)

BOSS → wfe:  @工作流机器人wfe {"instanceId":"abc123","stepId":"review-doc","type":"review","asExpected":"否","detail":"需补充背景"}

# condition 判断 → 循环回跳,task-write 重置,注入 revisionNote
wfe  → qa:     [wfe] 📋 任务派发:撰写需求文档(附加信息:revisionNote: 需补充背景)
# 群模式下:@qa 发到群里,消息末尾提示 @{引擎账号名} 回复

qa   → wfe:    @工作流机器人 {"instanceId":"abc123","stepId":"task-write","type":"task","status":"成功","detail":"已补充背景章节"}

wfe  → BOSS: [wfe] 📝 审批请求:评审需求文档(第二轮)

BOSS → wfe:  @工作流机器人 {"instanceId":"abc123","stepId":"review-doc","type":"review","asExpected":"是","detail":"通过"}

# condition 判断 → end-ok → 流程完成
wfe  → 经理:   [wfe] ✅ 工作流「需求评审流程」(abc123)已成功完成。
```

---

## 十二、condition 节点 `when` 表达式规范

`when` 字段必须是**合法的 JavaScript 表达式**，引擎用 `eval` 求值，结果转 Boolean 决定走 `gotoOnYes` 还是 `gotoOnNo`。

### 引用上游输出

在表达式中用 `stepId.output.field` 格式引用上游节点的输出字段，引擎会在求值前将其替换为该字段的实际值（JSON 序列化）。

```
stepId.output.field
```

- `stepId`：上游节点的 `id`（支持连字符，如 `code-review`）
- `output`：固定关键字
- `field`：输出 JSON 中的字段名

### 支持的运算符

| 运算符 | 含义 | 示例 |
|--------|------|------|
| `==`   | 相等 | `review-doc.output.asExpected == '是'` |
| `!=`   | 不等 | `review-doc.output.asExpected != '否'` |
| `>`、`>=`、`<`、`<=` | 数值比较 | `task-a.output.score >= 60` |
| `&&`   | 逻辑与 | `a.output.x == '是' && b.output.y >= 10` |
| `\|\|`  | 逻辑或 | `a.output.x == '是' \|\| b.output.y >= 10` |

> **注意**：字符串值必须加引号（单引号或双引号均可），数字不加引号。

### 示例

```json
// 字符串比较
"when": "review-doc.output.asExpected == '是'"

// 数值比较
"when": "task-a.output.score >= 60"

// 复合条件
"when": "review-doc.output.asExpected == '是' && task-a.output.score >= 60"
```

### 校验

`workflow_save` 时引擎会校验 `when` 是否为合法 JS 表达式，不合法直接报错拒绝保存。

---

## 十三、任务图 JSON 完整字段参考

详见[任务图 JSON 规范](../skills/wfe-workflow/references/workflow-json-spec.md)。

---

## 十四、注意事项

1. **所有消息必须包含 `@{引擎账号名}`**:发给引擎的消息(私聊或群聊),内容中必须包含 `@{引擎账号名}` 部分,引擎才会处理,否则直接忽略
2. **`workflowId` 生成与唯一性**：保存或从模版创建时可省略，由 WFE 自动生成；显式传入的 `workflowId` 不允许重复，需更新定义时请使用新的 ID（如加 `-v2` 后缀）。同一 `workflowId` 可多次调用 `workflow_start`，每次创建独立实例。
2. **消息必须是 JSON**:非 JSON 消息会被引擎忽略
3. **`instanceId` 从派发消息中获取**:引擎在派发消息中包含 `instanceId` 和 `stepId`,Agent 汇报时需原样带回
