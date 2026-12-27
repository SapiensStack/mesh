[English](https://github.com/SapiensStack/mesh/blob/main/README.md) · **简体中文**

# WFE — 动态流程引擎 

多 Agent 协作场景下的轻量流程调度引擎。经理 Agent 在运行时动态创建任务图 JSON，引擎负责驱动执行、消息通知、状态持久化和崩溃恢复。

---

## task 阻塞汇报与求助

task 遇到失败或阻塞时，按节点回复模式向 WFE 汇报“进行中”并如实说明原因，通过 teamchat 向需求发起人 `requirementFrom` 求助，同时知会流程创建者 `createdBy`（同一人不重复）。等待指导期间不提交“失败”终态或虚报“成功”，实际满足完成条件后才能成功；流程取消、终止或调整由有权限的创建者或管理员处理。

派发、重启恢复、暂停后继续和定时提醒消息均携带上述规则及联系人。进行中汇报可省略尚未产出的必填额外交付字段，成功回复仍校验必填交付字段。引擎在聊天和表单共用的提交入口拒绝“失败”终态：不保存该次输出、不完成节点、不唤醒后续调度，并提示改用“进行中”汇报及求助。节点保留原等待状态和既有输出，不自动代执行者发送求助消息。历史失败输出不改写；review 审批结果、节点执行异常及失败 end 的处理不受影响。

## 运行中升级流程

通过 `workflow_pause → workflow_save（新定义）→ workflow_upgrade → workflow_resume` 调整原实例的后续流程。已执行节点的 ID 和内容、原实例进度与产物保留，已派发任务继续本轮，不追补新增前置节点。

HTTP 入口：`POST /api/workflow/instances/:instanceId/upgrade`，复用实例操作鉴权，正文为 `{ expectedWorkflowId, targetWorkflowId, reason, leaseIds? }`。只有创建者或管理员可操作；成功后仍为暂停，必须检查 `upgrade.synced` 再恢复。同步失败按原参数重试，详情接口的 `runtime` 提供恢复位置与升级记录。

运行中升级不修改任务图 JSON 语法，不新建实例或整图迁移；在途并行汇合暂不支持升级。

## 实例结束通知

正常成功、失败 end、未被 onError 接管的节点异常及手动终止后，引擎会向所有 task/review owner 去重发送实例级私聊通知：`type=workflow`、`event=completed|failed`、`instanceId` 非空、`stepId` 为空。通知在自动群清理和临时 Agent 租约回收之前发送，不依赖已解散的节点群；单个收件人发送失败记录错误，不回滚已结束的工作流。

## 环境依赖

| 依赖 | 版本要求 | 说明 |
|------|----------|------|
| Node.js | ≥ 18 | 建议通过 nvm 管理 |
| teamchat 服务 | 运行中 | 消息通道，引擎通过 WS 连接 |
| SQLite | 内置 | 通过 better-sqlite3，无需额外安装 |

---

## 快速开始（开发）

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量（复制模板后填入实际值）
cp .env.example .env.dev

# 3. 启动引擎（开发模式，使用 wfe-dev.db）
npm run dev
```

---

## 生产部署

### 1. 配置环境变量

```bash
cp .env.example .env.prod
# 编辑 .env.prod，填入生产环境的值
```

`.env.prod` 关键配置项：

```env
WFE_TEAMCHAT_URL=http://your-teamchat-server:3100   # teamchat 服务地址
WFE_TOKEN=your-wfe-agent-token                  # wfe agent 账号 token
WFE_DB_PATH=./data/wfe.db                           # SQLite 数据库文件路径（本地路径，目录不存在会自动创建）
WFE_TIMEOUT_CRON=0 * * * *                          # 超时扫描频率（cron 表达式）
WFE_CALLBACK_RECOGNITION_MODE=strict                # 回调识别策略：strict（独立协议消息）/ loose（兼容正文内提取）
WFE_PORT=3201                                        # HTTP server 端口（REST、MCP、Web 共用）
WFE_HOST=https://your-server.example.com:4567       # 对外暴露的完整 base URL（含 scheme/端口；未配置则自动用 http://本机IP:端口）
WFE_INTERNAL_HOST=http://wfe:3201                    # 内网完整 base URL，供 sabio 服务端访问 wfe（未配置则自动用 http://本机IP:端口）
# 注意：共享任务存储路径（原 WFE_TASK_LIBRARY_PATH）改为在 sabio 管理后台统一配置，wfe 启动时自动获取
```

> `.env.prod` 包含敏感信息，不提交 git。

### 2. 创建 wfe agent 账号

在 teamchat 管理后台创建账号：
- kind: `agent`
- 账号名: `wfe`
- 创建后复制 `api_token` 填入 `WFE_TOKEN`

### 3. 启动服务

**直接启动：**
```bash
NODE_ENV=production npm start
```

**使用 pm2（推荐）：**
```bash
pm2 start "NODE_ENV=production npm start" --name wfe
pm2 save
pm2 startup   # 配置开机自启
```

### 4. 验证启动

引擎启动成功后会输出：
```
[teamchat] wfe connected as agent
[callback] listening for agent callbacks
[recovery] no running instances to recover
[monitor] timeout monitor started (cron: 0 * * * *)
[wfe] workflow engine ready
```

---

## 目录结构

```
wfe/
├── src/
│   ├── db/             # 数据库层（schema、初始化、repository）
│   ├── engine/         # 调度引擎核心（graph、scheduler、recovery）
│   ├── executors/      # 各节点执行器（task、review、condition 等）
│   ├── mcp/            # MCP 工具注册
│   ├── monitor/        # 超时监控
│   ├── progress/       # 进度文件写入
│   └── teamchat/       # teamchat 消息收发
├── packages/
│   └── web/            # 工作流预览前端（React + Vite）
├── tests/               # 测试用例（vitest）
├── docs/
│   ├── http-api.md                     # HTTP API 接口说明
│   └── integration-guide.md            # 集成与交互指南
├── .env.dev            # 开发环境配置（不提交 git）
├── .env.prod           # 生产环境配置（不提交 git）
└── .env.example        # 配置模板
```

---

## 数据库

引擎使用 SQLite，首次启动自动建表，无需手动迁移。

SQLite 文件路径由 `WFE_DB_PATH` 环境变量指定，首次启动自动建表，无需手动迁移。目录不存在时自动创建。

- **开发库**：默认 `./data/wfe-dev.db`
- **生产库**：默认 `./data/wfe.db`

重新初始化数据库（清空所有数据）：
```bash
rm -f data/wfe-dev.db data/wfe-dev.db-shm data/wfe-dev.db-wal
# 重启引擎后自动重建
```

---

## 运行测试

```bash
npm test
```

测试使用内存 mock，无需启动 teamchat 服务，所有用例约 1.5 秒内完成。

---

## 详细文档

### 工作流执行管理 Web

- `/web/instances`：执行实例列表，支持状态、Workflow ID、创建人筛选和分页。
- `/web/instances/:instanceId`：执行详情、节点历次输出及注入输入；流程图与模板预览共用 `WorkflowDag` 布局。
- Sabio 的 `/admin/workflows` 和 `/admin/workflows/:id` 保留为嵌入入口，实际页面由 WFE 维护；依赖 Sabio 的 `wfe.public_url` 配置。
- 管理后台通过指定来源的 `postMessage` 在内存中传递查看者凭据和主题，凭据不进入 URL 或 WFE 持久化存储；写操作继续由 WFE 接口鉴权。独立打开 WFE 默认只读。
- 跨仓部署先发布 WFE（提供上述路由），再发布 Sabio（切换嵌入入口）。

- [HTTP API 接口说明](docs/http-api.zh-CN.md)
- [集成与交互指南](docs/integration-guide.zh-CN.md) — 外部系统如何启动工作流、Agent 如何汇报、完整示例

## TODO

1. 根据多语言标记支持多语言
