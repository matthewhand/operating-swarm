import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

for (const width of [390, 1440]) {
  test('fixture agent profile routes instructions, routines and activity at ' + width, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: 920 })
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' })
    const origin = new URL(baseURL!).origin
    const agent = 'api_agent'
    const conversation = 'profile-fixture-thread'
    const stamp = JSON.parse(readFileSync('dist/oswarm-build.json', 'utf8'))
    const index = readFileSync('dist/index.html', 'utf8')
    const assets = [...index.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
    const changes: unknown[] = []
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
        messages: [], summaries: [],
      } })
      if (endpoint.startsWith('/v1/blueprints')) return route.fulfill({ json: { data: [{
        id: agent, name: 'Fixture Reviewer', kind: 'api', installed: true, compiled: true, rail: true,
      }] } })
      if (endpoint.endsWith('/runtime-instruction/')) {
        expect(endpoint).toContain('/' + agent + '/')
        if (req.method() === 'PATCH') {
          instruction = req.postDataJSON().instruction
          changes.push({ instruction })
        }
        return route.fulfill({ json: { supported: true, instruction, max_length: 8000 } })
      }
      if (endpoint.includes('/profile-routines/')) {
        expect(endpoint).toContain('/' + agent + '/')
        expect(url.searchParams.get('conversation_id')).toBe(conversation)
        if (req.method() === 'POST' || req.method() === 'PATCH') {
          const patch = req.postDataJSON()
          changes.push(patch)
          routine = { id: 'fixture-routine', enabled: false, next_run: null, ...routine, ...patch }
          return route.fulfill({ json: routine })
        }
        return route.fulfill({ json: { supported: true, scheduler_running: true, routines: routine ? [routine] : [] } })
      }
      if (endpoint === '/v1/avatar-work/') {
        expect(url.searchParams.get('conversation')).toBe(conversation)
        expect(url.searchParams.get('agent')).toBe(agent)
        expect(url.searchParams.get('view')).toBe('tasks')
        expect(req.method()).toBe('GET')
        const scheduled = {
          id: job.id, title: 'Sample scheduled work', origin: conversation, assignee: agent,
          source: 'Scheduled routine', status: job.status, result: job.output_text,
          timeline: { 'Inference started': job.inference_started_at, 'Provider acknowledged': job.read_at },
        }
        return route.fulfill({ json: { observed: job.finished_at, tasks: [
          scheduled, { ...scheduled, id: 'foreign', origin: 'another-conversation', title: 'Outside this agent' },
        ] } })
      }
      if (endpoint.endsWith('/desktop-pool/')) return route.fulfill({ json: {
        agent_id: agent, desktop_pool: { mode: 'off', desktop_ids: [], ttl_seconds: 600, capabilities: [] },
      } })
      if (endpoint.endsWith('/settings/')) return route.fulfill({ json: { agent_id: agent, speech_mode: 'inherit' } })
      return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
    })

    await page.goto('/chat?blueprint=' + agent + '&session=' + conversation)
    await page.getByTestId('header-avatar-generations').click()
    const dock = page.getByRole('complementary', { name: 'Agent panel' })
    await expect(dock).toBeVisible()
    await expect(dock.getByRole('button', { name: 'Settings', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(dock.getByTestId('dock-system-instruction-trigger')).toContainText(instruction)
    await expect(page.getByTestId('build-identity-banner')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('synthetic-profile-' + width + '.png') })
    await dock.getByTestId('dock-system-instruction-trigger').click()
    const editor = dock.getByRole('textbox', { name: 'Description' })
    await editor.fill('Keep verification results short.')
    await editor.press('Control+Enter')
    await expect(dock.getByTestId('dock-system-instruction-trigger')).toContainText('Keep verification results short.')
    await dock.getByRole('button', { name: 'Routines', exact: true }).click()
    await dock.getByRole('button', { name: 'Add routine' }).click()
    await dock.getByLabel('Routine name').fill('Fixture review')
    await dock.getByLabel('Guided instruction').fill('Check sample receipts.')
    await dock.getByLabel('Repeat every (minutes)').fill('90')
    await dock.getByRole('button', { name: 'Save routine' }).click()
    const enable = dock.getByRole('switch', { name: 'Enable Fixture review' })
    await expect(enable).toHaveAttribute('aria-checked', 'false')
    await enable.click()
    await expect(enable).toHaveAttribute('aria-checked', 'true')
    expect(changes).toEqual([
      { instruction: 'Keep verification results short.' },
      { name: 'Fixture review', instruction: 'Check sample receipts.', interval_minutes: 90, kind: 'interval' },
      { enabled: true },
    ])
    await page.screenshot({ path: info.outputPath('synthetic-routines-' + width + '.png') })
    await dock.getByRole('button', { name: 'Activity', exact: true }).click()
    await dock.getByRole('button', {name: /Sample scheduled work/}).click()
    await expect(dock.getByText(/Provider acknowledged/)).toBeVisible()
    await expect(dock.getByText(/Inference started/)).toBeVisible()
    await expect(dock.getByText('Synthetic completed result.')).toBeVisible()
    await expect(dock.getByText('Outside this agent')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('synthetic-activity-' + width + '.png') })
    await page.getByRole('button', { name: 'Collapse agent panel' }).click()
    await expect(dock).toBeHidden()
  })
}
