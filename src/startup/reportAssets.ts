/**
 * reportAssets.ts — WFE 启动时向 teamchat 上报 MCP 工具和 Skills
 *
 * 上报流程：
 *   1. POST /api/wfe/report-mcp    — 注册 WFE MCP Server 到工具市场
 *   2. 遍历 skills/ 目录，每个子目录打成 .tar.gz，逐一 POST /api/wfe/report-skills
 *
 * 上报失败只打印警告，不影响主流程。
 */

import path from 'path'
import fs from 'fs'
import { createGzip } from 'zlib'
import { fileURLToPath } from 'url'
import { Config, setSabioPreviewBaseUrl, setTaskLibraryPath } from '../config.js'
import { getMcpToolsMeta } from '../mcp/toolsMeta.js'
import { postTeamchatApi } from '../teamchat/api.js'
import pkg from '../../package.json' assert { type: 'json' }

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function withVPrefix(version: string): string {
  return version.startsWith('v') ? version : `v${version}`
}

/**
 * 将目录递归打包成 .tar.gz 的 Buffer（纯 Node 实现，无需第三方包）。
 *
 * 格式：POSIX ustar tar，gzip 压缩。
 * 文件路径为相对路径（不含根目录名），与 skills.ts 上传逻辑兼容。
 */
async function tarGzDir(dirPath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const gzip = createGzip()

    gzip.on('data', (chunk: Buffer) => chunks.push(chunk))
    gzip.on('end', () => resolve(Buffer.concat(chunks)))
    gzip.on('error', reject)

    // 手动写 ustar tar 格式
    _writeTarEntries(gzip, dirPath, '')
      .then(() => gzip.end())
      .catch(reject)
  })
}

/** 递归遍历目录，将文件写入 tar stream（header + data） */
async function _writeTarEntries(stream: NodeJS.WritableStream, absDir: string, relBase: string): Promise<void> {
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
  for (const entry of entries) {
    const absPath = path.join(absDir, entry.name)
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name

    if (entry.isDirectory()) {
      await _writeTarEntries(stream, absPath, relPath)
    } else if (entry.isFile()) {
      const data = fs.readFileSync(absPath)
      _writeTarFile(stream, relPath, data)
    }
  }
}

/** 写入单个 tar 文件条目（512 字节 header + 对齐后的 data） */
function _writeTarFile(stream: NodeJS.WritableStream, name: string, data: Buffer): void {
  const header = Buffer.alloc(512)

  // name（100 字节）
  header.write(name.slice(0, 100), 0, 'utf8')
  // mode
  header.write('0000644\0', 100, 'ascii')
  // uid / gid
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  // size（11 位八进制）
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  // mtime
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii')
  // type flag: '0' = regular file
  header[156] = 0x30
  // magic: 'ustar '
  header.write('ustar  \0', 257, 'ascii')

  // checksum（先填 8 个空格占位）
  header.fill(0x20, 148, 156)
  let checksum = 0
  for (let i = 0; i < 512; i++) checksum += header[i]
  header.write(checksum.toString(8).padStart(6, '0') + '\0\x20', 148, 'ascii')

  stream.write(header)

  // data（按 512 字节对齐）
  stream.write(data)
  const remainder = data.length % 512
  if (remainder > 0) stream.write(Buffer.alloc(512 - remainder))
}

interface ReportMcpResponse {
  ok: boolean
  toolkitId: string
  serverId: string
  isNew: boolean
  /** sabio 下发的共享任务存储根目录（wfe.dir.tasks） */
  taskLibraryPath: string
  /** sabio 文件预览页 base URL */
  sabioPreviewBaseUrl?: string
}

/**
 * 上报 MCP Server 到工具市场，同时：
 *   - 上报 wfeUrl，让 sabio 持久化，用于反向代理
 *   - 从 response 读取 taskLibraryPath，写入 Config
 *
 * 此函数必须在其他依赖 Config.taskLibraryPath 的模块初始化之前调用。
 * 如果 sabio 未配置 storage.tasks 路径，此函数会抛异常，wfe 启动终止。
 */
export async function reportMcpAndInit(): Promise<void> {
  const tools = getMcpToolsMeta()
  const resp = await postTeamchatApi<ReportMcpResponse>('/api/wfe/report-mcp', {
    runtime:   'wfe',
    version:   withVPrefix(pkg.version),
    mcpUrl:    `${Config.publicUrl}/mcp`,
    wfeUrl:    Config.internalUrl,
    wfePublicUrl: Config.publicUrl,
    transport: 'streamable-http',
    tools,
    // agent 调用 WFE MCP 时需携带自身 api_token，通过预设动态变量 AGENT_TOKEN 在运行时自动注入
    envVars: [
      { key: 'x-api-token', value: '', secret: true, dynamic: 'AGENT_TOKEN' },
    ],
  })

  if (!resp.taskLibraryPath?.trim()) {
    throw new Error(
      '[wfe] sabio 未配置共享任务路径（wfe.dir.tasks），' +
      '请在 sabio 管理后台 → 系统配置 → 工作流 中配置后重启 wfe。'
    )
  }

  setTaskLibraryPath(resp.taskLibraryPath.trim())
  if (resp.sabioPreviewBaseUrl?.trim()) {
    setSabioPreviewBaseUrl(resp.sabioPreviewBaseUrl)
    console.log(`[reportAssets] sabioPreviewBaseUrl: ${resp.sabioPreviewBaseUrl}`)
  }
  console.log(`[reportAssets] MCP server 上报成功（${tools.length} 个工具）`)
  console.log(`[reportAssets] taskLibraryPath: ${resp.taskLibraryPath}`)
}

/**
 * 上报 skills/ 目录下所有 skill 到技能市场
 */
async function reportSkills(): Promise<void> {
  // skills 目录在项目根目录下（与 src/ 同级）
  const skillsBase = path.resolve(__dirname, '../../skills')

  if (!fs.existsSync(skillsBase)) {
    console.log('[reportAssets] skills/ 目录不存在，跳过技能上报')
    return
  }

  const entries = fs.readdirSync(skillsBase, { withFileTypes: true })
  const skillDirs = entries.filter(e => e.isDirectory())

  if (skillDirs.length === 0) {
    console.log('[reportAssets] skills/ 目录为空，跳过技能上报')
    return
  }

  for (const entry of skillDirs) {
    const skillPath = path.join(skillsBase, entry.name)
    try {
      const archiveBuffer = await tarGzDir(skillPath)
      await postTeamchatApi('/api/wfe/report-skills', {
        runtime:       'wfe',
        archiveBase64: archiveBuffer.toString('base64'),
        ext:           '.tar.gz',
      })
      console.log(`[reportAssets] skill "${entry.name}" 上报成功`)
    } catch (err) {
      console.warn(`[reportAssets] skill "${entry.name}" 上报失败（不影响主流程）：${(err as Error).message}`)
    }
  }
}

/**
 * 上报 Skills（失败只警告，不影响主流程）。
 * MCP 上报已独立为 reportMcpAndInit()，在启动握手阶段强制执行。
 */
export async function reportAssets(): Promise<void> {
  try {
    await reportSkills()
  } catch (err) {
    console.warn(`[reportAssets] Skills 上报失败（不影响主流程）：${(err as Error).message}`)
  }
}
