const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const output = process.env.SWARM_BROWSER_COMPUTER_CAPTURE_DIR
const fixtureUrl = new URL(process.env.SWARM_BROWSER_COMPUTER_URL)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(fixtureUrl.hostname), 'Use a loopback fixture')
const origin = fixtureUrl.origin
const username = process.env.SWARM_BROWSER_COMPUTER_USER
const password = process.env.SWARM_BROWSER_COMPUTER_PASSWORD
assert.ok(output && username && password, 'Use an isolated authenticated fixture and capture directory')
fs.mkdirSync(output, { recursive: true })
const seatA = 'chatbot'
const seatB = 'api_agent'
const evidence = {}

;(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] })
  try {
    const guestContext = await browser.newContext()
    try {
      const signedOut = await guestContext.newPage()
      await signedOut.goto(origin + '/login/')
      const allowed = await signedOut.evaluate(() => new Promise((resolve, reject) => {
        const url = new URL('/ws/browser-computer/', location.href)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        const socket = new WebSocket(url)
        const timeout = setTimeout(() => reject(new Error('No handshake result')), 4000)
        socket.onopen = () => { clearTimeout(timeout); resolve(true); socket.close() }
        socket.onclose = () => { clearTimeout(timeout); resolve(false) }
      }))
      assert.equal(allowed,false)
      evidence.signedOutRejected = true
    } finally {
      await guestContext.close()
    }
    const context = await browser.newContext({ viewport: {width: 1240, height: 960}, colorScheme: 'dark' })
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
    const page = await context.newPage()
    const errors = []
    const sockets = []
    let dropSeat
    let dropped
    let staleResult
    await context.routeWebSocket('**/ws/browser-computer/', client => {
      const server = client.connectToServer()
      const socket = { client, server, closed: false }
      sockets.push(socket)
      client.onMessage(body => {
        const message = JSON.parse(body)
        if (message.type === 'attach') socket.agent = message.agent
        if (message.type === 'result') {
          socket.screen = message.screen
          if (socket.agent === dropSeat) {
            dropped = socket
            dropSeat = undefined
            socket.withheldResult = body
            socket.dropAt = performance.now()
          }
        }
        if (socket !== dropped) server.send(body)
      })
      server.onMessage(body => {
        const message = JSON.parse(body)
        if (message.type === 'attached') socket.lease = message.lease
        if (message.type === 'smoke') {
          socket.commands = (socket.commands || 0) + 1
          if (staleResult) {
            const delayed = JSON.parse(staleResult)
            assert.notEqual(delayed.request, message.request)
            server.send(JSON.stringify({...delayed, lease:message.lease}))
            socket.staleRequest = delayed.request
            staleResult = undefined
          }
        }
        if (message.type === 'completed') assert.notEqual(message.request, socket.staleRequest)
        if (socket !== dropped) client.send(body)
      })
      server.onClose((code, reason) => {
        socket.closed = true
        socket.closeAt = performance.now()
        if (socket !== dropped) client.close({code,reason})
      })
    })
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => {
      if (m.type() === 'error' && /worker|wasm|unkernel/i.test(m.text())) console.log(m.text())
    })
    page.on('worker', w => console.log('worker started', new URL(w.url()).pathname))
    await page.addInitScript(() => localStorage.setItem('swarm_theme', 'dark'))
    let r = await page.goto(origin + '/login/?next=' + encodeURIComponent('/chat?blueprint=' + seatA))
    assert.equal(r.status(),200)
    assert.match(r.headers()['content-security-policy'], /script-src 'self'/)
    await page.locator('input[name=username]').fill(username)
    await page.locator('input[name=password]').fill(password)
    await Promise.all([page.waitForURL('**/chat?blueprint=' + seatA), page.getByRole('button', {name:'Sign in',exact:true}).click()])
    const pane = page.getByRole('dialog',{name:'Computer control'})
    const guest = pane.getByRole('region',{name:'Browser computer'})
    const status = guest.getByTestId('browser-computer-status')
    const terminal = guest.getByLabel('Guest terminal')
    const canvas = guest.getByRole('img',{name:'Linux guest display'})
    const statusText = match => page.waitForFunction(pattern =>
      new RegExp(pattern).test(document.querySelector('[data-testid="browser-computer-status"]')?.textContent || ''), match, {timeout:22000})
    const open = async () => {
      await page.getByRole('button',{name:'Computer control',exact:true}).last().click({timeout:12000})
      await guest.waitFor({state:'visible',timeout:10000})
    }
    const select = async id => {
      await leavePane()
      if (id === seatA) {
        await page.goBack()
      } else {
        const link = page.getByTestId('os-agent-rail').locator('a[data-agent-id="' + id + '"]:not([data-chat-row])').first()
        await link.click({timeout:6000})
      }
      await page.waitForURL(url => url.searchParams.get('blueprint') === id)
      await open()
    }
    const attach = async (id, capture) => {
      await guest.getByRole('button',{name:'Share browser computer'}).click()
      assert.match(await guest.textContent(), /128 MiB/)
      assert.match(await guest.textContent(), /2 minutes/)
      if(capture) await guest.screenshot({ path:path.join(output,'browser-computer-attach.png') })
      await guest.getByRole('button',{name:'Start sharing'}).click()
      await statusText('Shared with')
      assert.equal(sockets.at(-1).agent,id)
      assert.ok(sockets.at(-1).lease)
      assert.equal(await pane.getByTestId('computer-source-picker').count(),0)
      const elapsed = +await status.getAttribute('data-startup-ms')
      evidence[id + 'AttachMs'] ??= []
      evidence[id + 'AttachMs'].push(elapsed)
      return sockets.at(-1)
    }
    const leavePane = async () => {
      await page.keyboard.press('Escape')
      await pane.waitFor({state:'hidden', timeout:5000})
    }
    const sendChat = async text => {
      const input = page.getByRole('textbox', {name:'Chat message'})
      await input.fill(text)
      await input.press('Enter')
    }
    const receipts = text => page.getByRole('log', {name:'Conversation'}).getByText(text, {exact:true})
    const agentRun = async (count, captureReply = false) => {
      await leavePane()
      const matches = receipts('Guest tool receipt ' + count + '.')
      const index = await matches.count()
      await sendChat('Run the approved browser computer check.')
      const reply = matches.nth(index)
      await reply.waitFor({state:'visible', timeout:18000})
      if (captureReply) await reply.screenshot({path:path.join(output, 'browser-computer-chat.png')})
      await open()
      assert.match(await terminal.innerText(), new RegExp('scratch run=' + count))
    }
    const frame = () => canvas.evaluate(el => Array.from(el.getContext('2d').getImageData(0,0,1,1).data))
    const run = async count => {
      await guest.getByRole('button',{name:'Run smoke command'}).click()
      await page.waitForFunction(count => {
        const terminal = document.querySelector('[aria-label="Guest terminal"]')
        return terminal?.textContent?.includes('scratch run=' + count)
      }, count, {timeout:16000})
      const text = await terminal.innerText()
      assert.match(text,/stdout[\s\S]*kernel=Linux[\s\S]*fixture=synthetic-browser-computer/)
      assert.match(text,/stderr[\s\S]*Synthetic diagnostic[\s\S]*Exit status: 0/)
    }
    await open()
    const first = await attach(seatA, true)
    const initial = await frame()
    await agentRun(1, true)
    assert.notDeepEqual(await frame(),initial)
    assert.equal(first.screen.split('\n').length,16)
    await guest.screenshot({ path:path.join(output,'browser-computer-shared.png') })
    await select(seatB)
    const second = await attach(seatB)
    assert.notEqual(first.lease,second.lease)
    await agentRun(1)

    // Another seat can use the same recipe. Its chat turn must not acquire
    // either attached computer, even in the same authenticated browser.
    const alternate = await context.newPage()
    let alternateTurn
    alternate.on('websocket', socket => socket.on('framesent', ({payload}) => {
      try {
        const frame = JSON.parse(payload)
        if (frame.kind === 'chat.send' && frame.message) alternateTurn = frame
      } catch { /* Other socket frames are unrelated to this check. */ }
    }))
    const counts = [first.commands, second.commands]
    const edits = await page.evaluate(() => localStorage.getItem('swarm_agent_edits'))
    try {
      await page.evaluate(() => localStorage.setItem('swarm_agent_edits',
        JSON.stringify({api_agent:{blueprintId:'chatbot'}})))
      await alternate.goto(origin + '/chat?blueprint=' + seatB + '&session=fixture-reassigned')
      const composer = alternate.getByRole('textbox', {name:'Chat message'})
      await composer.fill('Run the approved browser computer check.')
      await composer.press('Enter')
      await alternate.getByRole('log', {name:'Conversation'}).getByText('Guest tool receipt disconnected.', {exact:true})
        .waitFor({state:'visible', timeout:18000})
      assert.equal(alternateTurn?.blueprint, seatA)
      assert.equal(alternateTurn.browser_lease, undefined)
      assert.deepEqual([first.commands, second.commands], counts)
      evidence.reassignedSeatIsolated = true
    } finally {
      await page.evaluate(value => value === null ? localStorage.removeItem('swarm_agent_edits')
        : localStorage.setItem('swarm_agent_edits', value), edits)
      await alternate.close()
    }
    await select(seatA)
    await run(2)

    const stopped = performance.now()
    await guest.getByRole('button',{name:'Stop sharing'}).click()
    await statusText('Disconnected')
    evidence.stopMs = Math.round(performance.now()-stopped)
    await guest.screenshot({ path:path.join(output,'browser-computer-disconnected.png') })
    const reopened = await attach(seatA)
    assert.notEqual(reopened.lease,first.lease)
    await run(1)

    reopened.server.send(JSON.stringify({type:'run_smoke',lease:first.lease}))
    await statusText('Disconnected')
    evidence.staleLeaseRejected = true

    const next = await attach(seatA)
    dropSeat = seatA
    await leavePane()
    await sendChat('Run the approved browser computer check.')
    await receipts('Guest tool receipt disconnected.').last().waitFor({state:'visible', timeout:18000})
    assert.ok(next.withheldResult, 'A real worker result must be pending across the dropped connection')
    const silenceStart = next.dropAt
    await open()
    await statusText('Disconnected')
    assert.equal(next,dropped)
    assert.ok(next.closed)
    evidence.silentServerDeadlineMs = Math.round(next.closeAt-silenceStart)
    evidence.silentUiMs = Math.round(performance.now()-silenceStart)
    dropped = undefined
    await guest.getByRole('button', {name:'Show other screen sources'}).click()
    await pane.getByTestId('desktop-pool-screen-pane').waitFor({state:'visible'})
    const fresh = await attach(seatA)
    staleResult = next.withheldResult
    await agentRun(1)
    assert.equal(fresh.staleRequest, JSON.parse(next.withheldResult).request)
    evidence.lateReplyRejected = true
    assert.match(await status.innerText(), /^Shared with /)
    evidence.agentToolBothSeats = true
    evidence.pendingAgentCallRevoked = true
    evidence.manualSourceRecovery = true
    assert.ok(!second.closed)
    await leavePane()
    await sendChat('Check whether ordinary chat is ready.')
    await receipts('Fixture chat is ready.').last().waitFor({state:'visible', timeout:18000})
    evidence.chatContinues = true
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
    for (const {lease} of sockets) if (lease) assert.ok(!stored.includes(lease))
    evidence.leaseAbsentFromBrowserStorage = true

    const t = performance.now()
    await page.close()
    const end = performance.now()+5000
    while (!sockets.at(-1).closed || !second.closed) {
      if (performance.now()>end) throw new Error('Tab close did not release both leases')
      await new Promise(r=>setTimeout(r,25))
    }
    evidence.tabCloseMs = Math.round(performance.now()-t)
    evidence.passed = true
    assert.deepEqual(errors,[])
    console.log(JSON.stringify(evidence,null,2))
    fs.writeFileSync(path.join(output,'browser-evidence.json'),JSON.stringify(evidence,null,2))
  } finally { await browser.close() }
})().catch(error=>{ console.error(error); process.exitCode=1 })
