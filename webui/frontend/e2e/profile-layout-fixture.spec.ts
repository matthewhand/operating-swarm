import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, args: ['--no-sandbox','--disable-gpu'] } } : {}) })

const baseline = process.env.OSWARM_LAYOUT_BEFORE === '1'
const dist = process.env.OSWARM_LAYOUT_DIST || 'dist'
const cases = [[390, 430], [805, 68], [805, 430], [1028, 68], [1028, 430], [1280, 430], [1440, 430], [1028, 68, true]] as const
for (const [width, rail, denied] of cases) {
  test('fixture agent profile routes instructions, routines and activity at ' + width + '/' + rail + (denied ? ' shared' : ''), async ({ page, baseURL }, info) => {
    test.skip(baseline && (width !== 1028 || Boolean(denied)))
    await page.setViewportSize({ width, height: width === 390 ? 844 : 643 })
    await page.addInitScript(value => localStorage.setItem('swarm_rail_width', String(value)), rail)
    await page.emulateMedia({ colorScheme: 'dark' })
    const origin = new URL(baseURL!).origin
    const agent = 'api_agent'
    const conversation = 'profile-fixture-thread'
    const stamp = JSON.parse(readFileSync(dist + '/oswarm-build.json', 'utf8'))
    const index = readFileSync(dist + '/index.html', 'utf8')
    const assets = [...index.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
    const changes: unknown[] = []
    let failSave = true
    let instruction = 'Use actionable fixture summaries.'
    let routine: Record<string, unknown> | undefined
    const job = {
      id: 'fixture-job', agent_id: agent, status: 'completed',
      event: { type: 'routine.scheduled', scheduled_for: '2026-12-28T00:01:00Z' },
      accepted_at: '2026-12-28T00:01:00Z', running_at: '2026-12-28T00:01:01Z',
      inference_started_at: '2026-12-28T00:01:02Z', read_at: '2026-12-28T00:01:03Z',
      finished_at: '2026-12-28T00:01:04Z', output_text: 'Synthetic completed result.',
    }
    await page.context().routeWebSocket('**/*', socket => {
      socket.onMessage(() => {})
    })
    await page.context().route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const endpoint = url.pathname
      if (url.origin !== origin) return route.abort()
      if (req.isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: origin + '/' }) })
      if (endpoint.startsWith('/assets/')) return route.continue()
      // Build identity is synthetic too. Derive the fixture values from the
      // exact locally served bundle so the screenshot shows the normal dock.
      if (endpoint === '/v1/system/build/') return route.fulfill({ json: {
        frontend: { assets },
        manifest: { source_revision_full: stamp.revision,
          dist: { status: 'compatible', payload: stamp.payload, sha256: stamp.payload } },
      } })
      if (endpoint.startsWith('/chat/thread')) return route.fulfill({ json: {
        agent_id: agent, kind: 'api', conversation_id: url.searchParams.get('conversation_id') || conversation,
        messages: [{ role: 'assistant', content: [
          'Synthetic status report for an offline fixture.',
          '',
          '| Change | Detail | Expected | Actual | Evidence |',
          '| --- | --- | --- | --- | --- |',
          '| Dock | ' + 'Readable description and scoped activity. '.repeat(7) + ' | Visible | Fixture | Offline |',
          '',
          '```text',
          '/fixture/conversations/profile/' + 'wide-synthetic-artifact-path/'.repeat(10) + 'report.json',
          '```',
        ].join('\n') }], summaries: [],
      } })
      if (endpoint.startsWith('/v1/blueprints')) return route.fulfill({ json: { data: [{
        id: agent, name: 'Fixture Reviewer', kind: 'api', installed: true, compiled: true, rail: true,
      }] } })
      if (denied && /runtime-instruction|desktop-pool|profile-routines/.test(endpoint)) {
        return route.fulfill({ status: 403, json: { detail: 'Authentication credentials were not provided.' } })
      }
      if (endpoint.endsWith('/profile/')) return route.fulfill({ json: {
        agent_id: agent, description: 'Separate fixture bio which must stay independent.',
      } })
      if (endpoint.endsWith('/runtime-instruction/')) {
        expect(endpoint).toContain('/' + agent + '/')
        if (req.method() === 'PATCH') {
          if (failSave) {
            failSave = false
            return route.fulfill({ status: 503, json: { detail: 'Synthetic outage.' } })
          }
          instruction = req.postDataJSON().instruction
          changes.push({ instruction })
        }
        return route.fulfill({ json: { supported: true, instruction, max_length: 8000 } })
      }
      if (endpoint.includes('/profile-routines/')) {
        expect(endpoint).toContain('/' + agent + '/')
        if (url.searchParams.has('conversation_id') || req.method() !== 'GET') {
          expect(url.searchParams.get('conversation_id')).toBe(conversation)
        }
        if (req.method() === 'POST' || req.method() === 'PATCH') {
          const patch = req.postDataJSON()
          changes.push(patch)
          routine = { id: 'fixture-routine', enabled: false, next_run: null, ...routine, ...patch }
          return route.fulfill({ json: routine })
        }
        return route.fulfill({ json: { supported: true, scheduler_running: true, routines: routine ? [routine] : [] } })
      }
      if (endpoint === '/v1/chat/jobs/') {
        expect(url.searchParams.get('conversation_id')).toBe(conversation)
        expect(req.method()).toBe('GET')
        return route.fulfill({ json: { jobs: [job, { ...job, id: 'foreign', agent_id: 'other', output_text: 'Outside this agent' }] } })
      }
      if (endpoint.endsWith('/desktop-pool/')) return route.fulfill({ json: {
        agent_id: agent, desktop_pool: { mode: 'off', desktop_ids: [], ttl_seconds: 600, capabilities: [] },
      } })
      if (endpoint.endsWith('/settings/')) return route.fulfill({ json: { agent_id: agent, speech_mode: 'inherit' } })
      return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
    })

    await page.goto('/chat?blueprint=' + agent + '&session=' + conversation)
    const railElement = page.getByTestId('os-agent-rail')
    const closedRail = (await railElement.boundingBox())!.width
    if (!baseline && width === 390) {
      const toggle = page.getByRole('button', { name: 'Expand agent panel' })
      await expect(toggle).toBeInViewport()
      const target = await toggle.evaluate(el => {
        const box = el.getBoundingClientRect()
        const band = el.closest('header')!.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return { width: box.width, height: box.height, contained: box.left >= band.left && box.right <= band.right,
          ownsHit: el.contains(hit) }
      })
      expect(target).toEqual(expect.objectContaining({ contained: true, ownsHit: true }))
      expect(target.width).toBeGreaterThanOrEqual(44)
      expect(target.height).toBeGreaterThanOrEqual(44)
      console.log(JSON.stringify({ mobileSettingsToggle: target }))
      await toggle.click()
    } else {
      await page.getByTestId('header-avatar-generations').click()
    }
    const dock = page.getByRole('complementary', { name: 'Agent panel' })
    await expect(dock).toBeVisible()
    await expect(page.getByTestId('build-identity-banner')).toHaveCount(0)
    const about = dock.getByRole('region', { name: 'About' })
    if (denied) {
      await expect(about.getByRole('link',{name:'Sign in to edit description'})).toBeVisible()
      await expect(dock.getByRole('link',{name:'Sign in to manage desktops'})).toBeVisible()
      await expect(about.locator('button')).toHaveCount(0)
      await dock.getByRole('button', {name: 'Routines', exact: true}).click()
      await expect(dock.getByRole('link',{name:'Sign in to manage routines'})).toBeVisible()
      await expect(dock.getByRole('button', {name: 'Add routine'})).toHaveCount(0)
      return
    }
    await expect(about.getByText(instruction)).toBeVisible()
    const box = (await dock.boundingBox())!
    console.log(JSON.stringify({mode: baseline ? 'before' : 'after', width, rail, closedRail, panel: box.width}))
    await page.screenshot({path: info.outputPath('synthetic-open-' + width + '-rail-' + rail + '.png')})
    if (!baseline) {
      expect(box.width).toBeGreaterThanOrEqual(width >= 1024 ? 319 : width - 3)
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1)
      expect(await dock.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      const settings = (await dock.getByRole('button', { name: 'Settings', exact: true }).boundingBox())!
      const activity = (await dock.getByRole('button', { name: 'Activity', exact: true }).boundingBox())!
      expect(Math.abs(settings.y - activity.y)).toBeLessThan(2)
      const tools = dock.getByRole('group', {name: 'Agent tools'})
      await expect(tools.getByRole('button')).toHaveText(['Ideas', 'Goals', 'Routines', 'Activity', 'Settings'])
      const routines = (await tools.getByRole('button', {name: 'Routines'}).boundingBox())!
      expect(Math.abs(settings.y - routines.y)).toBeLessThan(2)
      expect(routines.x + routines.width).toBeLessThanOrEqual(width)
      await expect(about.getByText('Description', { exact: true })).toBeVisible()
      await expect(dock.getByText('Assign a desktop')).toBeVisible()
      await expect(dock.getByRole('button',{name:'Change playback voice'})).toBeVisible()
      await expect(dock.getByRole('button',{name:'Configure API profile'})).toBeVisible()
      await expect(about.getByText('Separate fixture bio which must stay independent.')).toHaveCount(0)
    }
    if (!baseline) {
      await expect(dock.getByRole('button', {name: /profile width|pin profile/i})).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      if (width >= 1024) await expect(page.locator('[data-pane="main"]')).toBeVisible()
    }
    if (!baseline && width === 1028 && rail === 68) {
      const field = dock.getByTestId('dock-system-instruction-trigger')
      await field.click()
      const editor = about.getByRole('textbox', {name:'Description'})
      await editor.fill('Keep verification results short.')
      await editor.press('Control+Enter')
      await expect(page.getByText('Could not save description', {exact:true})).toBeVisible()
      await expect(editor).toHaveValue('Keep verification results short.')
      await expect(editor).toBeEnabled()
      await editor.press('Control+Enter')
      await expect(field).toContainText('Keep verification results short.')
      expect(changes).toEqual([{ instruction: 'Keep verification results short.' }])
    }
    await dock.getByRole('button', {name:'Activity', exact:true}).click()
    await page.keyboard.press('Escape')
    await expect(dock).toBeHidden()
    if (!baseline) {
      await expect(page.getByRole('button', {name:'Expand agent panel'})).toBeFocused()
      if (width >= 1024) await expect.poll(async () => (await railElement.boundingBox())!.width).toBeCloseTo(closedRail, 0)
    }
  })
}
