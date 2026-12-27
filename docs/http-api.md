**English** · [简体中文](https://github.com/SapiensStack/mesh/blob/main/docs/http-api.zh-CN.md)

# Workflow HTTP API

WFE exposes the HTTP endpoints described below. The implementation lives in these files.

- REST API: `src/http/routes/workflow.ts`
- MCP Streamable HTTP: `src/http/server.ts`
- Operations processing and return structure: `src/http/handlers/workflow.ts`

> This reference describes the implementation as of 2026-09-14.
> `/web/*` is a front-end static resource and SPA fallback, which is not part of API and therefore is not included in the interface list.

## 1. Conventions

### 1.1 Service URLs

- REST Base URL: `{WFE_BASE_URL}/api/workflow`
- MCP Endpoint: `{WFE_BASE_URL}/mcp`
- Default listening address: `0.0.0.0:{WFE_PORT}`
- `{WFE_BASE_URL}` uses `WFE_HOST` when configured. Otherwise WFE derives it from the local address at startup and `WFE_PORT`.

Example:

```text
http://localhost:3201/api/workflow
```

### 1.2 Data Format

- The requested body uses `application/json`.
- The successful response is JSON; the REST interface currently normally returns HTTP `200`, without using `201` or `204`.
- Universal Error Response:

```json
{
  "error": "错误说明"
}
```

- Database entities use `snake_case`. DTOs generally use `camelCase`. Check the response examples for each endpoint.
- All numeric timestamps are Unix milliseconds; the health check for `time` is ISO 8601 string.

### 1.3 Authentication and authorization

| Endpoint | Requirements |
| --- | --- |
| `GET /logs` | `Authorization: Bearer <admin-token>` or `x-api-token: <agent-token>` belonging to an `agent` |
| `GET/POST /tasks/...` | An HMAC-signed query `token` bound to the form type, instance, node and owner. Valid for 14 days by default. The owner must be a `person`. |
| `GET/POST /reviews/...` | Same as task forms |
| `POST /reminders/:id/cancel`, `POST /reminders/:id/run-once` | Supply `viewerKind` and `viewerId` in the body. Sabio verifies the admin console identity. A `person` must also be the reminder's `report_to`. |
| `POST /save`, `POST /start` and template-based workflow creation | Use `x-api-token: <agent-token>`. The authenticated identity determines the creator. Only the creator can launch a workflow. |
| Progress, definition, instance and template queries, pause and resume | Agents using `x-api-token` can access only their own resources. Sabio filters person accounts by company membership and prevents operations on others' instances. Administrators have full access. Shared `system` templates are included. |
| Read-only WFE web requests | `x-wfe-web-access: 1` applies only to GET queries for progress, definitions, instances and templates. It never authorizes writes. |
| Other REST endpoints | No uniform authentication or authorization policy |
| `/mcp` | WFE validates the required `x-api-token` header through Sabio's `GET /api/auth/me`. |

> **Deployment warning** Authentication varies across `terminate`, `revert`, definition deletion, reminder queries and internal `teamchat-context` endpoints. Restrict gateway access or enforce consistent authorization before exposing WFE to untrusted networks.

> The `x-wfe-web-access` marker does not prove identity. Enforce network access controls at the production gateway.

### 1.4 Interface Overview

| Method | Path | Purpose | authorization |
|---|---|---|---|
| GET | `/ping` | Health check | None |
| GET | `/logs` | Read paginated runtime logs | Administrator or Agent token |
| POST | `/save` | Save workflow definition | Agent token |
| POST | `/start` | Start Saved Workflow | Creator |
| GET | `/progress` | Query progress | Creator agent token or admin token |
| POST | `/report` | Submit Workflow Report | None |
| POST | `/terminate` | Abort | None |
| POST | `/revert` | Back to history | None |
| POST | `/instances/:instanceId/pause` | Pause | Creator agent token or admin token |
| POST | `/instances/:instanceId/resume` | Restore | Creator agent token or admin token |
| GET | `/instances` | Paginated list | Creator agent token or admin token |
| GET | `/instances/:instanceId` | Find instance details | Creator agent token or admin token |
| GET | `/instances/:instanceId/steps/:stepId/history` | Query node execution history | Creator agent token or admin token |
| GET | `/instances/:instanceId/steps/:stepId/teamchat-context` | Query for node group Chat membership context | None |
| GET | `/tasks/:instanceId/:stepId` | Fetch Real Task Form Data | Form token |
| POST | `/tasks/:instanceId/:stepId/submit` | Submission of feedback on actual assignments | Form token |
| GET | `/reviews/:instanceId/:stepId` | Getting Real People Approving Form Data | Form token |
| POST | `/reviews/:instanceId/:stepId/submit` | Presenting the results of the actual approvals | Form token |
| GET | `/definitions/:workflowId` | Get workflow definition | Creator agent token or admin token |
| DELETE | `/definitions/:workflowId` | Remove workflow definition | Requester Declaration Creator ID |
| POST | `/templates` | Add or Update template | Creator |
| GET | `/templates` | Paginated list | Agent Token or admin token |
| GET | `/templates/:templateId` | Query template details | Agent Token or admin token |
| POST | `/templates/:templateId/save` | Generate and save definitions from template | Creator |
| POST | `/templates/:templateId/start` | Generate definition from template and start | Creator |
| GET | `/reminders` | Paginated list Timed Reminder | None |
| GET | `/reminders/:id` | Query Time Reminder Details | None |
| POST | `/reminders/:id/cancel` | Cancel a reminder | Admin console identity |
| POST | `/reminders/:id/run-once` | Trigger an immediate reminder | Admin console identity |
| MCP | `/mcp` | MCP Streamable HTTP protocol entry | Agent token |

## 2. Public data models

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

Creates an interface to receive `WorkflowDefinitionInput`, of which `workflowId` is optional. The `WorkflowDefinitionJSON` standard after saving, `workflowId` always exists.

When the caller does not provide `workflowId`, WFE is generated in the following format:

```text
wf_{name-slug}_{YYMMDD}_{nanoid(8)}
```

- `name-slug`: Process name is downplayed and the content of consecutive not `a-z`, numbers, underlineds, hyphenation is replaced with `-`, end `-` removed and a maximum of 24 characters retained.
- When a name cannot be used to form a valid English slug (e.g. a plain Chinese name) `workflow`.
- Date from UTC date in two years, months and dates.
- End with 8-bit Nano ID random string.
- For example: `Requirement Review V2` can generate `wf_requirement-review-v2_260914_V1StGXR8`.

`groupId` Meaning:

- Unclaimed: task/review node automatically creates a nonde class group as needed.
- String: Reuse the specified fixed group.
- `true`: Automatically create a large group of instance class, all task/review node reuses.

Workflow definition does not accept undeclared fields. Saving failed when unknown fields appear in top layers, node, `reportConfig`, `reminder` and `extraReplyFields`.

### 2.2 WorkflowStep

All node shared fields:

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

Node extra fields:

| `type` | Extra Fields |
|---|---|
| `start` | None |
| `task` | `owner: string`; `reminder: { intervalMinutes?: number }`; optional `replyMode: "manual" | "auto"`, `extraReplyFields` |
| `review` | `owner: string`; `reminder: { intervalMinutes?: number }`; optional `replyMode: "manual" | "auto"` |
| `validate` | `script: string` |
| `condition` | `when: string`; `gotoOnYes: string[]`; `gotoOnNo: string[]`; optional `injectInput: Record<string, string>` |
| `join` | Optional `reminder: { intervalMinutes?: number }` |
| `end` | `status: "success" | "failed"` and optional `reason: string` |

`task.extraReplyFields`:

```ts
type ExtraReplyField = {
  name: string
  description: string
  required?: boolean
}
```

`replyMode` Default is `manual`, Agent confirms WFE to the user after node has been completed; when set at `auto`, Agent answers directly to WFE once it has developed its final result. This configuration only affects the response confirmation behaviour of Agent, without changing the node status and callback verification rules.

Main chart validation rules:

- Creates an optional `workflowId` in the input, which is automatically generated when defaulting; it must be included in the standard definition after saving.
- `name`, `description`, `createdBy`, `requirementFrom` and non-empty `steps` shall be filled out.
- There's and there's only one `start`, and it can't have sides.
- At least one `end`; among them and only one end of `status="success"` node.
- All `dependsOn`, `onError`, condition branch targets must refer to the existing node.
- Step `id` cannot be repeated; the same `from/to` may not simultaneously declare multiple edge types.
- `task`, `review` must provide `owner` and `reminder` in a visible form; the alarm interval must be positive, with 30 minutes defaulted when no interval is provided.
- `condition.when` must be a valid JavaScript expression; `gotoOnYes`, `gotoOnNo` are non-empty string arrays and the target cannot be repeated or intersected.
- `join` At least 2 adjoining.

Full examples of definitions:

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

### 2.3 Persisted entities

object:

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

Node Status Object:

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

Side Status Object:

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

## 3. Basic and operational interfaces

### 3.1 Health check

`GET /ping`

No arguments and argumentation required.

Response `200`:

```json
{
  "ok": true,
  "service": "wfe",
  "time": "2026-09-14T08:00:00.000Z"
}
```

### 3.2 Query Run Log

`GET /logs`

Please choose the first two:

```http
Authorization: Bearer <admin-token>
```

```http
x-api-token: <agent-token>
```

Query parameters:

| parameter | Type | Required | Default | Description |
|---|---|---:|---|---|
| `type` | string | No | `out` | `error` only read/ filter error logs, and the rest is processed by `out` |
| `page` | integer | No | `1` | Force minimum value to 1 |
| `pageSize` | integer | No | `100` | Limit to 1,500. |

Response `200`:

```json
{
  "lines": ["2026-09-14T08:00:00.000Z service started"],
  "total": 1,
  "page": 1,
  "pageSize": 100,
  "pages": 1
}
```

Error: missing token returns `401`; invalid or agent token returns `403` when the identity of the token is not `agent`.

## 4. Workflow definition interface

### 4.1 Save workflow definition

`POST /save`

Request body:

```json
{
  "definition": { "...": "WorkflowDefinitionJSON" }
}
```

Response `200`:

```json
{
  "workflowId": "wf-demo-001",
  "previewUrl": "https://wfe.example.com/web/workflows/wf-demo-001",
  "message": "工作流「需求交付流程」已保存，workflowId: wf-demo-001"
}
```

Description of behaviour:

- Optional `definition.workflowId`; default is automatically generated by WFE and returned by responding `workflowId`.
- Execute Fields and DAG Full Validation Before Save.
- Only add, not overwrite, the same name `workflowId`; repeat save back `400`.
- `previewUrl` Based on `WFE_HOST` generation.

Error: The requested field or definition is not valid, the definition already exists for return `400`.

### 4.2 Query workflow definition

`GET /definitions/:workflowId`

Agent requests must carry `x-api-token` and must be the founder of this definition; admin can carry `Authorization: Bearer <admin-token>` to view any definition. Reply to the full definition of retention.

Response `200`:

```json
{
  "workflowId": "wf-demo-001",
  "definition": { "...": "WorkflowDefinitionJSON" }
}
```

Error: missing or invalid token returns `401`; non-creater returns `403`; definition does not exist for return `404`; the definition in database JSON cannot parse returns `400`.

### 4.3 Remove workflow definition

`DELETE /definitions/:workflowId`

Request body:

```json
{
  "callerAgentId": "agent-manager-id"
}
```

Response `200`:

```json
{
  "workflowId": "wf-demo-001",
  "message": "工作流 wf-demo-001 已删除"
}
```

Limits:

- `callerAgentId` It must be fully consistent with the definition of `created_by`; only requested fields are currently compared, and no caller identification badge is verified.
- Deleting is prohibited when `running` access exists.

Error: Fields are missing or exist to run entry returns `400`, creator does not match returns `403`, definition of no return `404`.

## 5. Workflow Execute Interface

### 5.1 Start Workflow

`POST /start`

Request body:

```json
{
  "workflowId": "wf-demo-001",
  "leaseIds": ["lease-001", "lease-002"]
}
```

| field | Type | Required | Description |
|---|---|---:|---|
| `workflowId` | string | Yes | Saved Workflow Definition ID |
| `leaseIds` | string[] | No | Interim please ID; The service will be empty, heavy and bound before the Node dispatch. |

Response `200`:

```json
{
  "instanceId": "inst-abc123",
  "message": "工作流「需求交付流程」已启动"
}
```

Error: `workflowId` Missing or defined damage returns `400`, definition does not exist for `404`.The scheduling or lease binding anomaly is also grouped by the current route to `400`.

### 5.3 Query Workflow Progress

`GET /progress`

Agent requests must carry `x-api-token` and must be the founder of the target instance; admin can carry `Authorization: Bearer <admin-token>` to see any instance.

Query parameters `instanceId` and `workflowId` are provided at least one; if available, use `instanceId` first. Ask for the latest `running` or `paused` entry when using `workflowId`.

```text
GET /api/workflow/progress?instanceId=inst-abc123
GET /api/workflow/progress?workflowId=wf-demo-001
```

Response `200`:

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

Note: Response does not contain `start`, `condition`, `end` node; business node returns with `pending` and `executeSeq: null` without a status record.

Error: Both query conditions are missing to return `400`; instance does not exist or specify workflow does not run instance returns `404`.

### 5.4 Submit Workflow Report

`POST /report`

Request body:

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

| field | Type | Required | Description |
|---|---|---:|---|
| `instanceId` | string | Yes | instance ID |
| `submittedBy` | string | Yes | Reporter ID |
| `summary` | string | Yes | Reporting |
| `stepFeedbacks` | `{stepId, content}[]` | No | Write guidance for node |

Response `200`:

```json
{
  "reportNo": 1,
  "message": "已记录第 1 次汇报"
}
```

Error: Required field is missing back `400`; Instance or definition does not exist `404`.

### 5.5 End Workflow

`POST /terminate`

Request body:

```json
{
  "instanceId": "inst-abc123",
  "reason": "需求取消"
}
```

Response `200`:

```json
{
  "instanceId": "inst-abc123",
  "message": "工作流实例 inst-abc123 已终止，原因：需求取消"
}
```

`running` or `paused` may terminate. Termination will render inversion final, stop reporting and node alarms, notify execution or suspension, clean autogroups and try to release temporary Agent base.

### 5.6 Pause and Restore Workflowness

```http
POST /instances/:instanceId/pause
POST /instances/:instanceId/resume
```

Both interfaces require creator either Agent token or admin token. Pause will stop the new node schedule, set the current `dispatched/running` node to `paused` and notify node owner; restore only the paused node that can be re-assigned from the current chart path.

Pause Response:

```json
{
  "instanceId": "inst-abc123",
  "status": "paused",
  "pausedStepIds": ["develop"]
}
```

Resume response status `running`, and field node `resumedStepIds`.Pause and restore interface completion switch and dispatch trigger to return; Notify failed log, restore failed following existing node and failure.

Error: Fields are missing or return `400` inert; entry does not return `404`.

### 5.6 Revert an instance

`POST /revert`

Request body:

```json
{
  "instanceId": "inst-abc123",
  "targetStepId": "develop",
  "reason": "验收未通过，需要修复",
  "revertedBy": "reviewer-id"
}
```

Response `200`:

```json
{
  "instanceId": "inst-abc123",
  "targetStepId": "develop",
  "reason": "验收未通过，需要修复",
  "revertedBy": "reviewer-id",
  "message": "工作流实例 inst-abc123 已 revert 到节点 develop，原因：验收未通过，需要修复，操作人：reviewer-id"
}
```

Target node must be the node that has arrived and is allowed to retreat, with the execution rotation being managed by a dispatcher.

Error: Node is not allowed to return back `400` if the field is missing, status or target; instant or node does not exist usually returns `404`.

## 6. Instance Query Interface

### 6.1 Query list

`GET /instances`

| Query parameters | Type | Required | Default | Description |
|---|---|---:|---|---|
| `status` | string | No | - | commas separated;valid value `running,paused,completed,failed`, invalid entries ignored |
| `workflowId` | string | No | - | Fuzzy Match |
| `page` | integer | No | `1` | Page Number |
| `pageSize` | integer | No | `20` | Number of articles per page |

Agent Only search for self-created instance and not specify other creators by query parameters; admin Return to all creators.

Response `200`:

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

Missing or invalid Agent token returns `401`, invalid admin token returns `403`.

### 6.2 Find instance details

`GET /instances/:instanceId`

Agent requests must carry `x-api-token` and must be the founder of this instance; admin can carry `Authorization: Bearer <admin-token>` to see any instance.

Response `200`:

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

`stepStates` Only return to the latest node rounds; `output`, `inject_input` Resolved from database JSON string to object.

Error: return `404` does not exist or definition; data resolution abnormally returns `400`.

### 6.3 Query node execution history

`GET /instances/:instanceId/steps/:stepId/history`

Agent requests must carry `x-api-token` and must be the founder of this instance; admin can carry `Authorization: Bearer <admin-token>` to see any instance.

Response `200`:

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

Instance does not exist to return `404`.Node does not exist or does not execute records, currently returns `200` and empty `history`.

### 6.4 Query Node Teamchat context

`GET /instances/:instanceId/steps/:stepId/teamchat-context`

Only for `task`, `review` node.

Response `200`:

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

`memberIds` has been heavy, and the rules of composition are node owner, workflow creators, WFP itself and demand source.

Error: Defines damage returns `400`; does not exist or node does not apply to return `404`.

## 7. Human task forms

The following interface allows only `task` node of the own type `person`.`token` Default valid 14 days, bound `task` Type, `instanceId`, `stepId` And owner.

### 7.1 Fetch Task Form Data

`GET /tasks/:instanceId/:stepId?token=<form-token>`

Response `200`:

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

Completed node is still available, at which point `submitted=true` and `output` returns the submitted result.

Error: Token is missing, invalid, expired, mismatched or owning non-real person returns `403`; entry, definition or node does not exist to return `404`; node type error or has not started returning `400`.

### 7.2 Submit task feedback

`POST /tasks/:instanceId/:stepId/submit?token=<form-token>`

Request body:

```json
{
  "status": "成功",
  "detail": "人工操作已完成",
  "ticketUrl": "https://example.com/tickets/100"
}
```

| field | Type | Required | Description |
|---|---|---:|---|
| `status` | string | Yes | Only `进行中` or `成功` allowed; `失败` rejected by engine, returning `400` |
| `detail` | string | Yes | Maximum 1000 Characters |
| Other Fields | unknown | Press Node Configuration | Only fields declared in `extraReplyFields` are received; a final response must be provided when the declaration is `required`, and `进行中` may be omitted. The `revisionResponse` to approve the jumpback is a WFE built-in field that will only be filled at `status=成功` |

Response `200`:

```json
{
  "instanceId": "inst-abc123",
  "stepId": "manual-task",
  "status": "成功",
  "detail": "人工操作已完成",
  "message": "任务反馈已提交"
}
```

- Node maintains `running` at `status="进行中"` hours, responding to the message "Step progress has been submitted" and does not awaken subsequent movements.
- `status="成功"` hours Node is recorded as `completed` and continues the process.
- `status="失败"` Returns `400`, does not save the output, does not change Node's original waiting status and does not awaken the scheduler; error tips include requests for re-reporting in progress, seeking help from demand sponsors and informing process creators. Failed values in historical output are still searchable without modifying the existing result.
- The relative file link in `detail` is analysed by the node's progress directory.

Error rule interface with query; field invalid, node not in `dispatched/running` state or duplicate file returns `400`.

## 8. Human review forms

The following interface allows only the owner type to be `person` It's... `review` Node use, token binding rules and task forms.

### 8.1 Access to approval form data

`GET /reviews/:instanceId/:stepId?token=<form-token>`

Response `200`:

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

Completed node still available and replay results. The error status corresponds to the task sheet query interface.

### 8.2 Submission of approval results

`POST /reviews/:instanceId/:stepId/submit?token=<form-token>`

Request body:

```json
{
  "asExpected": "是",
  "detail": "验收通过"
}
```

| field | Type | Required | Description |
|---|---|---:|---|
| `asExpected` | string | Yes | Only `是` or `否` allowed |
| `detail` | string | Yes | Maximum 1000 Characters |

Response `200`:

```json
{
  "instanceId": "inst-abc123",
  "stepId": "review",
  "asExpected": "是",
  "detail": "验收通过",
  "message": "审批意见已提交"
}
```

Node is recorded as `completed` and awakening scheduler after submitting successfully. Fields are invalid, node is not in `dispatched/running` state or submitted again to return `400`.

## 9. Workflow templates

### 9.1 Save or update template

`POST /templates`

The header of the request must carry `x-api-token`.template attribution information always takes the current authentication Agent and writes it in database `created_by`; tempplane JSON does not automatically inject or overwrite `createdBy`, neither does the same name section of which is used as a basis for permission.

Request body:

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

`template` is a full optional version of `WorkflowDefinitionJSON` and does not perform the complete workflow/DAG verification on this interface. The same `templateId` allows only the original creator to update and keep the old `created_at` and `created_by`; other Agent returns `403`.

Response `200`:

```json
{
  "templateId": "tpl-standard-delivery",
  "message": "模版「标准交付模板」已保存"
}
```

Fields are missing or format error returns `400`.

### 9.2 Query the template list

`GET /templates`

| Query parameters | Type | Required | Default | Description |
|---|---|---:|---|---|
| `page` | integer | No | `1` | Page Number |
| `pageSize` | integer | No | `20` | Number of articles per page |

Response `200`:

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

Note: Agent can view public template and `created_by = "system"` of its own creation; admin can see all template.in the list `template` is a JSON string, not an object parsed.

### 9.3 Query template details

`GET /templates/:templateId`

Agent requests must carry `x-api-token` to see the template and `system` public template; admin can carry `Authorization: Bearer <admin-token>` to view any template.

Response `200`:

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

Error: missing or invalid token returns `401`; non-creaters returns `403`; template does not exist for `404`; template JSON damage returns `400`.

### 9.4 Delete template

`DELETE /templates/:templateId`

Only Sabio administrator can call, and the request header must carry `Authorization: Bearer <admin-token>`.Delete Successful Return:

```json
{
  "templateId": "tpl-standard-delivery",
  "message": "模版「标准交付模板」已删除"
}
```

template does not return `404`; the administrator token is missing returns `401`; the token is invalid or does not return `403`.

### 9.5 Generate and save definitions from template

`POST /templates/:templateId/save`

Request body:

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

Merger Rules:

- The top level field is `overrides`, and the template value is used when not provided.
- template must be created with the current authentication Agent or `system`, and the merged `createdBy` always overwrites the current authentication Agent.
- `steps` Merged with `id`; added to the end with new node outside of ID node.
- `workflowId` may be omitted; WFE is automatically generated by a consolidated process name when neither template nor `overrides` are available.
- The merger results perform the same complete verification as `/save` and are not allowed to overwrite `workflowId`.

The response is the same as `/save`.The non-template creator returns `403`, the template does not exist to return `404`, and fields are missing, merge or validate failed to return `400`.

### 9.6 Generate definition from template and start

`POST /templates/:templateId/start`

Request body:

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

Consolidation of rules as in the previous interface. Service tries to save the definition before starting: if a definition already exists, continue with the existing definition and do not overwhelm it with this consolidation.

`workflowId` may be omitted; defaults are automatically generated before the saving definition and use this ID to start workflow.

The response is the same as `/start`.The non-template creator returns `403`, the template does not exist for `404`, and fields, merge, verify or startup failed to return `400`.

## 10. Scheduled reminders

> HTTP Only query, cancellation and immediate trigger are currently available; Create reminder from MCP tool.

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

`context` A JSON string or `null` that is saved in a database in the HTTP response does not automatically resolve.

### 10.2 Query Alarm List

`GET /reminders`

| Query parameters | Type | Required | Default | Description |
|---|---|---:|---|---|
| `status` | string | No | - | `active`, `fired`, `cancelled`; other values ignored |
| `creatorId` | string | No | - | Creator-Accurate Match |
| `keyword` | string | No | - | Fuzzy matching of title and content |
| `page` | integer | No | `1` | Page Number |
| `pageSize` | integer | No | `20` | Number of articles per page |

Response `200`:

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

### 10.3 Query alarm details

`GET /reminders/:id`

Response `200`: Single `ScheduledReminder` object. The alarm does not return `404`.

### 10.4 Cancel Reminder

`POST /reminders/:id/cancel`

Request body:

```json
{
  "viewerKind": "person",
  "viewerId": "person-id"
}
```

| field | Type | Required | Description |
|---|---|---:|---|
| `viewerKind` | string | Yes | `admin` or `person` |
| `viewerId` | string | Yes | Admin Console Current Viewer ID |

Rules of competence:

- `viewerKind="admin"` : A random reminder may be cancelled after the Sabio management end identification check.
- `viewerKind="person"`: After an identity check, it can be cancelled only when `viewerId === report_to` is passed.
- The current HTTP entrance does not allow the creator Agent to cancel only by `creator_id`; Agent should use the MCP tool.

Response `200`:

```json
{
  "id": "reminder-uuid",
  "status": "cancelled",
  "message": "提醒已取消"
}
```

Invalid identity field, failed authentication or person not reporting object returns `403`; When the alarm does not exist, person process returns `404`, Admin process returned from the alarm service `400`; Synchronising folder `active` return `400`.

### 10.5 Trigger an immediate reminder

`POST /reminders/:id/run-once`

The requester and permission rules are the same as canceling the interface.

Response `200`:

```json
{
  "id": "reminder-uuid",
  "status": "active",
  "message": "提醒已触发一次"
}
```

- After a single reminder trigger, the state usually becomes `fired`.
- Periodical alarms increased by `fired_count`; after reaching `max_fires` become `fired`, otherwise they remain at `active`.

The error status is consistent with the cancellation interface.

## 11. MCP Streamable HTTP portal

`/mcp` is the MCP protocol endpoint, not an ordinary RET resource. Service with stateful Streamable HTTP transport, each session creates a separate MCP Server.

Request Header:

```http
Content-Type: application/json
x-api-token: <caller-api-token>
mcp-session-id: <session-id>  # Follow-up request after initialization carried
```

Authorization Behaviour:

- `x-api-token` missing: returns `401` and `{"error":"Unauthorized: x-api-token required"}`.
- Token invalid: returns `401` and `{"error":"Unauthorized: invalid api token"}`.
- Token first requests to be verified through Sabio `/api/auth/me`, with identity pressed for token cache of 5 minutes; the cache is not tied to MCP session.
- User ID of the proven caller injects the request context.

MCP request methodology, initialization, session ID and response formats follow the MCP Streamable HTTP protocol and are handled by `@modelcontextprotocol/sdk`.See `docs/integration-guide.md` for a list of operational tools and parameters; this section only describes the HTTP transfer portal.

## 12. Implementation notes

- The RST interface is not configured OpenAPI/JSON Schema, so Fastify will not complete the request uniformly; all routes are self-checked and the degree of rigour does not coincide.
- `/instances`, `/templates`, `/reminders` It's... `page`, `pageSize` Use only `parseInt`, No current flat limit positive and maximum page size; Caller should call the integer correct.
- The normal Agent workflow definition and instance query allows access to creators only, template queries open extra `system` public template; admin token maintains full search permission.`teamchat-context` is the internal layout interface for Teamchat services, which remains uncertified because of current calls from within.
- The values of the illegal state in `/instances?status=` and `/reminders?status=` are ignored, rather than returning `400`.
- `/start` is used to start a saved definition, and therefore the caller is still required to provide `workflowId`; automatic generation occurs only in the creation of the defined `/save` and template saving/starting process.
- `DELETE /definitions/:workflowId` Use a DELETE request with JSON body; some proxy defaults not forwarding Delette body, requiring explicit confirmation of gateway configuration.
- The template list returns the original JSON string, and the details of the template return the desolate object, which calls need to be handled separately.
- Most errors except for log and form interfaces are packed by route to `400`; do not rely on wrong text to determine the stable machine error code.
