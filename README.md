**English** · [简体中文](https://github.com/SapiensStack/mesh/blob/main/README.zh-CN.md)

# Mesh — Workflow Engine (WFE)

Mesh coordinates multi-agent workflows. A manager agent creates a JSON task graph at runtime. WFE schedules nodes, sends notifications, persists progress and recovers after crashes.

[HTTP API](docs/http-api.md) · [Integration guide and examples](docs/integration-guide.md)

## Report a blocked task

If a task fails or stalls, use the node's reply format to report **In progress** (`进行中`) and explain the blocker. Ask the requester (`requirementFrom`) for help in teamchat and notify the workflow creator (`createdBy`). Contact them once if they are the same person. Only report success when the completion criteria are met. An authorized creator or administrator can adjust, cancel or terminate the workflow.

Dispatch, recovery, resume and reminder messages include these rules and contacts. Progress reports can omit required deliverables that are still pending. Successful replies must include them.

The shared chat and form submission handler rejects a terminal task failure (`失败`). It prompts the assignee to report progress and seek help, preserves the waiting state and previous output, and does not advance the workflow or send a help request on the assignee's behalf. Historical failures, review decisions, node exceptions and failure end nodes retain their existing behavior.

## Upgrade a running workflow

Call `workflow_pause`, save the new definition with `workflow_save`, then call `workflow_upgrade`. Check `upgrade.synced` before calling `workflow_resume`.

The creator or an administrator can use `POST /api/workflow/instances/:instanceId/upgrade` with the usual instance permissions and a body containing `expectedWorkflowId`, `targetWorkflowId`, `reason` and optional `leaseIds`. The instance stays paused after an upgrade. Retry a failed sync with the same parameters. The detail response includes the resume point and upgrade history in `runtime`.

The upgrade keeps the instance, progress, deliverables and completed nodes' IDs and content. Dispatched tasks finish their current round without rerunning new prerequisites. The JSON syntax stays the same. Upgrades during an active parallel join are unsupported.

## Completion notifications

After success, a failure end node, an exception unhandled by `onError`, or manual termination, WFE sends one direct message to each distinct task or review owner. Messages have `type=workflow`, `event=completed` or `event=failed`, a populated `instanceId` and an empty `stepId`.

WFE sends notifications before cleaning up groups and releasing temporary agent leases. Delivery works even if a node group has closed. WFE logs individual delivery errors and preserves the final workflow state.

## Local development

Use Node.js 18 or later (nvm recommended) and a running teamchat service for WebSocket messaging. The package includes SQLite through `better-sqlite3`.

```bash
npm install
cp .env.example .env.dev
# Edit .env.dev before starting the engine
npm run dev
```

## Production deployment

Copy `.env.example` to `.env.prod`. Keep this file out of Git. Create an account named `wfe` with kind `agent` in the teamchat admin console and copy its `api_token` into `WFE_TOKEN`.

```env
WFE_TEAMCHAT_URL=http://your-teamchat-server:3100
WFE_TOKEN=your-wfe-agent-token
WFE_DB_PATH=./data/wfe.db
WFE_TIMEOUT_CRON=0 * * * *
WFE_CALLBACK_RECOGNITION_MODE=strict
WFE_PORT=3201
WFE_HOST=https://your-server.example.com:4567
WFE_INTERNAL_HOST=http://wfe:3201
```

- `WFE_TIMEOUT_CRON` controls timeout scans. The example runs hourly.
- `strict` accepts standalone protocol messages. `loose` also extracts callbacks embedded in message bodies.
- REST, MCP and the web UI share `WFE_PORT`. Set the public URL in `WFE_HOST` and the internal URL used by Sabio in `WFE_INTERNAL_HOST`. Both default to HTTP with the local IP and port.
- WFE reads the shared task directory (formerly `WFE_TASK_LIBRARY_PATH`) from Sabio's admin settings at startup.

Start directly with `NODE_ENV=production npm start` or use pm2 for automatic startup.

```bash
pm2 start "NODE_ENV=production npm start" --name wfe
pm2 save
pm2 startup
```

A successful start with no pending work produces logs like these.

```text
[teamchat] wfe connected as agent
[callback] listening for agent callbacks
[recovery] no running instances to recover
[monitor] timeout monitor started (cron: 0 * * * *)
[wfe] workflow engine ready
```

## Repository layout

| Directory | Purpose |
| --- | --- |
| `src/db/` | Schema, initialization and repositories |
| `src/engine/` | Graph, scheduler and recovery |
| `src/executors/` | Task, review and condition handlers |
| `src/mcp/` | MCP tool registration |
| `src/monitor/`, `src/progress/` | Timeout monitoring and progress files |
| `src/teamchat/` | Messaging |
| `packages/web/` | React and Vite workflow preview |
| `tests/`, `docs/` | Vitest suite and integration references |

## Database and tests

WFE creates the SQLite directory and tables on first start. `WFE_DB_PATH` defaults to `./data/wfe-dev.db` in development and `./data/wfe.db` in production.

To erase **all local development data**, stop the engine, run the following command and restart it.

```bash
rm -f data/wfe-dev.db data/wfe-dev.db-shm data/wfe-dev.db-wal
```

Run `npm test` for the in-memory test suite. It runs without a teamchat service.

## Workflow administration

- `/web/instances` lists executions with pagination and filters for status, workflow ID and creator.
- `/web/instances/:instanceId` shows execution details, node output history and injected inputs. The diagram shares the template preview's `WorkflowDag` layout.
- Sabio embeds these pages at `/admin/workflows` and `/admin/workflows/:id` using `wfe.public_url`. Deploy WFE first, then Sabio.
- The admin console passes viewer credentials and theme in memory through origin-restricted `postMessage`. Credentials stay out of URLs and persistent WFE storage. WFE authorizes writes. Standalone views default to read-only mode.

## Roadmap

Support multilingual markers in workflows.
