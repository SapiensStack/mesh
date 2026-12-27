import { readFileSync, readdirSync } from 'fs'
import { join, basename, extname } from 'path'
import { fileURLToPath } from 'url'
import { upsertTemplate } from '../db/repository.js'

const DATA_DIR = join(fileURLToPath(import.meta.url), '../../db/data')

/**
 * 启动时将 src/db/data/*.json 里的模版数据初始化到数据库。
 * 使用 upsert，每次启动都会更新（name/description/template），确保模版与文件保持同步。
 */
export function seedTemplates(): void {
  let files: string[]
  try {
    files = readdirSync(DATA_DIR).filter(f => extname(f) === '.json')
  } catch (err) {
    console.warn('[wfe] seedTemplates: 无法读取模版目录，跳过:', err)
    return
  }

  for (const file of files) {
    const templateId = basename(file, '.json')
    try {
      const raw = readFileSync(join(DATA_DIR, file), 'utf-8')
      const tpl = JSON.parse(raw)
      upsertTemplate({
        template_id: templateId,
        name:        tpl.name        ?? templateId,
        description: tpl.description ?? '',
        template:    raw,
        created_by:  'system',
        created_at:  Date.now(),
        updated_at:  Date.now(),
      })
      console.log(`[wfe] seedTemplates: 已初始化模版 ${templateId}`)
    } catch (err) {
      console.warn(`[wfe] seedTemplates: 初始化模版 ${templateId} 失败:`, err)
    }
  }
}