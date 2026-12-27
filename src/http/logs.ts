import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import * as k8s from '@kubernetes/client-node'
import { readFilteredTailLines, readTailLines, type TailResult } from '../utils/readTailLines.js'

const SERVICEACCOUNT_NAMESPACE_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/namespace'
const DEFAULT_K8S_TAIL_LINES = 5000
const ERROR_PATTERNS = [
  'error',
  '[ERROR]',
  'exception',
  'failed',
  'failure',
  'fatal',
  'panic',
  'unhandled',
]

export type WorkflowLogType = 'out' | 'error'

export interface WorkflowLogQuery {
  type: WorkflowLogType
  page: number
  pageSize: number
}

export async function readWorkflowLogs(query: WorkflowLogQuery): Promise<TailResult> {
  const fileResult = readWorkflowLogFiles(query)
  if (fileResult.totalLines > 0 || !isK8sRuntime()) return fileResult

  const skip = (query.page - 1) * query.pageSize
  const tailLines = Math.max(DEFAULT_K8S_TAIL_LINES, skip + query.pageSize)
  const lines = await readCurrentPodLogs(tailLines)
  const filtered = query.type === 'error' ? lines.filter(isErrorLine) : lines
  return {
    lines: filtered.slice(skip, skip + query.pageSize),
    totalLines: filtered.length,
  }
}

function readWorkflowLogFiles(query: WorkflowLogQuery): TailResult {
  const skip = (query.page - 1) * query.pageSize
  const outFile = firstExistingPath(candidateLogPaths('out'))
  const errorFile = firstExistingPath(candidateLogPaths('error'))

  if (query.type === 'error' && errorFile) {
    return readTailLines(errorFile, skip, query.pageSize)
  }

  if (!outFile) return { lines: [], totalLines: 0 }

  if (query.type === 'error') {
    return readFilteredTailLines(outFile, isErrorLine, skip, query.pageSize)
  }

  return readTailLines(outFile, skip, query.pageSize)
}

function candidateLogPaths(type: WorkflowLogType): string[] {
  const envKey = type === 'error' ? 'WFE_ERROR_LOG_FILE' : 'WFE_OUT_LOG_FILE'
  const envPath = process.env[envKey]?.trim()
  const pm2AppName = process.env.WFE_PM2_APP_NAME?.trim() || 'wfe'
  const pm2Home = process.env.PM2_HOME?.trim() || join(homedir(), '.pm2')
  const suffix = type === 'error' ? 'error' : 'out'

  return [
    envPath,
    type === 'error' ? '/tmp/sabio-workflow-error.log' : '/tmp/sabio-workflow.log',
    join(pm2Home, 'logs', `${pm2AppName}-${suffix}.log`),
  ].filter((p): p is string => Boolean(p))
}

function firstExistingPath(paths: string[]): string | null {
  return paths.find(path => existsSync(path)) ?? null
}

function isErrorLine(line: string): boolean {
  const lower = line.toLowerCase()
  return ERROR_PATTERNS.some(pattern => lower.includes(pattern.toLowerCase()))
}

async function readCurrentPodLogs(tailLines: number): Promise<string[]> {
  const podName = process.env.WFE_POD_NAME?.trim() || process.env.HOSTNAME?.trim()
  const namespace = resolveNamespace()
  const container = process.env.WFE_CONTAINER_NAME?.trim() || 'workflow'
  if (!podName || !namespace) return []

  const kc = new k8s.KubeConfig()
  const inCluster = process.env.WFE_K8S_IN_CLUSTER?.trim().toLowerCase()
  if (inCluster === 'false') {
    kc.loadFromDefault()
  } else {
    kc.loadFromCluster()
  }

  const core = kc.makeApiClient(k8s.CoreV1Api)
  try {
    const res = await core.readNamespacedPodLog({
      name: podName,
      namespace,
      container,
      tailLines,
      timestamps: true,
    })
    return String(res ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .reverse()
  } catch (err) {
    if (statusCode(err) === 404) return []
    throw err
  }
}

function isK8sRuntime(): boolean {
  return Boolean(process.env.KUBERNETES_SERVICE_HOST || process.env.WFE_CONTAINER_RUNTIME?.trim().toLowerCase() === 'k8s')
}

function resolveNamespace(): string {
  const fromEnv = process.env.WFE_NAMESPACE?.trim() || process.env.POD_NAMESPACE?.trim()
  if (fromEnv) return fromEnv
  try {
    if (existsSync(SERVICEACCOUNT_NAMESPACE_PATH)) {
      return readFileSync(SERVICEACCOUNT_NAMESPACE_PATH, 'utf8').trim()
    }
  } catch {
    // Fall through to the default.
  }
  return 'sabio-agents'
}

function statusCode(err: unknown): number | undefined {
  const anyErr = err as any
  return anyErr?.statusCode
    ?? anyErr?.status
    ?? anyErr?.response?.statusCode
    ?? anyErr?.response?.status
    ?? anyErr?.body?.code
}
