/**
 * Vite/Playwright harness for #2236 visual proof.
 *
 * Unique route: `/__proof__/image-stack-2236?theme=dark|light&view=stack|gallery`
 *
 * Renders the real `ChatMessageBubble` with four synthetic fixture images so
 * screenshots show the product stack + lucide gallery chrome — not preview.html.
 */
import { useEffect, useMemo, useState } from 'react'
import { ToastProvider } from '../components/DaisyUI'
import { ChatMessageBubble } from '../components/ChatMessageBubble'

export const IMAGE_STACK_PROOF_2236_PATH = '/__proof__/image-stack-2236'

type ProofTheme = 'dark' | 'light'
type ProofView = 'stack' | 'gallery'

const SYNTH = [
  { src: '/__proof__/2236/synth-red.png', alt: 'synth red' },
  { src: '/__proof__/2236/synth-blue.png', alt: 'synth blue' },
  { src: '/__proof__/2236/synth-green.png', alt: 'synth green' },
  { src: '/__proof__/2236/synth-amber.png', alt: 'synth amber' },
]

function readTheme(): ProofTheme {
  return new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
}

function readView(): ProofView {
  return new URLSearchParams(window.location.search).get('view') === 'gallery' ? 'gallery' : 'stack'
}

function markdownForImages(): string {
  return [
    'Four synthetic fixtures for the image stack proof (not real photos):',
    '',
    ...SYNTH.map((item) => `![${item.alt}](${item.src})`),
  ].join('\n\n')
}

function ProofAddressBar({ href }: { href: string }) {
  return (
    <header
      data-testid="proof-chrome-2236"
      className="border-b border-base-300 bg-base-200 px-3 py-2"
    >
      <div className="mb-1 text-xs font-medium text-base-content/70">
        Operating Swarm — Issue #2236 — chat multi-image stack
      </div>
      <div
        className="flex items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-1.5"
        data-testid="proof-url-bar-2236"
        aria-label="Proof URL bar"
      >
        <span className="flex gap-1" aria-hidden="true">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-error/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning/70" />
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-success/70" />
        </span>
        <span className="truncate font-mono text-xs" data-testid="proof-url-2236">
          {href}
        </span>
      </div>
    </header>
  )
}

export function ImageStackProof2236() {
  const theme = useMemo(() => readTheme(), [])
  const view = useMemo(() => readView(), [])
  const [href, setHref] = useState(() =>
    typeof window === 'undefined' ? IMAGE_STACK_PROOF_2236_PATH : window.location.href,
  )

  useEffect(() => {
    const previous = document.documentElement.dataset.theme
    document.documentElement.dataset.theme = theme
    document.documentElement.style.colorScheme = theme
    setHref(window.location.href)
    document.title = `Operating Swarm — #2236 ${theme} ${view} — ${IMAGE_STACK_PROOF_2236_PATH}`
    return () => {
      if (previous) document.documentElement.dataset.theme = previous
      else delete document.documentElement.dataset.theme
    }
  }, [theme, view])

  const caption =
    view === 'gallery'
      ? 'Open gallery on a real ChatMessageBubble — lucide prev/next, position, alt, close'
      : 'Compact image stack on a real ChatMessageBubble — offset layers + count badge'

  return (
    <ToastProvider>
      <div
        className="os-app-viewport-min bg-base-100 text-base-content"
        data-testid="image-stack-2236-proof"
        data-theme={theme}
        data-proof-view={view}
      >
        <ProofAddressBar href={href} />
        <p className="px-3 py-2 text-sm" data-testid="proof-caption-2236">
          {caption}
        </p>
        <main className="mx-auto max-w-xl px-4 py-3" data-testid="proof-chat-2236">
          <div className="flex justify-start gap-3" data-testid="proof-row-2236">
            <div
              className="mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/20 text-xs font-semibold text-primary"
              aria-hidden="true"
            >
              V
            </div>
            <div className="min-w-0 flex-1">
              <div className="mb-1 text-xs font-medium text-base-content/70">Vision</div>
              <ChatMessageBubble
                role="assistant"
                agentName="Vision"
                text={markdownForImages()}
                streaming={false}
                editing={false}
                onCancelEdit={() => undefined}
                onSaveEdit={() => undefined}
                theme="speech"
              />
            </div>
          </div>
        </main>
      </div>
    </ToastProvider>
  )
}

export default ImageStackProof2236
