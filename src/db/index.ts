import Database from 'better-sqlite3'
import path from 'path'
import fs from 'fs'
import { Config } from '../config.js'

const dbPath = path.resolve(process.cwd(), Config.db.path)
const dbDir  = path.dirname(dbPath)

// 目录不存在时自动创建
fs.mkdirSync(dbDir, { recursive: true })
export const db = new Database(dbPath)

// 开启 WAL 模式，提升并发性能
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// 建表
db.exec(`
  CREATE TABLE IF NOT EXISTS workflow_templates (
    template_id  TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    template     TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workflow_definitions (
    workflow_id  TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    definition   TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    template_id  TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workflow_instances (
    instance_id  TEXT PRIMARY KEY,
    workflow_id  TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running',
    created_by   TEXT NOT NULL,
    runtime      TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  -- 每轮执行新增一行，历史完整保留。查询当前状态取 execute_seq 最大的那行。
  CREATE TABLE IF NOT EXISTS step_states (
    instance_id   TEXT    NOT NULL,
    step_id       TEXT    NOT NULL,
    execute_seq   INTEGER NOT NULL DEFAULT 0,
    status        TEXT    NOT NULL DEFAULT 'pending',
    output        TEXT,
    dispatched_at INTEGER,
    inject_input  TEXT,
    created_at    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (instance_id, step_id, execute_seq)
  );

  -- 每轮执行的边状态事实。用于服务重启后精确恢复 condition / normal / error 边状态。
  -- from_execute_seq 绑定上游节点轮次，避免 revert/loop 后旧轮次边状态污染当前路径。
  CREATE TABLE IF NOT EXISTS edge_states (
    instance_id      TEXT    NOT NULL,
    from_step_id     TEXT    NOT NULL,
    to_step_id       TEXT    NOT NULL,
    from_execute_seq INTEGER NOT NULL,
    kind             TEXT    NOT NULL,
    branch           TEXT,
    status           TEXT    NOT NULL,
    updated_at       INTEGER NOT NULL,
    PRIMARY KEY (instance_id, from_step_id, to_step_id, from_execute_seq)
  );

  -- 自动建群记录：(instance_id, step_id) → group_id，幂等复用，实例结束时批量销毁
  CREATE TABLE IF NOT EXISTS step_auto_groups (
    instance_id  TEXT NOT NULL,
    step_id      TEXT NOT NULL,
    group_id     TEXT NOT NULL,
    created_at   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (instance_id, step_id)
  );

  -- schedule_type = 'once' 时用 trigger_at（setTimeout），= 'recurring' 时用 cron_expr（node-cron）。
  -- 持久化到 DB，WFE 重启后从 active 记录恢复内存定时器。
  CREATE TABLE IF NOT EXISTS scheduled_reminders (
    id            TEXT PRIMARY KEY,
    creator_id    TEXT    NOT NULL,
    report_to     TEXT,
    title         TEXT    NOT NULL,
    content       TEXT,
    schedule_type TEXT    NOT NULL,
    trigger_at    INTEGER,
    cron_expr     TEXT,
    status        TEXT    NOT NULL DEFAULT 'active',
    context       TEXT,
    fired_count   INTEGER NOT NULL DEFAULT 0,
    max_fires     INTEGER,
    last_fired_at INTEGER,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );
`)

console.log(`[DB] SQLite initialized: ${dbPath}`)

// ── 增量迁移（兼容已有数据库）──────────────────────────────────
// SQLite 的 CREATE TABLE IF NOT EXISTS 不会更新已有表结构，
// 新增列需要通过 ALTER TABLE 补加，已存在时忽略错误即可。

// 新库在建表时已包含 runtime；旧库只加可空字段，恢复信息在暂停时按需写入，不回填历史。
// 先检查再迁移，让真实 SQL 错误向上抛出，避免把迁移失败误认为“列已存在”。
const instanceColumns = db.pragma('table_info(workflow_instances)') as Array<{ name: string }>
if (!instanceColumns.some(column => column.name === 'runtime')) {
  db.exec('ALTER TABLE workflow_instances ADD COLUMN runtime TEXT')
}

const migrations: string[] = [
  `ALTER TABLE scheduled_reminders ADD COLUMN report_to TEXT`,
  `ALTER TABLE scheduled_reminders ADD COLUMN group_id TEXT`,
  `UPDATE workflow_templates
    SET created_by = 'system'
    WHERE created_by IS NULL OR trim(created_by) = ''`,
]

for (const sql of migrations) {
  try { db.exec(sql) } catch { /* 列已存在，忽略 */ }
}

export default db
