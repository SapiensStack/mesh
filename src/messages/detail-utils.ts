import fs from 'fs'
import path from 'path'

export class DetailLinkResolveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DetailLinkResolveError'
  }
}

export function resolveDetailLinks(detail: string, basedir: string): string {
  return detail.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (match, text: string, url: string) => {
    if (/^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(url) || url.startsWith('#')) return match
    const suffixIndex = url.search(/[?#]/)
    const pathPart = suffixIndex < 0 ? url : url.slice(0, suffixIndex)
    const suffix = suffixIndex < 0 ? '' : url.slice(suffixIndex)
    const target = path.resolve(basedir, pathPart.replace(/\\/g, '/'))
    try {
      if (!fs.statSync(target).isFile()) throw new Error('目标不是普通文件')
      fs.accessSync(target, fs.constants.R_OK)
    } catch (error) {
      throw new DetailLinkResolveError(`本地外链文件无效：${url}；实际路径 ${target}（${error instanceof Error ? error.message : String(error)}）。请先写入文件，再使用准确路径提交，不会搜索同名文件。`)
    }
    return `[${text}](${target}${suffix})`
  })
}
