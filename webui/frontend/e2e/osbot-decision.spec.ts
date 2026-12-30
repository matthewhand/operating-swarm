import { readFileSync } from 'node:fs'
import { expect, test, type WebSocketRoute } from '@playwright/test'

const before = process.env.OSBOT_BEFORE === '1'
const prose = 'What should the team accomplish, and should its members collaborate freely or hand work off in a defined sequence?'
const session = 'osbot-fixture'
const team = 'a'.repeat(32)
const version = '1'.repeat(64)
const fence = (info: string, text: string) => '```' + info + '\n' + text + '\n```'
const ask = (ask: string, choices: string[], type?: string) => fence('question', JSON.stringify({
  ask, choices, id: type ? 'team-setup' : 'same-template', kind: type, other: 'Other',
}))
type Row = { role: string; content: string; reply_link?: {id: string}; decision_status?: {
  state: string; version: string; answer?: string
} }

test.use({ serviceWorkers: 'block', viewport: { width: 520, height: 920 },
  launchOptions: { executablePath: process.env.OS_CHROME_PATH, args: ['--no-sandbox'] } })

test('OS Bot setup, decision lifecycle and code wrap', async ({ page, baseURL }, info) => {
  test.setTimeout(180_000)
  const origin = new URL(baseURL!).origin
  const messages: Row[] = []
  const sends: {message: string; params?: unknown}[] = []
  const writes: string[] = []
  let ws: WebSocketRoute | undefined
  const emit = (data: unknown) => ws?.send(JSON.stringify({kind: 'spa.frame', conversationId: session, data}))
  function output(id: string, content: string, pending = false) {
    messages.push({role: 'assistant', content, reply_link: {id},
      ...(pending ? {decision_status: {state:'pending', version}} : {})})
    emit(`<div id="message-response-${id}" hx-swap-oob="true">${content}</div>`)
    if (pending) emit({type:'decision_attention_changed'})
  }
  await page.context().route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (req.isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: origin + '/' }) })
    if (url.pathname.startsWith('/assets/')) return route.continue()
    if (url.pathname === '/v1/system/build/') {
      const dist = process.env.OSWARM_LAYOUT_DIST || 'dist'
      const stamp = JSON.parse(readFileSync(dist + '/oswarm-build.json', 'utf8'))
      const entry = readFileSync(dist + '/index.html', 'utf8')
      const files = [...entry.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
      return route.fulfill({ json: {
        frontend: { assets: files },
        manifest: { source_revision_full: stamp.revision,
          coherence: { status: 'compatible' },
          dist: { status: 'compatible', payload: stamp.payload, sha256: stamp.payload } },
      } })
    }
    if (url.pathname.startsWith('/chat/thread')) return route.fulfill({json:{
      conversation_id: session, agent_id: 'support', kind:'api', messages, summaries:[],
    }})
    if (url.pathname.startsWith('/chat/decision-attention')) {
      if (req.method() === 'POST') {
        const row = messages.find(item => item.reply_link?.id === req.postDataJSON().question.message)
        if (row?.decision_status?.state !== 'pending') return route.fulfill({status:404})
        row.decision_status.state = 'dismissed'
      }
      return route.fulfill({json:{
        agent_ids: messages.some(row => row.decision_status?.state === 'pending') ? ['support'] : [],
        questions: Object.fromEntries(messages.filter(row => row.decision_status)
          .map(row => [row.reply_link!.id, row.decision_status])),
      }})
    }
    if (url.pathname.startsWith('/v1/blueprints')) return route.fulfill({
      json:{data:[{id:'support',name:'OS Bot',kind:'api',role:'primary'}]},
    })
    if (url.pathname.startsWith('/v1/preferences')) return route.fulfill({
      json:{object:'user_preferences',principal:'user:synthetic',values:{}},
    })
    if (url.pathname.startsWith('/v1/team-rosters') && req.method() !== 'GET') writes.push(req.method())
    if (url.pathname === '/health') return route.fulfill({json:{status:'ok'}})
    return route.fulfill({json:{data:[],configured:[],kinds:[]}})
  })
  await page.context().routeWebSocket('**/*', route => {
    if (new URL(route.url()).pathname !== '/ws/spa/') { void route.close(); return }
    ws = route
    route.onMessage(frame => {
      const value = JSON.parse(String(frame))
      if (value.kind !== 'chat.send') return
      sends.push(value)
      if (value.message === 'Create a team') {
        output('f'.repeat(32), fence('question', prose))
        if (!before) output(team, ask('What should the team accomplish?',
          ['Collaborate freely', 'Sequential handoffs'], 'team_setup'), true)
      }
      const ref = value.params?.decision_answer
      if (ref) {
        const row = messages.find(item => item.reply_link?.id === ref.message)
        if (row?.decision_status?.state === 'pending' && row.decision_status.version === ref.version) {
          row.decision_status = { ...row.decision_status, state: 'answered', answer: value.message }
          messages.push({role:'user',content:value.message})
          emit({type:'remote_history_committed',client_send_id:value.client_send_id})
        }
      }
    })
  })

  await page.goto(`/chat?blueprint=support&session=${session}`)
  await page.getByRole('button', {name:'Create a team', exact:true}).first().click()
  const timeline = page.getByRole('log', {name:'Conversation'})
  await expect(timeline.getByText(prose)).toBeVisible()
  if (before) {
    await expect(timeline.locator('pre')).toContainText(prose)
    await expect(timeline.getByLabel('Copy code')).toHaveCount(1)
    await page.screenshot({path:info.outputPath('before.png')})
    return
  }
  await expect(timeline.locator('pre')).toHaveCount(0)
  const teamCard = page.getByTestId('decision-controls').first()
  await expect(teamCard.getByRole('radio', {name:'Sequential handoffs'})).toBeEnabled()
  await expect(page.getByTestId('rail-needs-input').first()).toBeVisible()
  await page.screenshot({path:info.outputPath('after.png')})
  await teamCard.getByLabel('Team goal').fill('Review onboarding documentation')
  await teamCard.getByRole('radio', {name:'Sequential handoffs'}).check()
  expect(sends).toHaveLength(1)
  await teamCard.getByRole('button', {name:'Continue to roster'}).click()
  await expect(page.getByTestId('team-setup-goal')).toContainText('Review onboarding documentation')
  expect(sends[1].params).toMatchObject({decision_answer:{message:team,version}})
  expect(writes).toEqual([])
  await page.reload()
  await expect(page.getByTestId('decision-controls').first()).toContainText('Answered')
  await expect(page.getByTestId('decision-controls').first().getByRole('radio', {name:'Sequential handoffs'})).toBeDisabled()

  await page.getByRole('button', {name:'Review roster', exact:true}).click()
  await expect(page.getByTestId('team-setup-goal')).toContainText('Review onboarding documentation')
  await page.reload()

  const prior = 'b'.repeat(32)
  output(prior, ask('Which guide?', ['Quickstart', 'Reference']), true)
  await expect(page.getByText('Which guide?', {exact:true})).toBeVisible()
  messages.find(row => row.reply_link?.id === prior)!.decision_status!.state = 'replaced'
  output('c'.repeat(32), ask('Which audience?', ['Beginners', 'Maintainers']), true)
  await expect(page.getByTestId('decision-controls').nth(1)).toContainText('Replaced')
  await page.getByTestId('decision-controls').nth(2).getByRole('button', {name:'Dismiss'}).click()
  await expect(page.getByTestId('decision-controls').nth(2)).toContainText('Dismissed')
  await expect(page.getByTestId('rail-needs-input')).toHaveCount(0)
  output('e'.repeat(32), ask('What is missing?', ['Nothing']), true)
  const custom = page.getByTestId('decision-controls').nth(3)
  await custom.getByRole('radio', {name:'Other'}).check()
  await custom.getByLabel('Custom response').fill('An accessibility review')
  await custom.getByRole('button', {name:'Send answer'}).click()
  await expect(custom).toContainText('Answered · An accessibility review')
  await page.reload()
  await expect(page.getByTestId('decision-controls').nth(1)).toContainText('Replaced')
  await expect(page.getByTestId('decision-controls').nth(2)).toContainText('Dismissed')
  await expect(page.getByTestId('decision-controls').nth(3)).toContainText('An accessibility review')
  output('d'.repeat(32), fence('js', 'const example = "' + 'unbroken_fixture_'.repeat(14) + '";'))
  const code = timeline.locator('pre').last()
  const wrap = code.getByRole('button', {name:'Wrap code'})
  await expect(wrap).toHaveAttribute('aria-pressed','true')
  await expect.poll(() => code.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  await wrap.click()
  await expect(wrap).toHaveAttribute('aria-pressed','false')
  await expect.poll(() => code.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
})
