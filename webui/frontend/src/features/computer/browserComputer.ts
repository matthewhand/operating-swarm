import { useSyncExternalStore } from 'react'

type Frame = { width: number; height: number; data: Uint8ClampedArray }
export type BrowserComputerSnapshot = {
  phase: 'starting' | 'shared' | 'disconnected'
  frame?: Frame
  terminal: string
  running: boolean
  startupMs?: number
}

export const BROWSER_COMPUTER_RAM_MIB = 128
export const BROWSER_COMPUTER_IDLE_SECONDS = 120
const sessions = new Map<string, GuestShare>()
const listeners = new Set<() => void>()
const notify = () => listeners.forEach(listener => listener())

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useBrowserComputer(agentId: string) {
  return useSyncExternalStore(subscribe, () => sessions.get(agentId)?.snapshot, () => undefined)
}

class GuestShare {
  snapshot: BrowserComputerSnapshot = { phase: 'starting', terminal: '', running: false }
  private readonly guest = Array.from(crypto.getRandomValues(new Uint8Array(16)), value =>
    value.toString(16).padStart(2, '0')).join('')
  private readonly began = performance.now()
  private worker?: Worker
  private socket?: WebSocket
  private lease?: string
  private timer?: ReturnType<typeof setInterval>
  private seen = performance.now()
  private request?: string
  private pendingResult?: Pick<BrowserComputerSnapshot, "frame" | "terminal">

  constructor(private readonly agentId: string) {}

  get turnLease() {
    return this.snapshot.phase === 'shared' ? this.lease : undefined
  }

  private publish(snapshot: BrowserComputerSnapshot) {
    this.snapshot = snapshot
    notify()
  }

  start() {
    try {
      this.worker = new Worker(new URL('./browserComputer.worker.ts', import.meta.url), { type: 'module' })
      this.worker.onmessage = this.onWorkerMessage
      this.worker.onerror = () => this.stop()
      this.worker.onmessageerror = () => this.stop()
      this.worker.postMessage({ type: 'boot' })
      this.timer = setInterval(() => {
        if (performance.now() - this.seen >= (this.lease ? 7500 : 18000)) this.stop()
        else if (this.lease) this.send('heartbeat')
      }, 2000)
    } catch {
      this.stop()
    }
  }

  private send(type: string, data: object = {}) {
    if (!this.lease || this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify({ type, lease: this.lease, ...data }))
    return true
  }

  private openSocket() {
    const url = new URL('/ws/browser-computer/', location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    this.socket = socket
    socket.onopen = () => socket.send(JSON.stringify({ type: 'attach', agent: this.agentId, guest: this.guest }))
    socket.onclose = () => this.stop()
    socket.onerror = () => this.stop()
    socket.onmessage = (event) => {
      let message
      try { message = JSON.parse(event.data) } catch { this.stop(); return }
      if (!message || this.snapshot.phase === 'disconnected') return
      if (message.type === 'attached' && !this.lease && message.agent === this.agentId
        && message.guest === this.guest && typeof message.lease === 'string') {
        this.lease = message.lease
        this.seen = performance.now()
        this.publish({ ...this.snapshot, phase: 'shared', startupMs: Math.round(this.seen - this.began) })
      } else if (message.lease === this.lease && this.lease) {
        if (message.type === 'heartbeat') this.seen = performance.now()
        if (message.type === 'smoke' && typeof message.request === 'string' && !this.request) {
          this.request = message.request
          this.publish({ ...this.snapshot, running: true })
          this.worker?.postMessage({ type: 'smoke', request: this.request })
        }
        if (message.type === 'completed' && this.pendingResult && message.request === this.request) {
          this.publish({ ...this.snapshot, ...this.pendingResult, running: false })
          this.request = this.pendingResult = undefined
        }
        if (message.type === 'smoke_result' && message.error) {
          this.publish({ ...this.snapshot, running: false, terminal: this.snapshot.terminal + '\n' + message.error })
        }
      }
    }
  }

  private readonly onWorkerMessage = ({ data }: MessageEvent) => {
    if (this.snapshot.phase === 'disconnected') return
    if (data.type === 'ready' && this.snapshot.phase === 'starting' && !this.socket) {
      this.publish({ ...this.snapshot, terminal: data.terminal, frame: data.frame })
      try { this.openSocket() } catch { this.stop() }
    } else if (data.type === 'result' && this.request && data.request === this.request) {
      const { request, stdout, stderr, exit_code, frame, screen } = data
      this.pendingResult = {
        frame, terminal: 'stdout\n' + stdout + '\nstderr\n' + stderr + '\nExit status: ' + exit_code,
      }
      if (!this.send('result', { request, stdout, stderr, exit_code, screen })) {
        this.stop()
      }
    } else if (data.type === 'failed') {
      this.stop()
    }
  }

  run() {
    if (this.snapshot.phase !== 'shared' || this.snapshot.running) return
    if (this.send('run_smoke')) this.publish({ ...this.snapshot, running: true })
    else this.stop()
  }

  stop() {
    if (this.snapshot.phase === 'disconnected') return
    if (this.timer) clearInterval(this.timer)
    this.worker?.terminate()
    this.worker = undefined
    const socket = this.socket
    if (socket) {
      try { this.send('stop') } catch { /* Socket close also revokes the lease. */ }
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null
      socket.close(1000)
      this.socket = undefined
    }
    this.lease = this.request = undefined
    this.pendingResult = undefined
    this.publish({ phase: 'disconnected', terminal: '', running: false })
  }
}

export function startBrowserComputer(agentId: string) {
  if (sessions.get(agentId)?.snapshot.phase === 'shared' || sessions.get(agentId)?.snapshot.phase === 'starting') return
  // Drop old disconnected snapshots to keep navigation memory bounded.
  if (sessions.size >= 24) {
    for (const [id, guest] of sessions) if (guest.snapshot.phase === 'disconnected') sessions.delete(id)
  }
  const guest = new GuestShare(agentId)
  sessions.set(agentId, guest)
  notify()
  guest.start()
}

export function browserComputerTurnLease(visibleSeat: string | null, recipe: string | null) {
  if (!visibleSeat || (recipe && recipe !== visibleSeat)) return undefined
  return sessions.get(visibleSeat)?.turnLease
}

export function leaveDisconnectedBrowserComputer(agentId: string) {
  if (sessions.get(agentId)?.snapshot.phase === 'disconnected') {
    sessions.delete(agentId)
    notify()
  }
}

export function stopBrowserComputer(agentId: string) { sessions.get(agentId)?.stop() }
export function runBrowserComputerSmoke(agentId: string) { sessions.get(agentId)?.run() }

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const guest of sessions.values()) guest.stop()
  })
}
