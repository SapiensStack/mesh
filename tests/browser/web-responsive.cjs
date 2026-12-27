const assert = require('node:assert/strict')
const { mkdir } = require('node:fs/promises')
const { join } = require('node:path')
const { chromium } = require('playwright')

const baseUrl = process.env.WFE_WEB_TEST_URL || 'http://127.0.0.1:5174'
const longText = 'OAuth_Client_configuration_long_identifier_'.repeat(8)
const definition = {
  workflowId: 'workflow-mobile', name: longText, description: longText,
  createdBy: longText, requirementFrom: longText,
  steps: [
    { id: 'start', type: 'start', name: '开始', description: '' },
    { id: 'human', type: 'task', name: '人工核验', description: longText, owner: longText, dependsOn: ['start'] },
    { id: 'end', type: 'end', name: '完成', description: '', status: 'success', dependsOn: ['human'] },
  ],
}
const instance = { instance_id: 'instance-mobile', workflow_id: definition.workflowId, workflow_name: longText,
  created_by: longText, status: 'running', created_at: 1797130000000, updated_at: 1797130000000 }
const reminder = { id: 'reminder-mobile', title: longText, content: longText, context: JSON.stringify({ data: longText }),
  creator_id: longText, report_to: 'viewer', schedule_type: 'recurring', cron_expr: '0 9 * * *', status: 'active',
  fired_count: 0, max_fires: null, created_at: 1797130000000, updated_at: 1797130000000 }
const template = { template_id: 'template-mobile', name: longText, description: longText,
  template: JSON.stringify(definition), created_by: longText, created_at: 1797130000000, updated_at: 1797130000000 }
const routes = ['/', '/instances', '/templates', '/reminders', '/instances/instance-mobile',
  '/templates/template-mobile', '/workflows/workflow-mobile', '/?workflowId=workflow-mobile',
  '/reviews/instance-mobile/human?token=fixture', '/tasks/instance-mobile/human?token=fixture']

async function run() {
  const browser = await chromium.launch({ headless: true })
  let checks = 0
  try {
    for (const width of [320, 390, 768, 1440]) {
      for (const theme of ['light', 'dark']) {
        const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: width < 768 })
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
        const requests = []
        let state = 'ready'
        await page.route('**/api/workflow/**', route => {
          assert.equal(route.request().method(), 'GET', 'layout tests must not change workflow state')
          requests.push(new URL(route.request().url()))
          const path = requests.at(-1).pathname
          if (state === 'error') return route.fulfill({ status: 403, json: { error: '链接无效_' + longText } })
          if (state === 'loading') return new Promise(resolve => setTimeout(resolve, 400))
            .then(() => route.fulfill({ json: { list: [], total: 0, page: 1, pageSize: 20 } }))
          let json
          if (path.endsWith('/history')) json = { history: [{ step_id: 'human', execute_seq: 1, status: 'completed',
            output: { detail: longText }, inject_input: { detail: longText }, created_at: 1797130000000 }] }
          else if (path.endsWith('/instances/instance-mobile')) json = { instance, definition, stepStates: [], edgeStates: [] }
          else if (path.endsWith('/instances')) json = { list: [instance], total: 41, page: 1, pageSize: 20 }
          else if (path.endsWith('/templates/template-mobile')) json = { templateId: template.template_id, template: definition }
          else if (path.endsWith('/templates')) json = { list: [template], total: 41, page: 1, pageSize: 20 }
          else if (path.endsWith('/reminders/reminder-mobile')) json = reminder
          else if (path.endsWith('/reminders')) json = { list: [reminder], total: 41, page: 1, pageSize: 20 }
          else if (path.includes('/definitions/')) json = { definition }
          else json = { instanceId: instance.instance_id, stepId: 'human', workflowName: longText,
            workflowDescription: longText, stepName: '人工核验', stepDescription: longText,
            executionRound: 1, artifactDirectory: '/shared/' + longText, status: 'completed', submitted: true,
            extraReplyFields: [], revisionRequired: false, output: { asExpected: '是', status: '成功', detail: longText, artifacts: [] } }
          if (state === 'empty') {
            if (Array.isArray(json.list)) json = { ...json, list: [], total: 0 }
            else if (path.includes('/templates/')) json = { ...json, template: { ...definition, steps: [] } }
            else if (path.includes('/definitions/')) json = { definition: { ...definition, steps: [] } }
            else if (path.includes('/instances/')) json = { ...json, definition: { ...definition, steps: [] } }
          }
          return route.fulfill({ json })
        })
        async function assertLayout(label, frame = page) {
          const metrics = await frame.evaluate(() => {
            const elements = [...document.querySelectorAll('header, main, .modal-box, .wfe-preview-layout, .wfe-table-scroll')]
            return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
              outside: elements.filter(element => {
                const rect = element.getBoundingClientRect()
                return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1)
              }).map(element => element.className) }
          })
          assert.ok(metrics.scrollWidth <= metrics.width + 1, `${label}: document overflow ${JSON.stringify(metrics)}`)
          assert.deepEqual(metrics.outside, [], label)
          checks++
        }
        async function screenshot(name) {
          if (!process.env.WFE_WEB_SCREENSHOT_DIR || theme !== 'light' || ![390, 1440].includes(width)) return
          await mkdir(process.env.WFE_WEB_SCREENSHOT_DIR, { recursive: true })
          await page.waitForTimeout(250)
          await page.screenshot({ path: join(process.env.WFE_WEB_SCREENSHOT_DIR, `${width}-${name}.png`), fullPage: true })
        }
        for (const path of routes) {
          const url = new URL('/web' + path, baseUrl)
          url.searchParams.set('theme', theme)
          await page.goto(url.href)
          await page.waitForFunction(() => !document.querySelector('.loading-spinner')
            && !document.body.textContent.includes('正在加载执行详情'))
          await assertLayout(`${width}/${theme}${path}`)
          await screenshot(path.replace(/[^a-z]/gi, '-'))
          if (path === '/instances' || path === '/templates' || path === '/reminders') {
            const table = page.locator('table')
            await table.waitFor()
            const scroll = await table.evaluate(element => {
              const container = element.parentElement
              container.scrollLeft = container.scrollWidth
              return { scrolled: container.scrollLeft, available: container.clientWidth, total: container.scrollWidth }
            })
            if (width < 768) assert.ok(scroll.scrolled > 0, 'table scrolls locally on mobile')
            await page.getByRole('button', { name: '下一页', exact: true }).click()
            await page.waitForTimeout(100)
            assert.equal(requests.at(-1).searchParams.get('page'), '2')
            if (path === '/reminders') {
              await page.getByRole('button', { name: '详情', exact: true }).click()
              await page.locator('.modal-box').waitFor()
              await assertLayout('reminder modal')
              await screenshot('reminder-modal')
              await page.getByRole('button', { name: '关闭', exact: true }).click()
              assert.equal(await page.locator('.modal-box').count(), 0)
            }
          }
          if (path.startsWith('/instances/') || path.startsWith('/templates/') || path.startsWith('/workflows/') || path.startsWith('/?')) {
            await page.locator('[data-step-id="human"]').waitFor()
            if (width < 768) await page.locator('[data-step-id="human"]').tap()
            else await page.locator('[data-step-id="human"]').click()
            if (width < 768) {
              await page.getByRole('button', { name: '详情', exact: true }).waitFor()
              assert.equal(await page.locator('[data-mobile-panel="details"]').isVisible(), true)
              await assertLayout('selected step details')
              await screenshot('node-details')
              await page.getByRole('button', { name: '流程图', exact: true }).click()
              assert.equal(await page.locator('[data-mobile-panel="graph"]').isVisible(), true)
              await page.getByRole('button', { name: '放大', exact: true }).click()
              await page.getByRole('button', { name: '适应画布', exact: true }).click()
              if (!path.startsWith('/instances/')) {
                await page.getByRole('button', { name: 'JSON', exact: true }).click()
                assert.equal(await page.locator('[data-mobile-panel="json"]').isVisible(), true)
                await page.locator('[data-mobile-panel="json"] .monaco-editor').waitFor()
                await page.getByRole('checkbox', { name: '允许编辑 JSON', exact: true }).check()
                await page.locator('.monaco-editor .view-lines').click()
                await page.keyboard.press('ControlOrMeta+A')
                await page.evaluate(text => navigator.clipboard.writeText(text),
                  JSON.stringify({ ...definition, name: '移动端 JSON 编辑验证' }, null, 2))
                await page.keyboard.press('ControlOrMeta+V')
                if (!path.startsWith('/templates/')) await page.getByText('移动端 JSON 编辑验证', { exact: true }).first().waitFor()
                await assertLayout('JSON panel')
                await screenshot('json-editor')
              }
            }
          }
        }
        for (const nextState of ['error', 'empty', 'loading']) {
          state = nextState
          for (const path of ['/instances', '/templates', '/reminders',
            ...(state === 'loading' ? [] : ['/instances/instance-mobile', '/templates/template-mobile', '/workflows/workflow-mobile'])]) {
            await page.goto(`${baseUrl}/web${path}?theme=${theme}`)
            if (state === 'loading') await page.locator('.loading-spinner').waitFor()
            else if (state === 'error') await page.getByText('链接无效_', { exact: false }).waitFor()
            else await page.getByText(/暂无/).first().waitFor()
            await assertLayout(`${state}/${path}`)
          }
        }
        state = 'ready'
        await page.route('**/embed-responsive-fixture', route => route.fulfill({ contentType: 'text/html', body:
          '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>'
          + '<body style="margin:0"><iframe title="WFE" style="border:0;width:100%;height:100dvh"></iframe></body></html>' }))
        await page.goto(`${baseUrl}/embed-responsive-fixture`)
        for (const path of ['/instances', '/templates', '/reminders', '/instances/instance-mobile',
          '/templates/template-mobile', '/workflows/workflow-mobile', '/reviews/instance-mobile/human?token=fixture',
          '/tasks/instance-mobile/human?token=fixture']) {
          await page.locator('iframe').evaluate((element, src) => { element.src = src }, `${baseUrl}/web${path}`)
          const child = page.frames().find(candidate => candidate.parentFrame())
          await child.waitForURL(`${baseUrl}/web${path}`)
          const frame = await page.locator('iframe').contentFrame()
          await frame.locator('.wfe-web').waitFor()
          await child.waitForFunction(() => !document.querySelector('.loading-spinner')
            && !document.body.textContent.includes('正在加载'))
          await assertLayout(`embedded/${path}`, child)
          if (path === '/instances') {
            await page.locator('iframe').evaluate(element => element.contentWindow.postMessage({ type: 'workflow-auth',
              token: 'fixture', kind: 'admin', id: 'fixture-admin', members: [] }, location.origin))
            await frame.getByRole('button', { name: '终止', exact: true }).click()
            await frame.getByRole('dialog').waitFor()
            await assertLayout('embedded terminate dialog', child)
            await frame.getByRole('textbox', { name: '终止原因', exact: true }).fill('布局测试，不提交终止')
            await frame.getByRole('button', { name: '取消', exact: true }).click()
          }
        }
        await page.close()
      }
    }
    console.log(`PASS: ${checks} responsive layout checks across all routes, 4 widths and 2 themes; pagination, touch selection, modal, preview panels, empty/error/loading states and embedded layouts passed.`)
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
