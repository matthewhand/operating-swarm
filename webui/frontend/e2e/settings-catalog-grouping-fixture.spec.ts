import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

for (const width of [390, 805, 1440]) {
  test('Settings catalogs and grouping at ' + width, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: width === 805 ? 419 : 920 })
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' })
    const origin = new URL(baseURL!).origin
    const stamp = JSON.parse(readFileSync('dist/oswarm-build.json', 'utf8'))
    const assets = [...readFileSync('dist/index.html', 'utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)]
      .map(match => match[1])
    const rows = [
      { id: 'support', name: 'Support', role: 'primary', kind: 'api', rail: true },
      { id: 'ba_eng_tester', name: 'Engineering review', recipe_origin: 'bundled', recipe_id: 'ba_eng_tester',
        workflow: 'handoff', agents: [{ name: 'Implementer', role: 'engineer' }] },
      { id: 'ba-eng-tester', name: 'Engineering review', recipe_origin: 'bundled', recipe_id: 'ba_eng_tester' },
      { id: 'engineering-custom', name: 'Engineering review', recipe_origin: 'custom' },
    ]
    const roles = [
      { name: 'primary', label: 'Primary', mechanism: 'parse', mechanism_detail: 'Coordinates the default seat.' },
      { name: 'gate', label: 'Safety', mechanism: 'intercept' },
      { name: 'support', label: 'Support', mechanism: 'none' },
    ]
    const members = [
      { id: 'lead', name: 'Lead', kind: 'api', role: 'primary', source: 'blueprint:support' },
      { id: 'gate', name: 'Policy check', kind: 'cli', role: 'filter_in', source: 'cli:opencode' },
    ]
    const rosters = [
      { id: 'release', name: 'Release relay', sequential: true, members, chief_of_staff_id: 'lead',
        decision: { signal: 'off', invalid: false, endpoint_configured: false },
        tools: [{ type: 'handoff', from: 'lead', to: 'gate' }, { type: 'as_tool', agent: 'gate' }] },
      { id: 'router', name: 'Router', decision: { signal: 'service', invalid: false, endpoint_configured: true }, members },
    ]
    await page.addInitScript(() => localStorage.setItem('swarm_rail_sections', JSON.stringify({
      sections: [{ id: 'operator', name: 'Operator seats' }],
      membership: { support: 'operator', opencode: 'operator', 'remote:fixture': 'operator', unknown: 'operator' },
    })))
    await page.context().routeWebSocket('**/*', socket => { socket.onMessage(() => {}) })
    await page.context().route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (url.origin !== origin) return route.abort()
      if (req.isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: origin + '/' }) })
      if (path.startsWith('/assets/')) return route.continue()
      if (path === '/v1/system/build/') return route.fulfill({ json: {
        frontend: { assets }, manifest: { source_revision_full: stamp.revision,
          dist: { status: 'compatible', payload: stamp.payload, sha256: stamp.payload } },
      } })
      if (path === '/v1/roles/') return route.fulfill({ json: { data: roles } })
      if (/\/team-rosters\/?$/.test(path)) return route.fulfill({ json: { data: rosters } })
      if (/\/blueprints\/[^/]+\/source\/?$/.test(path)) return route.fulfill({ json: {
        files: [], selected: 'recipe.py', content: 'INPUT = "fixture"', editable: false, origin: 'bundled',
      } })
      if (path === '/v1/blueprints/') return route.fulfill({ json: { data: rows } })
      if (path === '/v1/cli-agents/') return route.fulfill({ json: {
        configured: ['opencode'], rail: [{ id: 'opencode', name: 'OpenCode', kind: 'cli', cli: 'opencode' }],
      } })
      if (path === '/v1/remotes/') return route.fulfill({ json: {
        configured: [{ id: 'fixture', title: 'Fixture remote', kind: 'hermes', configured: true }],
      } })
      if (/prefs|preferences/.test(path)) return route.fulfill({ json: { settings_surface: 'operator' } })
      return route.fulfill({ json: { data: [], configured: [], kinds: [], status: 'ok' } })
    })

    await page.goto('/chat?settings-section=roles')
    const sheet = page.getByRole('dialog', { name: 'Settings' })
    await expect(sheet).toBeVisible()
    const primary = sheet.getByTestId('role-row-primary')
    await expect(primary.getByText('OS Bot')).toBeVisible()
    await expect(primary.getByRole('button', { name: /Detach/ })).toHaveCount(0)
    await expect(sheet.getByRole('radiogroup', { name: 'Role icon' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('synthetic-roles-' + width + '.png') })
    await primary.getByRole('button', { name: 'Change badge icon for Primary' }).click()
    await expect(sheet.getByRole('radiogroup', { name: 'Role icon' })).toHaveCount(1)
    await sheet.getByRole('button', { name: 'Change badge icon for Safety' }).click()
    await expect(primary.getByRole('radiogroup', { name: 'Role icon' })).toHaveCount(0)
    await sheet.getByTestId('create-role-open-btn').click()
    const create = page.getByRole('dialog', { name: 'Create Agent Role' })
    await expect(create.getByTestId('create-role-submit-button')).toBeInViewport()
    await expect(create.getByTestId('create-role-name-input')).toBeVisible()
    await page.screenshot({ path: info.outputPath('synthetic-create-role-' + width + '.png') })
    await create.getByRole('button', { name: 'Cancel', exact: true }).click()

    await page.goto('/chat?settings-section=blueprint')
    const search = sheet.getByRole('searchbox', { name: 'Search blueprints' })
    await search.fill('ba-eng-tester')
    const options = sheet.getByRole('list', { name: 'Blueprint catalog' })
    await expect(options.getByRole('button')).toHaveCount(1)
    await search.fill('engineering review')
    await expect(options.getByRole('button')).toHaveCount(2)
    await options.getByRole('button', { name: /Bundled/ }).click()
    const detail = sheet.getByRole('region', { name: 'Blueprint details' })
    await expect(detail.getByText('The recipe declares handoffs between agents.')).toBeInViewport()
    await expect(detail.getByText('Implementer', { exact: false })).toBeVisible()
    await expect(detail.getByText('INPUT =', { exact: false })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('synthetic-blueprints-' + width + '.png') })
    await detail.getByText('Advanced · Python source').click()
    await expect(detail.getByText(/fixture/)).toBeVisible()
    await options.getByRole('button', { name: /Custom/ }).click()
    await expect(detail.getByText('Workflow is unavailable for this recipe.')).toBeVisible()

    await page.goto('/chat?settings-section=grouping')
    const section = sheet.getByTestId('grouping-section-operator')
    await expect(section.locator('[data-member-id="opencode"]')).toContainText('cli')
    await expect(section.locator('[data-member-id="remote:fixture"]')).toContainText('remote')
    await expect(section.locator('[data-member-id="unknown"]')).toContainText('unknown')
    const group = sheet.getByTestId('grouping-roster-release')
    await expect(group.getByRole('list', { name: 'Relay order for Release relay' }).getByRole('listitem')).toHaveCount(2)
    await expect(group.getByRole('region', { name: 'Configured wiring' }).getByRole('listitem')).toHaveCount(1)
    await expect(group.getByText('Handoff · As tool')).toBeVisible()
    await expect(sheet.getByText('A configured service chooses who answers the group.')).toBeVisible()
    await expect(sheet.getByText('decision: unknown key', { exact: false })).toHaveCount(0)
    await group.scrollIntoViewIfNeeded()
    await expect.poll(() => sheet.locator('.modal-box').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
    await page.screenshot({ path: info.outputPath('synthetic-grouping-' + width + '.png') })
  })
}
