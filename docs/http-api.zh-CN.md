[English](https://github.com/SapiensStack/mesh/blob/main/docs/http-api.md) · **简体中文**

# Workflow HTTP API 接口说明

本文档依据当前代码实现整理，覆盖 WFE 服务对外暴露的全部 HTTP 接口。接口实现入口为：

- REST API：`src/http/routes/workflow.ts`
- MCP Streamable HTTP：`src/http/server.ts`
- 业务处理与返回结构：`src/http/handlers/workflow.ts`

> 文档基线：2026-09-14。本文描述的是当前实现，而非历史设计稿。
> `/web/*` 是前端静态资源及 SPA fallback，不属于 API，故不在接口清单中展开。

## 1. 基本约定

### 1.1 服务地址

- REST Base URL：`{WFE_BASE_URL}/api/workflow`
- MCP Endpoint：`{WFE_BASE_URL}/mcp`
- 默认监听地址：`0.0.0.0:{WFE_PORT}`
- `{WFE_BASE_URL}` 通常取 `WFE_HOST`；未配置时使用服务启动时推导出的本机地址和 `WFE_PORT`

示例：

```text
http://localhost:3201/api/workflow
```

### 1.2 数据格式

- 请求体使用 `application/json`。
- 成功响应均为 JSON；REST 接口当前通常返回 HTTP `200`，未使用 `201` 或 `204`。
- 通用错误响应：

```json
{
  "error": "错误说明"
}
```

- 数据库实体字段使用 `snake_case`，业务 DTO 多使用 `camelCase`。具体以各接口响应示例为准。
- 所有数值时间戳均为 Unix 毫秒；健康检查的 `time` 为 ISO 8601 字符串。

### 1.3 当前鉴权规则

| 接口范围 | 鉴权方式 |
|---|---|
| `GET /logs` | `Authorization: Bearer <admin-token>`，或 `x-api-token: <agent-token>`；agent token 对应用户必须为 `agent` |
| `GET/POST /tasks/...` | 查询参数 `token`，HMAC 签名，有效期默认 14 天，并绑定表单类型、实例、节点和 owner；owner 必须为 `person` |
| `GET/POST /reviews/...` | 同上 |
| `POST /reminders/:id/cancel`、`POST /reminders/:id/run-once` | 请求体传 `viewerKind`、`viewerId`，由 Sabio 管理端身份校验；`person` 还必须是该提醒的 `report_to` |
| `POST /save`、`POST /start`、模板生成正式 workflow 的接口 | `x-api-token: <agent-token>`；创建者由鉴权身份覆盖，启动者必须是创建者 |
| workflow 进度、定义、实例和模版查询接口，以及实例 pause/resume 接口 | Agent 使用 `x-api-token`，仅查看或操作自己创建的资源；person 管理后台令牌由 Sabio 代理按公司成员创建者范围过滤实例列表，不能操作其他人创建的实例；admin 使用管理令牌保持全量权限。模版额外包含 `system` 公共模版 |
| WFE 自身 Web 页面发起的只读查询 | 请求头 `x-wfe-web-access: 1`；仅豁免进度、定义、实例和模版 GET 查询，不适用于任何写接口 |
| 其他未单列 REST 接口 | 当前实现未做统一认证或授权校验 |
| `/mcp` | 请求头 `x-api-token` 必填，并通过 Sabio `GET /api/auth/me` 验证 |

> 安全提示：`terminate`、`revert`、定义删除、提醒查询及内部 `teamchat-context` 接口当前仍未统一认证。若服务暴露到非可信网络，应先在网关限制访问，或补充统一认证授权。

> `x-wfe-web-access` 是无登录 Web 页面使用的来源标记，不是安全凭据，外部调用方可以伪造。该标记按产品约定仅用于只读展示豁免；生产部署仍应通过网关限制 WFE API 的网络访问范围。

### 1.4 接口总览

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| GET | `/ping` | 健康检查 | 无 |
| GET | `/logs` | 分页读取运行日志 | 管理员或 Agent token |
| POST | `/save` | 保存工作流定义 | Agent token |
| POST | `/start` | 启动已保存的工作流 | 创建者 Agent token |
| GET | `/progress` | 查询实例进展 | 创建者 Agent token 或 admin token |
| POST | `/report` | 提交工作流汇报 | 无 |
| POST | `/terminate` | 终止实例 | 无 |
| POST | `/revert` | 回退实例到历史节点 | 无 |
| POST | `/instances/:instanceId/pause` | 暂停实例 | 创建者 Agent token 或 admin token |
| POST | `/instances/:instanceId/resume` | 恢复实例 | 创建者 Agent token 或 admin token |
| GET | `/instances` | 分页查询实例 | 创建者 Agent token 或 admin token |
| GET | `/instances/:instanceId` | 查询实例详情 | 创建者 Agent token 或 admin token |
| GET | `/instances/:instanceId/steps/:stepId/history` | 查询节点执行历史 | 创建者 Agent token 或 admin token |
| GET | `/instances/:instanceId/steps/:stepId/teamchat-context` | 查询节点群聊成员上下文 | 无 |
| GET | `/tasks/:instanceId/:stepId` | 获取真人任务表单数据 | 表单 token |
| POST | `/tasks/:instanceId/:stepId/submit` | 提交真人任务反馈 | 表单 token |
| GET | `/reviews/:instanceId/:stepId` | 获取真人审批表单数据 | 表单 token |
| POST | `/reviews/:instanceId/:stepId/submit` | 提交真人审批结果 | 表单 token |
| GET | `/definitions/:workflowId` | 获取工作流定义 | 创建者 Agent token 或 admin token |
| DELETE | `/definitions/:workflowId` | 删除工作流定义 | 请求体声明创建者 ID |
| POST | `/templates` | 新增或更新模板 | 创建者 Agent token |
| GET | `/templates` | 分页查询模板 | Agent token 或 admin token |
| GET | `/templates/:templateId` | 查询模板详情 | Agent token 或 admin token |
| POST | `/templates/:templateId/save` | 从模板生成并保存定义 | 创建者 Agent token |
| POST | `/templates/:templateId/start` | 从模板生成定义并启动 | 创建者 Agent token |
| GET | `/reminders` | 分页查询定时提醒 | 无 |
| GET | `/reminders/:id` | 查询定时提醒详情 | 无 |
| POST | `/reminders/:id/cancel` | 取消定时提醒 | 管理端查看者身份 |
| POST | `/reminders/:id/run-once` | 立即触发一次提醒 | 管理端查看者身份 |
| MCP | `/mcp` | MCP Streamable HTTP 协议入口 | Agent token |

## 2. 公共数据模型

### 2.1 WorkflowDefinitionInput / WorkflowDefinitionJSON

```ts
type WorkflowDefinitionInput = {
  workflowId?: string
  name: string
  description: string
  createdBy: string
  requirementFrom: string
  groupId?: string | true
  reportConfig?: {
    reporter?: string
    intervalMinutes: number
  }
  steps: WorkflowStep[]
}
```

创建接口接收 `WorkflowDefinitionInput`，其中 `workflowId` 可选。保存后形成的标准 `WorkflowDefinitionJSON` 中，`workflowId` 始终存在。

调用方不提供 `workflowId` 时，WFE 按以下格式生成：

```text
wf_{name-slug}_{YYMMDD}_{nanoid(8)}
```

- `name-slug`：流程名称转小写，连续非 `a-z`、数字、下划线、连字符的内容替换为 `-`，去除首尾 `-`，最多保留 24 个字符。
- 名称无法形成有效英文 slug（例如纯中文名称）时使用 `workflow`。
- 日期来自 UTC 日期，格式为两位年份、月份和日期。
- 末尾为 8 位 Nano ID 随机串。
- 例如：`Requirement Review V2` 可生成 `wf_requirement-review-v2_260914_V1StGXR8`。

`groupId` 的含义：

- 不传：task/review 节点按需自动创建节点级小群。
- 字符串：复用指定固定群。
- `true`：自动创建实例级大群，所有 task/review 节点复用。

工作流定义不接受未声明字段。顶层、节点、`reportConfig`、`reminder` 和 `extraReplyFields` 中出现未知字段时，保存会失败。

### 2.2 WorkflowStep

所有节点共享字段：

```ts
type BaseStep = {
  id: string
  type: 'start' | 'task' | 'review' | 'validate' | 'condition' | 'join' | 'end'
  name: string
  description: string
  dependsOn?: string[]
  onError?: string
}
```

各节点额外字段：

| `type` | 额外字段 |
|---|---|
| `start` | 无 |
| `task` | `owner: string`；`reminder: { intervalMinutes?: number }`；可选 `replyMode: "manual" | "auto"`、`extraReplyFields` |
| `review` | `owner: string`；`reminder: { intervalMinutes?: number }`；可选 `replyMode: "manual" | "auto"` |
| `validate` | `script: string` |
| `condition` | `when: string`；`gotoOnYes: string[]`；`gotoOnNo: string[]`；可选 `injectInput: Record<string, string>` |
| `join` | 可选 `reminder: { intervalMinutes?: number }` |
| `end` | `status: "success" | "failed"`；可选 `reason: string` |

`task.extraReplyFields`：

```ts
type ExtraReplyField = {
  name: string
  description: string
  required?: boolean
}
```

`replyMode` 默认是 `manual`，Agent 完成节点后先向用户确认再回复 WFE；设为 `auto` 时，Agent 形成最终结果后直接回复 WFE。该配置仅影响 Agent 的回复确认行为，不改变节点状态与回调校验规则。

主要图校验规则：

- 创建输入中的 `workflowId` 可选，缺省时自动生成；保存后的标准定义中必定包含该字段。
- `name`、`description`、`createdBy`、`requirementFrom`、非空 `steps` 必填。
- 有且仅有一个 `start`，且它不能有入边。
- 至少一个 `end`；其中有且仅有一个 `status="success"` 的结束节点。
- 所有 `dependsOn`、`onError`、条件分支目标必须引用存在的节点。
- step `id` 不可重复；同一 `from/to` 不可同时声明多种边类型。
- `task`、`review` 必须显式提供 `owner` 和 `reminder`；提醒间隔必须为正数，未提供间隔时默认 30 分钟。
- `condition.when` 必须是合法 JavaScript 表达式；`gotoOnYes`、`gotoOnNo` 均为非空字符串数组且目标不能重复或交叉。
- `join` 至少有 2 条入边。

完整定义示例：

```json
{
  "workflowId": "wf-demo-001",
  "name": "需求交付流程",
  "description": "开发完成后由 QA 验收",
  "createdBy": "agent-manager-id",
  "requirementFrom": "person-requester-id",
  "reportConfig": {
    "reporter": "person-requester-id",
    "intervalMinutes": 60
  },
  "steps": [
    {
      "id": "start",
      "type": "start",
      "name": "开始",
      "description": "流程入口"
    },
    {
      "id": "develop",
      "type": "task",
      "name": "开发",
      "description": "完成需求开发",
      "owner": "agent-developer-id",
      "dependsOn": ["start"],
      "reminder": {},
      "extraReplyFields": [
        { "name": "prUrl", "description": "合并请求地址", "required": true }
      ]
    },
    {
      "id": "review",
      "type": "review",
      "name": "验收",
      "description": "确认交付结果",
      "owner": "person-reviewer-id",
      "dependsOn": ["develop"],
      "reminder": { "intervalMinutes": 30 }
    },
    {
      "id": "done",
      "type": "end",
      "name": "完成",
      "description": "流程成功结束",
      "status": "success",
      "dependsOn": ["review"]
    }
  ]
}
```

### 2.3 持久化实体

实例对象：

```ts
type WorkflowInstance = {
  instance_id: string
  workflow_id: string
  status: 'running' | 'paused' | 'completed' | 'failed'
  created_by: string
  created_at: number
  updated_at: number
}
```

节点状态对象：

```ts
type StepState = {
  instance_id: string
  step_id: string
  execute_seq: number
  status: 'pending' | 'paused' | 'dispatched' | 'running' | 'completed' | 'failed'
  output: object | null
  dispatched_at: number | null
  inject_input: object | null
  created_at: number
}
```

边状态对象：

```ts
type EdgeState = {
  instance_id: string
  from_step_id: string
  to_step_id: string
  from_execute_seq: number
  kind: 'normal' | 'condition' | 'error'
  branch: 'yes' | 'no' | null
  status: 'unreach' | 'passed' | 'skipped'
  updated_at: number
}
```

## 3. 基础与运维接口

### 3.1 健康检查

`GET /ping`

无需参数和鉴权。

响应 `200`：

```json
{
  "ok": true,
  "service": "wfe",
  "time": "2026-09-14T08:00:00.000Z"
}
```

### 3.2 查询运行日志

`GET /logs`

请求头二选一：

```http
Authorization: Bearer <admin-token>
```

```http
x-api-token: <agent-token>
```

查询参数：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---:|---|---|
| `type` | string | 否 | `out` | 仅 `error` 会读取/筛选错误日志，其余值按 `out` 处理 |
| `page` | integer | 否 | `1` | 最小值强制为 1 |
| `pageSize` | integer | 否 | `100` | 限制为 1～500 |

响应 `200`：

```json
{
  "lines": ["2026-09-14T08:00:00.000Z service started"],
  "total": 1,
  "page": 1,
  "pageSize": 100,
  "pages": 1
}
```

错误：缺少令牌返回 `401`；令牌无效或 agent token 对应身份不是 `agent` 时返回 `403`。

## 4. 工作流定义接口

### 4.1 保存工作流定义

`POST /save`

请求体：

```json
{
  "definition": { "...": "WorkflowDefinitionJSON" }
}
```

响应 `200`：

```json
{
  "workflowId": "wf-demo-001",
  "previewUrl": "https://wfe.example.com/web/workflows/wf-demo-001",
  "message": "工作流「需求交付流程」已保存，workflowId: wf-demo-001"
}
```

行为说明：

- `definition.workflowId` 可选；缺省时由 WFE 自动生成，并通过响应的 `workflowId` 返回。
- 保存前执行字段和 DAG 完整校验。
- 仅允许新增，不覆盖同名 `workflowId`；重复保存返回 `400`。
- `previewUrl` 基于 `WFE_HOST` 生成。

错误：请求字段或定义不合法、定义已存在返回 `400`。

### 4.2 查询工作流定义

`GET /definitions/:workflowId`

Agent 请求必须携带 `x-api-token` 且必须是该定义的创建者；admin 可携带 `Authorization: Bearer <admin-token>` 查看任意定义。响应保留完整定义内容。

响应 `200`：

```json
{
  "workflowId": "wf-demo-001",
  "definition": { "...": "WorkflowDefinitionJSON" }
}
```

错误：缺少或无效 token 返回 `401`；非创建者返回 `403`；定义不存在返回 `404`；数据库中的定义 JSON 无法解析返回 `400`。

### 4.3 删除工作流定义

`DELETE /definitions/:workflowId`

请求体：

```json
{
  "callerAgentId": "agent-manager-id"
}
```

响应 `200`：

```json
{
  "workflowId": "wf-demo-001",
  "message": "工作流 wf-demo-001 已删除"
}
```

限制：

- `callerAgentId` 必须与定义的 `created_by` 完全一致；当前仅比较请求体字段，未校验调用者身份令牌。
- 存在 `running` 实例时禁止删除。

错误：字段缺失或存在运行实例返回 `400`，创建者不匹配返回 `403`，定义不存在返回 `404`。

## 5. 工作流执行接口

### 5.1 启动工作流

`POST /start`

请求体：

```json
{
  "workflowId": "wf-demo-001",
  "leaseIds": ["lease-001", "lease-002"]
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `workflowId` | string | 是 | 已保存的工作流定义 ID |
| `leaseIds` | string[] | 否 | 临时 Agent 租约 ID；服务会去空、去重并在节点派发前绑定 |

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "message": "工作流「需求交付流程」已启动"
}
```

错误：`workflowId` 缺失或定义损坏返回 `400`，定义不存在返回 `404`。调度或租约绑定异常也由当前路由归一为 `400`。

### 5.3 查询工作流进展

`GET /progress`

Agent 请求必须携带 `x-api-token` 且必须是目标实例的创建者；admin 可携带 `Authorization: Bearer <admin-token>` 查看任意实例。

查询参数 `instanceId` 和 `workflowId` 至少提供一个；若同时提供，优先使用 `instanceId`。使用 `workflowId` 时查询该定义最新的 `running` 或 `paused` 实例。

```text
GET /api/workflow/progress?instanceId=inst-abc123
GET /api/workflow/progress?workflowId=wf-demo-001
```

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "workflowName": "需求交付流程",
  "status": "running",
  "steps": [
    {
      "stepId": "develop",
      "name": "开发",
      "type": "task",
      "owner": "agent-developer-id",
      "status": "completed",
      "executeSeq": 0,
      "output": {
        "status": "成功",
        "detail": "开发完成",
        "prUrl": "https://gitlab.example.com/group/project/-/merge_requests/1"
      }
    }
  ]
}
```

说明：响应不包含 `start`、`condition`、`end` 节点；尚无状态记录的业务节点以 `pending` 和 `executeSeq: null` 返回。

错误：两个查询条件都缺失返回 `400`；实例不存在或指定工作流没有运行实例返回 `404`。

### 5.4 提交工作流汇报

`POST /report`

请求体：

```json
{
  "instanceId": "inst-abc123",
  "submittedBy": "manager-id",
  "summary": "本轮开发和测试均已完成",
  "stepFeedbacks": [
    {
      "stepId": "develop",
      "content": "后续补充性能测试"
    }
  ]
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `instanceId` | string | 是 | 实例 ID |
| `submittedBy` | string | 是 | 汇报人 ID |
| `summary` | string | 是 | 汇报内容 |
| `stepFeedbacks` | `{stepId, content}[]` | 否 | 写入对应节点的指导意见 |

响应 `200`：

```json
{
  "reportNo": 1,
  "message": "已记录第 1 次汇报"
}
```

错误：必填字段缺失返回 `400`；实例或定义不存在返回 `404`。

### 5.5 终止工作流实例

`POST /terminate`

请求体：

```json
{
  "instanceId": "inst-abc123",
  "reason": "需求取消"
}
```

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "message": "工作流实例 inst-abc123 已终止，原因：需求取消"
}
```

`running` 或 `paused` 实例可终止。终止会将实例置为失败终态、停止汇报与节点提醒、通知执行中或已暂停节点、清理自动群，并尝试释放临时 Agent 租约。

### 5.6 暂停与恢复工作流实例

```http
POST /instances/:instanceId/pause
POST /instances/:instanceId/resume
```

两个接口均要求创建者 Agent token 或 admin token。暂停会阻止新节点调度，将当前 `dispatched/running` 节点置为 `paused`，并通知节点 owner；恢复只重新派发当前图路径可执行的 paused 节点。

暂停响应：

```json
{
  "instanceId": "inst-abc123",
  "status": "paused",
  "pausedStepIds": ["develop"]
}
```

恢复响应状态为 `running`，节点字段为 `resumedStepIds`。暂停和恢复接口完成状态切换及调度触发后返回；通知失败记录日志，恢复通知失败沿用现有节点和实例失败处理。

错误：字段缺失或实例非运行态返回 `400`；实例不存在返回 `404`。

### 5.6 回退工作流实例

`POST /revert`

请求体：

```json
{
  "instanceId": "inst-abc123",
  "targetStepId": "develop",
  "reason": "验收未通过，需要修复",
  "revertedBy": "reviewer-id"
}
```

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "targetStepId": "develop",
  "reason": "验收未通过，需要修复",
  "revertedBy": "reviewer-id",
  "message": "工作流实例 inst-abc123 已 revert 到节点 develop，原因：验收未通过，需要修复，操作人：reviewer-id"
}
```

目标节点必须是该实例已到达过且允许回退的节点，具体执行轮次由调度器管理。

错误：必填字段缺失、状态或目标节点不允许回退返回 `400`；实例或节点不存在时通常返回 `404`。

## 6. 实例查询接口

### 6.1 查询实例列表

`GET /instances`

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---:|---|---|
| `status` | string | 否 | - | 逗号分隔；有效值为 `running,paused,completed,failed`，无效项被忽略 |
| `workflowId` | string | 否 | - | 模糊匹配 |
| `page` | integer | 否 | `1` | 页码 |
| `pageSize` | integer | 否 | `20` | 每页条数 |

Agent 仅能查询自己创建的实例，且不能通过查询参数指定其他创建者；admin 返回所有创建者的实例。

响应 `200`：

```json
{
  "list": [
    {
      "instance_id": "inst-abc123",
      "workflow_id": "wf-demo-001",
      "workflow_name": "需求交付流程",
      "status": "running",
      "created_by": "agent-manager-id",
      "created_at": 1789372800000,
      "updated_at": 1789372800000
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 20
}
```

缺少或无效 Agent token 返回 `401`，无效 admin token 返回 `403`。

### 6.2 查询实例详情

`GET /instances/:instanceId`

Agent 请求必须携带 `x-api-token` 且必须是该实例的创建者；admin 可携带 `Authorization: Bearer <admin-token>` 查看任意实例。

响应 `200`：

```json
{
  "instance": {
    "instance_id": "inst-abc123",
    "workflow_id": "wf-demo-001",
    "status": "running",
    "created_by": "agent-manager-id",
    "created_at": 1789372800000,
    "updated_at": 1789372800000
  },
  "definition": { "...": "WorkflowDefinitionJSON" },
  "stepStates": [
    {
      "instance_id": "inst-abc123",
      "step_id": "develop",
      "execute_seq": 0,
      "status": "completed",
      "output": { "status": "成功", "detail": "开发完成" },
      "dispatched_at": 1789372800000,
      "inject_input": null,
      "created_at": 1789372800000
    }
  ],
  "edgeStates": [
    {
      "instance_id": "inst-abc123",
      "from_step_id": "develop",
      "to_step_id": "review",
      "from_execute_seq": 0,
      "kind": "normal",
      "branch": null,
      "status": "passed",
      "updated_at": 1789372800000
    }
  ]
}
```

`stepStates` 仅返回各节点最新执行轮次；`output`、`inject_input` 已从数据库 JSON 字符串解析为对象。

错误：实例或定义不存在返回 `404`；数据解析异常返回 `400`。

### 6.3 查询节点执行历史

`GET /instances/:instanceId/steps/:stepId/history`

Agent 请求必须携带 `x-api-token` 且必须是该实例的创建者；admin 可携带 `Authorization: Bearer <admin-token>` 查看任意实例。

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "develop",
  "history": [
    {
      "instance_id": "inst-abc123",
      "step_id": "develop",
      "execute_seq": 0,
      "status": "completed",
      "output": { "status": "失败", "detail": "首次执行失败" },
      "dispatched_at": 1789372800000,
      "inject_input": null,
      "created_at": 1789372800000
    }
  ]
}
```

实例不存在返回 `404`。节点不存在或没有执行记录时，当前实现返回 `200` 和空 `history`。

### 6.4 查询节点 Teamchat 上下文

`GET /instances/:instanceId/steps/:stepId/teamchat-context`

仅适用于 `task`、`review` 节点。

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "develop",
  "workflowName": "需求交付流程",
  "stepName": "开发",
  "createdBy": "agent-manager-id",
  "requirementFrom": "person-requester-id",
  "ownerId": "agent-developer-id",
  "memberIds": [
    "agent-developer-id",
    "agent-manager-id",
    "wfe-agent-id",
    "person-requester-id"
  ]
}
```

`memberIds` 已去重，组成规则为节点 owner、工作流创建者、WFE 自身及需求来源人。

错误：定义损坏返回 `400`；实例或定义不存在、节点不存在或类型不适用返回 `404`。

## 7. 真人任务表单接口

以下接口只允许 owner 类型为 `person` 的 `task` 节点使用。`token` 默认有效 14 天，并绑定 `task` 类型、`instanceId`、`stepId` 和 owner。

### 7.1 获取任务表单数据

`GET /tasks/:instanceId/:stepId?token=<form-token>`

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "manual-task",
  "workflowId": "wf-demo-001",
  "workflowName": "需求交付流程",
  "workflowDescription": "开发完成后由 QA 验收",
  "stepName": "人工处理",
  "stepDescription": "完成线下操作",
  "owner": "person-owner-id",
  "status": "dispatched",
  "submitted": false,
  "extraReplyFields": [
    { "name": "ticketUrl", "description": "工单地址", "required": true }
  ],
  "output": null
}
```

已完成节点仍可查询，此时 `submitted=true` 且 `output` 返回已提交结果。

错误：token 缺失、无效、过期、不匹配或 owner 非真人返回 `403`；实例、定义或节点不存在返回 `404`；节点类型错误或尚未开始返回 `400`。

### 7.2 提交任务反馈

`POST /tasks/:instanceId/:stepId/submit?token=<form-token>`

请求体：

```json
{
  "status": "成功",
  "detail": "人工操作已完成",
  "ticketUrl": "https://example.com/tickets/100"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `status` | string | 是 | 只允许 `进行中` 或 `成功`；`失败` 被引擎拒绝，返回 `400` |
| `detail` | string | 是 | 最长 1000 字符 |
| 其他字段 | unknown | 按节点配置 | 仅接收 `extraReplyFields` 中声明的字段；声明为 `required` 时终态回复必须提供，`进行中` 可省略。审批回跳轮次的 `revisionResponse` 是 WFE 内建字段，仅在 `status=成功` 时必填 |

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "manual-task",
  "status": "成功",
  "detail": "人工操作已完成",
  "message": "任务反馈已提交"
}
```

- `status="进行中"` 时节点保持 `running`，响应消息为“阶段进展已提交”，不会唤醒后续调度。
- `status="成功"` 时节点记为 `completed` 并继续流程。
- `status="失败"` 返回 `400`，不保存该次输出、不改变节点原等待状态、不唤醒调度器；错误提示包含改报进行中、向需求发起人求助及知会流程创建者的要求。历史输出中的失败值仍可查询，不修改既有结果。
- `detail` 中的相对文件链接会按该节点的进度目录解析。

错误规则同查询接口；字段无效、节点不在 `dispatched/running` 状态或重复提交返回 `400`。

## 8. 真人审批表单接口

以下接口只允许 owner 类型为 `person` 的 `review` 节点使用，token 绑定规则同任务表单。

### 8.1 获取审批表单数据

`GET /reviews/:instanceId/:stepId?token=<form-token>`

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "review",
  "workflowId": "wf-demo-001",
  "workflowName": "需求交付流程",
  "workflowDescription": "开发完成后由 QA 验收",
  "stepName": "验收",
  "stepDescription": "确认交付结果",
  "owner": "person-reviewer-id",
  "status": "dispatched",
  "submitted": false,
  "output": null
}
```

已完成节点仍可查询并回显结果。错误状态与任务表单查询接口一致。

### 8.2 提交审批结果

`POST /reviews/:instanceId/:stepId/submit?token=<form-token>`

请求体：

```json
{
  "asExpected": "是",
  "detail": "验收通过"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `asExpected` | string | 是 | 仅允许 `是` 或 `否` |
| `detail` | string | 是 | 最长 1000 字符 |

响应 `200`：

```json
{
  "instanceId": "inst-abc123",
  "stepId": "review",
  "asExpected": "是",
  "detail": "验收通过",
  "message": "审批意见已提交"
}
```

提交成功后节点记为 `completed` 并唤醒调度器。字段无效、节点不在 `dispatched/running` 状态或重复提交返回 `400`。

## 9. 工作流模板接口

### 9.1 保存或更新模板

`POST /templates`

请求头必须携带 `x-api-token`。模板归属信息始终取当前认证 Agent 并写入数据库 `created_by`；模板 JSON 不会自动注入或覆盖 `createdBy`，其中的同名字段也不作为权限依据。

请求体：

```json
{
  "templateId": "tpl-standard-delivery",
  "template": {
    "name": "标准交付模板",
    "description": "开发和验收流程",
    "createdBy": "agent-manager-id",
    "steps": []
  }
}
```

`template` 是 `WorkflowDefinitionJSON` 的全量可选版本，不在此接口执行完整工作流/DAG 校验。相同 `templateId` 仅允许原创建者更新，并保留原 `created_at` 和 `created_by`；其他 Agent 返回 `403`。

响应 `200`：

```json
{
  "templateId": "tpl-standard-delivery",
  "message": "模版「标准交付模板」已保存"
}
```

字段缺失或格式错误返回 `400`。

### 9.2 查询模板列表

`GET /templates`

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---:|---|---|
| `page` | integer | 否 | `1` | 页码 |
| `pageSize` | integer | 否 | `20` | 每页条数 |

响应 `200`：

```json
{
  "list": [
    {
      "template_id": "tpl-standard-delivery",
      "name": "标准交付模板",
      "description": "开发和验收流程",
      "template": "{\"name\":\"标准交付模板\",\"steps\":[]}",
      "created_by": "agent-manager-id",
      "created_at": 1789372800000,
      "updated_at": 1789372800000
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 20
}
```

注意：Agent 可查看自己创建的模板和 `created_by = "system"` 的公共模板；admin 可查看全部模板。列表中的 `template` 是 JSON 字符串，而不是已解析对象。

### 9.3 查询模板详情

`GET /templates/:templateId`

Agent 请求必须携带 `x-api-token`，可查看自己创建的模板和 `system` 公共模板；admin 可携带 `Authorization: Bearer <admin-token>` 查看任意模板。

响应 `200`：

```json
{
  "templateId": "tpl-standard-delivery",
  "name": "标准交付模板",
  "description": "开发和验收流程",
  "template": {
    "name": "标准交付模板",
    "steps": []
  },
  "createdBy": "agent-manager-id",
  "createdAt": 1789372800000,
  "updatedAt": 1789372800000
}
```

错误：缺少或无效 token 返回 `401`；非创建者返回 `403`；模板不存在返回 `404`；模板 JSON 损坏返回 `400`。

### 9.4 删除模板

`DELETE /templates/:templateId`

仅 Sabio 管理员可调用，请求头必须携带 `Authorization: Bearer <admin-token>`。删除成功返回：

```json
{
  "templateId": "tpl-standard-delivery",
  "message": "模版「标准交付模板」已删除"
}
```

模板不存在返回 `404`；缺少管理员令牌返回 `401`；令牌无效或不是管理员返回 `403`。

### 9.5 从模板生成并保存定义

`POST /templates/:templateId/save`

请求体：

```json
{
  "overrides": {
    "workflowId": "wf-from-template-001",
    "requirementFrom": "person-requester-id",
    "steps": [
      { "id": "develop", "owner": "agent-developer-id" }
    ]
  }
}
```

合并规则：

- 顶层字段以 `overrides` 为准，未提供时使用模板值。
- 模板必须由当前认证 Agent 或 `system` 创建，合并后的 `createdBy` 始终覆盖为当前认证 Agent。
- `steps` 以 `id` 合并；同 ID 节点浅合并，模板外的新节点追加到末尾。
- `workflowId` 可省略；模板和 `overrides` 都未提供时，WFE 根据合并后的流程名称自动生成。
- 合并结果执行与 `/save` 相同的完整校验，且不允许覆盖已有 `workflowId`。

响应与 `/save` 相同。非模板创建者返回 `403`，模板不存在返回 `404`，字段缺失、合并或校验失败返回 `400`。

### 9.6 从模板生成定义并启动

`POST /templates/:templateId/start`

请求体：

```json
{
  "overrides": {
    "workflowId": "wf-from-template-001",
    "requirementFrom": "person-requester-id",
    "steps": [
      { "id": "develop", "owner": "agent-developer-id" }
    ]
  },
  "leaseIds": ["lease-001"]
}
```

合并规则同上一接口。服务先尝试保存定义，再启动：若定义已存在，会沿用已有定义继续启动，而不会用本次合并内容覆盖它。

`workflowId` 可省略；缺省时会在保存定义前自动生成，并使用该 ID 启动工作流。

响应与 `/start` 相同。非模板创建者返回 `403`，模板不存在返回 `404`，字段、合并、校验或启动失败返回 `400`。

## 10. 定时提醒管理接口

> HTTP 当前只提供查询、取消和立即触发；创建提醒由 MCP 工具提供。

### 10.1 ScheduledReminder

```ts
type ScheduledReminder = {
  id: string
  creator_id: string
  report_to: string
  title: string
  content: string | null
  schedule_type: 'once' | 'recurring'
  trigger_at: number | null
  cron_expr: string | null
  status: 'active' | 'fired' | 'cancelled'
  context: string | null
  fired_count: number
  max_fires: number | null
  last_fired_at: number | null
  group_id: string | null
  created_at: number
  updated_at: number
}
```

`context` 在 HTTP 响应中是数据库保存的 JSON 字符串或 `null`，不会自动解析。

### 10.2 查询提醒列表

`GET /reminders`

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---:|---|---|
| `status` | string | 否 | - | `active`、`fired`、`cancelled`；其他值被忽略 |
| `creatorId` | string | 否 | - | 创建者精确匹配 |
| `keyword` | string | 否 | - | 对标题和内容模糊匹配 |
| `page` | integer | 否 | `1` | 页码 |
| `pageSize` | integer | 否 | `20` | 每页条数 |

响应 `200`：

```json
{
  "list": [
    {
      "id": "reminder-uuid",
      "creator_id": "agent-id",
      "report_to": "person-id",
      "title": "检查日报",
      "content": "检查今日任务完成情况",
      "schedule_type": "recurring",
      "trigger_at": null,
      "cron_expr": "0 18 * * 1-5",
      "status": "active",
      "context": "{\"project\":\"demo\"}",
      "fired_count": 0,
      "max_fires": null,
      "last_fired_at": null,
      "group_id": "group-id",
      "created_at": 1789372800000,
      "updated_at": 1789372800000
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 20
}
```

### 10.3 查询提醒详情

`GET /reminders/:id`

响应 `200`：单个 `ScheduledReminder` 对象。提醒不存在返回 `404`。

### 10.4 取消提醒

`POST /reminders/:id/cancel`

请求体：

```json
{
  "viewerKind": "person",
  "viewerId": "person-id"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `viewerKind` | string | 是 | `admin` 或 `person` |
| `viewerId` | string | 是 | 管理后台当前查看者 ID |

权限规则：

- `viewerKind="admin"`：通过 Sabio 管理端身份校验后可取消任意提醒。
- `viewerKind="person"`：通过身份校验后，仅当 `viewerId === report_to` 时可取消。
- 当前 HTTP 入口不允许创建者 Agent 仅凭 `creator_id` 取消；Agent 应使用 MCP 工具。

响应 `200`：

```json
{
  "id": "reminder-uuid",
  "status": "cancelled",
  "message": "提醒已取消"
}
```

身份字段不合法、身份验证失败或 person 不是汇报对象返回 `403`；提醒不存在时，person 流程返回 `404`，admin 流程由提醒服务返回 `400`；提醒非 `active` 返回 `400`。

### 10.5 立即触发一次提醒

`POST /reminders/:id/run-once`

请求体和权限规则与取消接口相同。

响应 `200`：

```json
{
  "id": "reminder-uuid",
  "status": "active",
  "message": "提醒已触发一次"
}
```

- 一次性提醒触发后状态通常变为 `fired`。
- 周期提醒增加 `fired_count`；达到 `max_fires` 后变为 `fired`，否则保持 `active`。

错误状态与取消接口一致。

## 11. MCP Streamable HTTP 入口

`/mcp` 是 MCP 协议端点，不是普通 REST 资源。服务使用 stateful Streamable HTTP transport，每个会话创建独立的 MCP Server。

请求头：

```http
Content-Type: application/json
x-api-token: <caller-api-token>
mcp-session-id: <session-id>  # 初始化后的后续请求携带
```

鉴权行为：

- 缺少 `x-api-token`：返回 `401` 和 `{"error":"Unauthorized: x-api-token required"}`。
- token 无效：返回 `401` 和 `{"error":"Unauthorized: invalid api token"}`。
- token 首次请求通过 Sabio `/api/auth/me` 校验，身份 按 token 缓存 5 分钟；缓存不绑定到 MCP session。
- 已验证调用者的用户 ID  会注入请求上下文。

MCP 请求方法、初始化、会话 ID 和响应格式遵循 MCP Streamable HTTP 协议，由 `@modelcontextprotocol/sdk` 处理。业务工具清单及参数请参见 `docs/integration-guide.md`；本节仅说明 HTTP 传输入口。

## 12. 已知实现注意事项

- REST 接口未配置 OpenAPI/JSON Schema，因此 Fastify 不会统一完成请求校验；各路由自行校验，严格程度不完全一致。
- `/instances`、`/templates`、`/reminders` 的 `page`、`pageSize` 仅使用 `parseInt`，当前未统一限制正数和最大页大小；调用方应传正整数。
- 普通 Agent 的工作流定义和实例查询仅允许创建者访问，模板查询额外开放 `system` 公共模板；admin token 保持全量查询权限。`teamchat-context` 是 Teamchat 服务内部编排接口，因当前内部调用不携带 Agent token，仍保持无认证。
- `/instances?status=` 和 `/reminders?status=` 中的非法状态值会被忽略，而不是返回 `400`。
- `/start` 用于启动已保存定义，因此仍要求调用方提供 `workflowId`；自动生成仅发生在创建定义的 `/save` 及模板保存/启动流程中。
- `DELETE /definitions/:workflowId` 使用带 JSON body 的 DELETE 请求；部分代理默认不转发 DELETE body，需要显式确认网关配置。
- 模板列表返回原始 JSON 字符串，模板详情返回解析后的对象，调用方需要分别处理。
- 除日志和表单接口外，多数错误会被路由包装为 `400`；不要依赖错误文本判断稳定的机器错误码。
