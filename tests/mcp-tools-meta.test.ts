import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { getMcpToolsMeta } from '../src/mcp/toolsMeta.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

describe('MCP tools meta', () => {
  it('keeps toolsMeta synchronized with registered MCP tools', () => {
    const toolsSource = fs.readFileSync(path.resolve(__dirname, '../src/mcp/tools.ts'), 'utf8')
    const registeredNames = [...toolsSource.matchAll(/server\.tool\(\s*['"]([^'"]+)['"]/g)]
      .map(match => match[1])

    const meta = getMcpToolsMeta()
    const metaNames = meta.map(tool => tool.name)

    expect(metaNames).toEqual(registeredNames)
    expect(meta.every(tool => tool.description.trim().length > 0)).toBe(true)
  })

  it('exposes workflow_start_from_template for direct template launch', () => {
    const metaNames = getMcpToolsMeta().map(tool => tool.name)

    expect(metaNames).toContain('workflow_start_from_template')
    expect(metaNames).not.toContain('workflow_start_with_plane_work_item')
  })
})
