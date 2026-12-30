import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { installMockInference, MOCK_FAST_REPLY } from './helpers/mockInference'

async function fixture(page: Page, kind: 'paperclip' | 'sessions' | 'api', unavailable = false) {
  const remote = {
    id: kind, kind, title: 'Paperclip integration fixture (example instance with a long name)', configured: true, enabled: true, agents: [],
    capabilities: { agents: kind === 'paperclip', tasks: kind === 'paperclip', sessions: kind === 'sessions', send: true },
  }
  const submissions: unknown[] = []
  const task = { id: 'paperclip:issue:fixture', title: 'Review project brief', source: 'paperclip',
    status: 'blocked', assignee: 'Editor', origin: 'Design', attention: true }
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/chat' || path.startsWith('/assets/')) return route.continue()
    return route.fulfill({ json: {} })
  })
  await installMockInference(page, { delayMs: 0, reply: MOCK_FAST_REPLY })
  // A production fixture must model the exact built bytes, not bypass the
  // dispatch guard. A mismatched revision or payload must still block writes.
  const stampBytes = readFileSync('dist/oswarm-build.json')
  const stamp = JSON.parse(stampBytes.toString())
  const index = readFileSync('dist/index.html', 'utf8')
  const assets = [...new Set([...index.matchAll(/assets\/[\w.-]+\.(?:js|css)/g)].map(m => m[0]))]
  await page.route('**/v1/system/build/', route => route.fulfill({json:{
    source_revision: stamp.revision, frontend: {assets, index_sha256: stamp.index},
    manifest: {source_revision_full: stamp.revision,
      dist: {status:'compatible', payload:stamp.payload, sha256:createHash('sha256').update(stampBytes).digest('hex'), files:stamp.files}}
  }}))

  await page.route('**/v1/remotes/**', route => route.fulfill({
    json: { configured: [remote], data: [remote], kinds: [] },
  }))
  await page.route('**/chat/thread/**', route => route.fulfill({json: {
    agent_id: 'remote:' + kind, kind: 'remote', conversation_id: new URL(route.request().url()).searchParams.get('conversation_id'),
    messages: kind === 'api' ? [{role:'status', kind:'subagent_lifecycle', content:JSON.stringify({
      type:'subagent_lifecycle', phase:'finished', ids:['writer','critic'], names:['Writer','Critic'],
      children:[{id:'writer',name:'Writer',result:'Draft prepared'},{id:'critic',name:'Critic',result:'Reviewed'}]
    })}] : [{role: 'user', content: 'Prior local request'}], summaries: [],
  }}))
  await page.route('**/v1/avatar-work/**', route => {
    const request = route.request()
    const params = new URL(request.url()).searchParams
    if (unavailable) return route.fulfill({status: 503, json: {detail: 'Unavailable'}})
    if (params.get('view') === 'history' && request.method() === 'GET') {
      const conversation = params.get('conversation')
      return route.fulfill({json: conversation
        ? {conversation, messages: [{role: 'user', text: 'Saved fixture request'}], older: false}
        : {history: [{id: 'saved-fixture', title: 'Saved fixture conversation', updated: '2026-12-28T12:00:00Z'}], older: false}})
    }
    if (request.method() === 'POST') {
      submissions.push(request.postDataJSON())
      return route.fulfill({json: {receipt: {task_ref: 'paperclip:issue:new'}}})
    }
    if (new URL(request.url()).searchParams.has('ref')) {
      return route.fulfill({json: {task: {...task, runs: [{run_id: 'proof', status: 'waiting'}]}}})
    }
    return route.fulfill({json: {scope: kind === 'api' ? 'Swarm' : 'Company', canCreate: true, observed: '2026-12-28T12:00:00Z',
      receipts: [{ref: 'paperclip:issue:old', status: 'backlog', received: '2026-12-27T10:30:00Z'}],
      tasks: kind === 'api' ? [{...task, origin: params.get('conversation'), id: 'job:fixture', source: 'Swarm job', title: 'Native job', status: 'running', assignee: 'OS Bot', attention: false}]
        : [task, {...task, id: 'paperclip:issue:other', title: 'Build palette', status: 'backlog', attention: false}]}})
  })
  await page.goto(kind === 'api' ? '/chat' : '/chat?remote=' + kind)
  return submissions
}

for (const width of [1440, 390]) {
  test('task-only board and read-only receipt at ' + width, async ({page}, info) => {
    await page.setViewportSize({width, height: 900})
    const submissions = await fixture(page, 'paperclip')
    const board = page.getByRole('region', {name: 'Avatar work'})
    await expect(board.getByRole('button', {name: 'Chat', exact: true})).toHaveCount(0)
    await expect(page.locator('[data-pane="main"] textarea')).toHaveCount(0)
    await expect(board.getByText('Build palette')).toBeVisible()
    await expect(page.getByRole('button', {name: /Add agents/})).toHaveCount(0)
    const identity = page.locator('[data-task-seat="true"] .os-task-seat-name')
    await expect(identity).toHaveCSS('text-overflow', 'ellipsis')
    await expect(identity).toHaveCSS('display', 'block')
    if (width === 390) expect(await identity.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await page.screenshot({path: info.outputPath('fixture-paperclip-board-' + width + '.png')})
    await page.getByRole('button', {name:'Expand agent panel'}).click()
    const panel = page.getByRole('complementary', {name:'Agent panel'})
    await expect(panel.getByRole('button', {name:'Settings', exact:true})).toBeInViewport()
    await expect(panel.getByLabel('Provider connection')).toBeVisible()
    await expect(panel.getByText(/Task provider, no conversations/)).toBeVisible()
    await expect(panel.getByRole('button', {name:/Copy Conversation ID|Computer control|Activity/i})).toHaveCount(0)
    await expect(panel.getByText(/Desktop Pool/)).toHaveCount(0)
    await expect(panel.getByRole('combobox', {name:'Remote provider'})).toHaveCount(0)
    await page.screenshot({path: info.outputPath('fixture-paperclip-settings-' + width + '.png')})
    await page.getByRole('button', {name:'Collapse agent panel'}).click()
    await board.getByRole('button', {name:'Inbox'}).click()
    await expect(board.getByText('Build palette')).toHaveCount(0)
    await board.getByText('Review project brief').click()
    await expect(board.getByText(/Run proof/)).toBeVisible()
    await expect(board.getByText('No result recorded.')).toBeVisible()
    await page.screenshot({path: info.outputPath('fixture-paperclip-' + width + '.png')})
    await board.getByText('Back to list').click()
    await board.getByRole('button', {name:'Tasks'}).click()
    await board.getByText(/Saved history/).click()
    await board.getByRole('button', {name: /Saved fixture conversation/}).click()
    await expect(board.getByText(/Saved fixture request/)).toBeVisible()
    await expect(page.getByRole('button', {name:'Clear local chat'})).toHaveCount(0)
    await expect(board.getByText(/paperclip:issue:old/)).toBeVisible()
    expect(submissions).toHaveLength(0)
    await board.getByRole('button', {name:'New task'}).click()
    await board.getByLabel('Task description').fill('Prepare draft')
    await board.getByText('Review task').click()
    expect(submissions).toHaveLength(0)
    await board.getByText('Submit task').click()
    await expect(board.getByText(/Accepted · paperclip:issue:new/)).toBeVisible()
    expect(submissions).toEqual([{input:'Prepare draft', target:'', request_id:expect.any(String)}])
  })
}
test('source failure cannot look like an empty board', async ({page}) => {
  await fixture(page, 'paperclip', true)
  await expect(page.getByText(/Work unavailable/)).toBeVisible()
  await expect(page.getByText('No tasks for this avatar.')).toHaveCount(0)
})
test('session-only providers have no task or inbox option', async ({page}) => {
  await fixture(page, 'sessions')
  await page.getByRole('button', {name:'Expand agent panel'}).click()
  await expect(page.getByRole('group',{name:'Agent tools'}).getByText('Sessions')).toHaveCount(0)
  await expect(page.getByRole('group',{name:'Agent tools'}).getByText('Settings')).toBeVisible()
  await expect(page.getByRole('button',{name:/^(Inbox|Tasks|Team)$/})).toHaveCount(0)
})
test('API avatar projects native work separately from attention', async ({page}, info) => {
  await fixture(page, 'api')
  await page.getByRole('button', {name:'Expand agent panel'}).click()
  await page.getByRole('button',{name:'Tasks',exact:true}).first().click()
  await expect(page.getByText('Native job')).toBeVisible()
  await expect(page.getByRole('group',{name:'Agent tools'}).getByText('Sessions')).toHaveCount(0)
  const work = page.getByRole('region', {name:'Avatar work'})
  await expect(work.getByRole('button',{name:/^Critic /})).toBeVisible()
  await work.getByRole('button',{name:/^Writer /}).click()
  await expect(work.getByText('Draft prepared')).toBeVisible()
  await work.getByText('Back to list').click()
  await page.screenshot({path:info.outputPath('fixture-api.png')})
  await page.getByRole('button',{name:'Inbox',exact:true}).first().click()
  await expect(page.getByText('Nothing needs your attention.')).toBeVisible()
})

test('a lost submission response does not replay on refresh', async ({page}) => {
  await fixture(page, 'paperclip')
  const board = page.getByRole('region', {name:'Avatar work'})
  await expect(board.getByText('Review project brief')).toBeVisible()
  let writes = 0
  await page.route('**/v1/avatar-work/**', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    writes++
    return route.abort()
  })
  await board.getByRole('button', {name:'New task'}).click()
  await board.getByLabel('Task description').fill('Keep the intent')
  await board.getByText('Review task').click()
  await board.getByText('Submit task').click()
  await expect(board.getByText(/Outcome unknown/)).toBeVisible()
  await board.getByText('Close').click()
  await board.getByText('Refresh').click()
  await expect(board.getByText('Review project brief')).toBeVisible()
  expect(writes).toBe(1)
})

test('reviewed cancellation names the exact remote execution', async ({page}) => {
  const submissions = await fixture(page, 'paperclip')
  const board = page.getByRole('region', {name:'Avatar work'})
  await expect(board.getByText('Review project brief')).toBeVisible()
  const writes: unknown[] = []
  await page.route('**/v1/avatar-work/**', route => {
    const req = route.request()
    const ref = new URL(req.url()).searchParams.get('ref')
    if (req.method() === 'POST') {
      writes.push(req.postDataJSON())
      return route.fulfill({json:{requested:true, run:'executing'}})
    }
    if (!ref) return route.fallback()
    return route.fulfill({json:{task:{id:ref, status:'in_progress', title:'Review project brief',
      source:'paperclip', assignee:'Editor', origin:'Design', activeRun:'executing'}}})
  })
  await board.getByText('Review project brief').click()
  await board.getByText('Cancel run executing').click()
  expect(writes).toHaveLength(0)
  await board.getByText('Confirm cancellation').click()
  await expect(board.getByText(/Cancellation requested/)).toBeVisible()
  expect(writes).toEqual([{action:'cancel', ref:'paperclip:issue:fixture', run:'executing'}])
  expect(submissions).toHaveLength(0)
})
