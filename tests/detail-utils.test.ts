import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DetailLinkResolveError, resolveDetailLinks } from '../src/messages/detail-utils.js'

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-base-'))
const basedir = path.join(testRoot, 'inst-001', 'step-a')
fs.mkdirSync(path.join(basedir, 'sub', 'dir'), { recursive: true })
fs.mkdirSync(path.join(testRoot, 'inst-001', 'assets'), { recursive: true })
fs.writeFileSync(path.join(basedir, 'report.md'), '# report\n', 'utf-8')
fs.writeFileSync(path.join(testRoot, 'inst-001', 'assets', 'img.png'), '', 'utf-8')
fs.writeFileSync(path.join(basedir, 'report-detail.md'), '# report detail\n', 'utf-8')
fs.writeFileSync(path.join(basedir, 'sub', 'dir', 'file.md'), '# file\n', 'utf-8')
fs.writeFileSync(path.join(basedir, 'spec.md'), '# spec\n', 'utf-8')

describe('resolveDetailLinks', () => {
  it('相对路径 ./ 开头 → 替换为绝对路径', () => {
    const input = '详见 [报告](./report.md)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(`详见 [报告](${path.resolve(basedir, './report.md')})`)
  })

  it('相对路径 ../ 开头 → 替换为绝对路径', () => {
    const input = '[资产](../assets/img.png)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(`[资产](${path.resolve(basedir, '../assets/img.png')})`)
  })

  it('纯文件名（无路径前缀）→ 替换为绝对路径', () => {
    const input = '[详细报告](report-detail.md)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(`[详细报告](${path.resolve(basedir, 'report-detail.md')})`)
  })

  it('子目录相对路径 → 替换为绝对路径', () => {
    const input = '[文件](sub/dir/file.md)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(`[文件](${path.resolve(basedir, 'sub/dir/file.md')})`)
  })

  it('相对路径拼接结果存在 → 使用拼接后的绝对路径', () => {
    const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-'))
    fs.writeFileSync(path.join(stepDir, 'report.md'), '# report\n', 'utf-8')

    const input = '[详细报告](report.md)'
    const result = resolveDetailLinks(input, stepDir)
    expect(result).toBe(`[详细报告](${path.join(stepDir, 'report.md')})`)
  })

  it('路径不存在时不以同名文件兜底', () => {
    const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-'))
    fs.writeFileSync(path.join(stepDir, 'report.md'), '# report\n', 'utf-8')

    const input = '[详细报告](visual-spec-check/report.md)'
    expect(() => resolveDetailLinks(input, stepDir)).toThrow('不会搜索同名文件')
  })

  it('精确路径存在时保留 URL hash/query 后缀', () => {
    const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-'))
    fs.writeFileSync(path.join(stepDir, 'report.md'), '# report\n', 'utf-8')

    const input = '[详细报告](./report.md?view=1#summary)'
    const result = resolveDetailLinks(input, stepDir)
    expect(result).toBe(`[详细报告](${path.join(stepDir, 'report.md')}?view=1#summary)`)
  })

  it('相对路径拼接结果不存在且 basedir 下找不到文件名 → 抛出明确错误', () => {
    const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-'))
    const input = '[详细报告](visual-spec-check/report.md)'
    expect(() => resolveDetailLinks(input, stepDir)).toThrow(DetailLinkResolveError)
    expect(() => resolveDetailLinks(input, stepDir)).toThrow('本地外链文件无效')
    expect(() => resolveDetailLinks(input, stepDir)).toThrow('请先写入文件')
  })

  it('相对路径拼接结果不存在且 basedir 下文件名不唯一 → 抛出明确错误', () => {
    const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-detail-links-'))
    fs.mkdirSync(path.join(stepDir, 'a'), { recursive: true })
    fs.mkdirSync(path.join(stepDir, 'b'), { recursive: true })
    fs.writeFileSync(path.join(stepDir, 'a', 'report.md'), '# report a\n', 'utf-8')
    fs.writeFileSync(path.join(stepDir, 'b', 'report.md'), '# report b\n', 'utf-8')

    const input = '[详细报告](visual-spec-check/report.md)'
    expect(() => resolveDetailLinks(input, stepDir)).toThrow(DetailLinkResolveError)
    expect(() => resolveDetailLinks(input, stepDir)).toThrow('不会搜索同名文件')
  })

  it('http:// 开头 → 不替换', () => {
    const input = '[外链](http://example.com/page)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(input)
  })

  it('https:// 开头 → 不替换', () => {
    const input = '[外链](https://example.com/page)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(input)
  })

  it('mailto: 开头 → 不替换', () => {
    const input = '[邮件](mailto:foo@bar.com)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(input)
  })

  it('绝对路径同样校验文件存在性', () => {
    const input = '[文件](/absolute/path/file.md)'
    expect(() => resolveDetailLinks(input, basedir)).toThrow('本地外链文件无效')
    const existing = `[文件](${path.join(basedir, 'report.md')})`
    expect(resolveDetailLinks(existing, basedir)).toBe(existing)
  })

  it('# 开头（锚点）→ 不替换', () => {
    const input = '[跳转](#section-1)'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(input)
  })

  it('混合内容：只替换相对路径，保留其他', () => {
    const input = [
      '任务已完成，详见 [详细报告](./report.md)。',
      '参考 [官网](https://example.com) 和 [规范](spec.md)。',
      '锚点 [跳转](#top) 不变。',
    ].join('\n')
    const result = resolveDetailLinks(input, basedir)
    expect(result).toContain(`[详细报告](${path.resolve(basedir, './report.md')})`)
    expect(result).toContain('[官网](https://example.com)')
    expect(result).toContain(`[规范](${path.resolve(basedir, 'spec.md')})`)
    expect(result).toContain('[跳转](#top)')
  })

  it('无外链内容 → 原样返回', () => {
    const input = '任务已完成，进展顺利，没有外链。'
    const result = resolveDetailLinks(input, basedir)
    expect(result).toBe(input)
  })

  it('空字符串 → 原样返回', () => {
    expect(resolveDetailLinks('', basedir)).toBe('')
  })
})
