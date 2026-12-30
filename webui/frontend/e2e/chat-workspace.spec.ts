import { expect, test, type Page } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

// Serve the production SPA, with no provider or account behind it. A native
// selection must be translated to its canonical ID before the router sees it.
async function fixture(page: Page, baseURL: string, messages: { role: string; content: string }[] = []) {
  const selects: Record<string, unknown>[] = []
  const sends: unknown[] = []
  const origin = new URL(baseURL).origin
  const sessions = ['a', 'b'].map((id) => ({
    id: 'native-' + id, title: 'Release notes', folder: '/projects/' + id,
    snippet: 'Review the latest changes', source: 'provider', updated_at: '2026-09-03T04:00:00Z',
  }))
  await page.context().route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (req.isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: origin + '/' }) })
    if (url.pathname.startsWith('/assets/')) return route.continue()
    if (url.pathname.startsWith('/chat/thread')) {
      return route.fulfill({ json: {
        agent_id: 'codey', kind: 'cli', conversation_id: url.searchParams.get('conversation_id'),
        messages, summaries: [],
      } })
    }
    if (url.pathname.startsWith('/v1/cli-agents')) return route.fulfill({
      json: { rail: [{ id: 'codey', name: 'Codey', kind: 'cli', cli: 'codex', installed: true, description: 'Review project' }], clis: ['codex'] },
    })
    if (url.pathname.startsWith('/v1/cli-sessions/select')) {
      const body = req.postDataJSON()
      selects.push(body)
      return route.fulfill({ json: {
        agent_id: 'codey', cli: 'codex', cli_session_id: 'native-b',
        conversation_id: body.start_new ? 'fresh' : 'canonical-b', status: 'resumed',
        messages: [], folder: '/projects/b',
      } })
    }
    if (url.pathname.startsWith('/v1/cli-sessions')) {
      return route.fulfill({ json: { sessions, cli: 'codex', can_list: true, recent: [] } })
    }
    if (url.pathname === '/team_rosters.json' || url.pathname.startsWith('/v1/team-rosters')) {
      return route.fulfill({ json: { teams: [{
        id: 'studio', name: 'Studio', chief_of_staff_id: 'lead',
        members: [{ id: 'lead', name: 'Morgan' }, { id: 'review', name: 'Riley' }, { id: 'ops', name: 'Alex' }],
      }] } })
    }
    if (url.pathname === '/health') return route.fulfill({ json: { status: 'ok' } })
    return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
  })
  await page.context().routeWebSocket('**/*', (socket) => {
    socket.onMessage((frame) => {
      const value = JSON.parse(String(frame))
      if (value.kind === 'chat.send') sends.push(value)
    })
  })
  return { selects, sends }
}

for (const width of [320, 390, 1280, 1440, 1920]) {
  test('uses one composer and opens only the selected session at ' + width, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: 844 })
    const { selects, sends } = await fixture(page, baseURL!)
    await page.goto('/chat?blueprint=codey&session=canonical-a')
    const composer = page.getByRole('textbox', { name: 'Chat message' })
    await composer.fill('Keep my draft')
    await page.getByRole('button', {name:'Expand agent panel'}).click()
    const dock = page.getByRole('group', {name:'Agent tools'})
    await expect(dock.getByText('Settings')).toBeVisible()
    await expect(dock.getByText(/^(Sessions|Tasks|Inbox)$/)).toHaveCount(0)
    await page.getByRole('button', {name:'Collapse agent panel'}).click()
    await expect(page.getByTestId('os-cli-session-switcher')).toBeVisible()
    await page.getByTestId('os-cli-session-switcher').click()
    const picker = page.getByTestId('os-cli-session-picker')
    await picker.getByTestId('cli-session-filter').fill('native-b')
    const selected = picker.locator('[data-session-id="native-b"]')
    await expect(selected).toBeVisible()
    await expect(picker.locator('[data-session-id="native-a"]')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('navbar-history.png') })
    await expect(composer).toHaveValue('Keep my draft')
    expect(selects).toEqual([])
    await selected.click()
    await expect(page).toHaveURL(/session=canonical-b/)
    expect(selects).toEqual([expect.objectContaining({ session_id: 'native-b', from_conversation_id: 'canonical-a', start_new: false, folder: '/projects/b' })])
    await expect(composer).toBeVisible()
    await expect(composer).toHaveCount(1)
    expect(sends).toEqual([])
  })

  test('inspects a teammate without redirecting the draft at ' + width, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: 844 })
    const { selects, sends } = await fixture(page, baseURL!)
    await page.goto('/chat?team=studio&session=lead')
    const composer = page.getByRole('textbox', { name: 'Chat message' })
    await composer.fill('For Morgan')
    await page.getByRole('group', { name: 'Chat views' }).getByText('Team').click()
    const team = page.getByRole('complementary', { name: 'Team workbench' })
    await team.getByText('Riley').click()
    await expect(team.getByText('Chief of Staff')).toBeVisible()
    await expect(team.getByText(/Sending to/)).toContainText('Morgan')
    await expect(team.getByText('Task history')).toBeVisible()
    await expect(team.getByRole('status', { name: 'Message recipient' })).toContainText('Morgan')
    await expect(team.getByRole('heading', { name: 'Inspecting Riley' })).toBeVisible()
    const roster = team.getByRole('group', { name: 'Inspect workers' })
    const workers = roster.getByRole('button')
    await expect(workers).toHaveCount(3)
    await expect(workers.nth(1)).toHaveAttribute('aria-pressed', 'true')
    if (width === 390 || width === 1440) {
      const tops = await workers.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
      expect(new Set(tops).size).toBe(1)
    }
    if (width < 600) {
      const nav = await page.getByRole('group', { name: 'Chat views' }).boundingBox()
      const pane = await team.boundingBox()
      expect(pane!.y).toBeCloseTo(nav!.y + nav!.height, 0)
    }
    expect(await roster.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    async function expectTeamAboveChat() {
      const band = await team.boundingBox()
      const chat = await page.locator('.os-view-thread').boundingBox()
      expect(band!.x).toBeCloseTo(chat!.x, 0)
      expect(band!.width).toBeCloseTo(chat!.width, 0)
      expect(band!.y + band!.height).toBeCloseTo(chat!.y, 0)
      expect(chat!.height).toBeGreaterThan(band!.height)
      const rail = page.getByTestId('os-agent-rail')
      if (await rail.isVisible()) {
        const box = await rail.boundingBox()
        expect(box!.width + chat!.width).toBeCloseTo(width, 0)
      }
    }
    if (width >= 1024) await expectTeamAboveChat()
    await page.screenshot({ path: info.outputPath('team.png') })
    const infoToggle = page.getByRole('button', { name: 'Conversation details' })
    await infoToggle.click()
    const details = page.getByRole('region', { name: 'Conversation details' })
    await expect(details).toBeInViewport()
    await expect(page.locator('.os-pane-right:visible')).toHaveCount(0)
    if (width < 600) {
      await expect(team).toBeHidden()
      await expect(composer).toBeHidden()
    } else {
      await expect(team.getByRole('region', { name: 'Conversation details' })).toBeVisible()
      await expect(composer).toBeVisible()
      await expect(team.getByText('Task history')).toBeInViewport()
      await expectTeamAboveChat()
    }
    await page.screenshot({ path: info.outputPath('team-details.png') })
    if (width < 600) await details.getByRole('button').click()
    else await page.keyboard.press('Escape')
    await expect(infoToggle).toBeFocused()
    await expect(details).toHaveCount(0)
    await expect(workers.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(team.getByRole('status', { name: 'Message recipient' })).toContainText('Morgan')
    await team.getByText('Draft update request').click()
    await expect(composer).toHaveValue('For Morgan')
    await expect(page).toHaveURL(/session=lead/)
    expect(selects).toEqual([])
    expect(sends).toEqual([])
  })
}

test('Team preserves the latest reply and a scrolled reading position', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { sends } = await fixture(page, baseURL!, Array.from({ length: 24 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'Release check ' + i,
  })))
  await page.goto('/chat?team=studio&session=lead')
  const transcript = page.locator('.os-chat-transcript')
  await expect(transcript.getByText('Release check 23')).toBeVisible()
  const gap = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await transcript.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect.poll(gap).toBeLessThan(2)
  await page.getByRole('group', { name: 'Chat views' }).getByText('Team').click()
  const team = page.getByRole('complementary', { name: 'Team workbench' })
  await team.getByText('Riley').click()
  await expect.poll(gap).toBeLessThan(2)
  await transcript.evaluate(el => { el.scrollTop = 60 })
  await expect.poll(gap).toBeGreaterThan(100)
  await page.getByRole('button', { name: 'Conversation details' }).click()
  await expect(team.getByRole('region', { name: 'Conversation details' })).toBeVisible()
  await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBeCloseTo(60, 0)
  expect(sends).toEqual([])
})
