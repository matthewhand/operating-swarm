import { createKernel, MemoryFs, type DisplayFrame, type KernelHandle } from 'unkernel/web'
import kernelUrl from 'unkernel/unkernel.wasm?url'

const ramMib = 128
const width = 640
const height = 480

let kernel: KernelHandle | undefined

// The base image has no network device or writable host mounts. Its built-in
// virtual console transport is only used here for fixed fixture operations.
const smoke = [
  'set -eu',
  'test "$(ls /sys/class/net)" = lo',
  'if (printf x > /fixtures/machine.txt) 2>/dev/null; then exit 1; fi',
  'count=0',
  'if test -f /tmp/browser-computer-count; then read -r count < /tmp/browser-computer-count; fi',
  'count=$((count+1))',
  'echo "$count" > /tmp/browser-computer-count',
  'printf "kernel="; uname -s',
  'printf "fixture="; cat /fixtures/machine.txt',
  'printf "scratch run=%s\\n" "$count"',
  'printf "Synthetic diagnostic (stderr)\\n" >&2',
].join('\n')

async function paint(vm: KernelHandle, active: boolean): Promise<DisplayFrame> {
  // The guest owns the framebuffer. Send a synthetic test pattern to a guest
  // process and sample /dev/fb0 through the SDK while the process holds it open.
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      const stripe = Math.floor(x / 80) % 2 === 0
      const center = y > 185 && y < 295 && x > 155 && x < 485
      pixels[offset] = center ? 155 : stripe ? 74 : 54
      pixels[offset + 1] = active ? (center ? 220 : 112) : stripe ? 57 : 39
      pixels[offset + 2] = active ? 25 : center ? 90 : 27
      pixels[offset + 3] = 255
    }
  }
  const abort = new AbortController()
  const painting = vm.exec('sh', ['-c', 'exec 3>/dev/fb0; cat >&3; sleep 1'], {
    input: pixels,
    signal: abort.signal,
  })
  // Attach a handler immediately while observing the device in parallel.
  void painting.catch(() => undefined)
  try {
    for (let i = 0; i < 35; i++) {
      const frame = await vm.readFrame()
      if (frame && frame.data[2] === 74 && frame.data[1] === (active ? 112 : 57)) return frame
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    throw new Error('Guest framebuffer did not update.')
  } finally {
    abort.abort()
    await painting.catch(() => undefined)
  }
}

function summarizeFrame({ width, height, data }: DisplayFrame): string {
  const shades = ' .:-=+*#%@'
  return Array.from({ length: 16 }, (_, y) =>
    Array.from({ length: 24 }, (_, x) => {
      const offset = (Math.floor((y + 0.5) * height / 16) * width + Math.floor((x + 0.5) * width / 24)) * 4
      const level = (data[offset] * 0.2126 + data[offset + 1] * 0.7152 + data[offset + 2] * 0.0722) / 255
      return shades[Math.round(level * (shades.length - 1))]
    }).join(''),
  ).join('\n')
}

async function boot() {
  const vm = await createKernel({
    kernel: new URL(kernelUrl, self.location.href),
    memoryMiB: ramMib,
    cpus: 1,
    display: { width, height },
  })
  kernel = vm
  if (vm.memoryMiB !== ramMib) throw new Error('Guest RAM limit was not established.')
  const fixture = new MemoryFs()
  fixture.writeFile('/machine.txt', 'synthetic-browser-computer\n')
  await vm.mount('/fixtures', fixture, { readOnly: true })
  const result = await vm.exec('uname', ['-srm'], { maxBuffer: 4096 })
  if (result.exitCode !== 0 || !result.stdout.startsWith('Linux ')) throw new Error('The Linux guest failed to boot.')
  const frame = await paint(vm, false)
  self.postMessage({ type: 'ready', terminal: result.stdout, frame })
}

let running = false
self.addEventListener('message', async (event: MessageEvent) => {
  if (running) return
  try {
    const message = event.data
    if (message.type === 'boot' && !kernel && !running) {
      running = true
      await boot()
    } else if (message.type === 'smoke' && kernel && !running && typeof message.request === 'string') {
      running = true
      const result = await kernel.exec('sh', ['-c', smoke], { maxBuffer: 4096 })
      const frame = await paint(kernel, true)
      self.postMessage({
        type: 'result', request: message.request, stdout: result.stdout, stderr: result.stderr,
        exit_code: result.exitCode ?? -1, frame, screen: summarizeFrame(frame),
      })
    } else {
      return
    }
  } catch {
    self.postMessage({ type: 'failed' })
  } finally {
    running = false
  }
})
