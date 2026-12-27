import fs from 'fs'
import path from 'path'
import type { Artifact } from '../db/schema.js'
import { DetailLinkResolveError } from '../messages/detail-utils.js'

export function resolveArtifacts(value: unknown, directory: string): Artifact[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new DetailLinkResolveError('artifacts 必须是文件列表')
  return value.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('name' in item) || !('path' in item)
      || typeof item.name !== 'string' || !item.name.trim()
      || typeof item.path !== 'string' || !item.path.trim()) {
      throw new DetailLinkResolveError('artifacts 每项必须提供非空 name 和 path')
    }
    const target = path.resolve(directory, item.path)
    try {
      const resolvedTarget = fs.realpathSync(target)
      const relative = path.relative(fs.realpathSync(directory), resolvedTarget)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('交付物必须位于当前执行轮次目录内')
      }
      if (!fs.statSync(resolvedTarget).isFile()) throw new Error('交付物不是普通文件')
      fs.accessSync(resolvedTarget, fs.constants.R_OK)
      return { name: item.name.trim(), path: resolvedTarget }
    } catch (error) {
      throw new DetailLinkResolveError(`交付物 ${item.name} 无效：${target}（${error instanceof Error ? error.message : String(error)}）`)
    }
  })
}
