/**
 * Real-component layout proof surface for persona avatar accessories.
 *
 * Why this exists as a module rather than as markup inside a capture script:
 * an earlier revision of the capture harness hand-wrote the accessory SVGs as
 * template strings, so every "measurement" it recorded described the harness's
 * own imitation of the component. That is the blind-by-construction case the
 * repository guidelines warn about — the checker and the checked are the same
 * text. The screenshots it produced looked plausible and proved nothing about
 * `PersonaAvatarAccessories.tsx`.
 *
 * This entry mounts the real components instead:
 *
 *   - `AgentAvatar`, which owns the seat face and hosts the accessory layer;
 *   - `DelegatedActionCard`, the `as_tool` surface;
 *   - `PersonaAvatarThemePicker`, the preference surface, next to history rows
 *     that already carry a recorded snapshot.
 *
 * `scripts/capture-persona-accessories.mjs` builds this entry with the project's
 * React and Tailwind plugins and drives it in Chromium. Everything it asserts is
 * read out of this DOM.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import '../index.css'
import './personaAccessoriesProof.css'
import AgentAvatar, { type AgentAvatarSize } from '../components/AgentAvatar'
import DelegatedActionCard from '../components/DelegatedActionCard'
import PersonaAvatarThemePicker from '../components/PersonaAvatarThemePicker'
import type { PersonaAccessories, PersonaHat } from '../lib/personaAvatars'

const SIZES: AgentAvatarSize[] = ['xs', 'sm', 'md', 'lg', 'xl']

interface Combination {
  label: string
  hat?: PersonaHat
  glasses?: boolean
  monocle?: boolean
}

/** Every hat, both eyewear pieces alone, and the combinations the demo uses. */
const COMBINATIONS: Combination[] = [
  { label: 'Top Hat', hat: 'top_hat' },
  { label: 'Top Hat + Monocle', hat: 'top_hat', monocle: true },
  { label: 'Baseball Cap', hat: 'baseball_cap' },
  { label: 'Baseball Cap + Glasses', hat: 'baseball_cap', glasses: true },
  { label: 'Ribbon Sunhat', hat: 'sunhat' },
  { label: 'Ribbon Sunhat + Glasses', hat: 'sunhat', glasses: true },
  { label: 'Glasses only', glasses: true },
  { label: 'Monocle only', monocle: true },
  { label: 'Real seat (no accessories)' },
]

function accessoriesFor(combo: Combination): PersonaAccessories | null {
  if (!combo.hat && !combo.glasses && !combo.monocle) return null
  return {
    hat: combo.hat ?? null,
    glasses: combo.glasses ?? false,
    monocle: combo.monocle ?? false,
  }
}

function SizeMatrix() {
  return (
    <section data-proof-section="size-matrix">
      <h2>Size and combination matrix</h2>
      <table>
        <thead>
          <tr>
            <th>Combination</th>
            {SIZES.map((size) => (
              <th key={size}>{size}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {COMBINATIONS.map((combo) => (
            <tr key={combo.label} data-proof-row={combo.label}>
              <td className="proof-label">{combo.label}</td>
              {SIZES.map((size) => (
                <td key={size}>
                  {/* The tier label lives on the wrapper, not on the component:
                      `AgentAvatar` does not stamp its own size, so the harness
                      needs the proof surface to say what it asked for. */}
                  <span
                    data-proof-tier={size}
                    data-proof-combo={combo.label}
                    className="proof-cell"
                  >
                    <AgentAvatar
                      agentId="software_dev"
                      alt={combo.label}
                      size={size}
                      persona={
                        combo.label === 'Real seat (no accessories)' ? null : 'Proof Persona'
                      }
                      accessories={accessoriesFor(combo)}
                    />
                  </span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function DelegatedActionSurface() {
  return (
    <section data-proof-section="as-tool">
      <h2>as_tool delegated action</h2>
      <DelegatedActionCard
        showAvatar
        seatId="software_dev"
        action={{
          type: 'as_tool',
          id: 'call_proof_001',
          workerPersona: 'Skeptic',
          workerAgentId: 'software_dev',
          status: 'done',
          input: 'Audit accessory geometry, theme tokens, and motion behaviour.',
          result: 'SYNTHETIC DEMO result — no harness produced this.',
          accessories: { hat: 'sunhat', glasses: true },
        }}
      />
    </section>
  )
}

function RecordedHistoryRows() {
  // Rows that already carry a recorded snapshot, rendered next to a live
  // preference control. Changing the control must not repaint these rows.
  const rows: Array<{ persona: string; accessories: PersonaAccessories }> = [
    { persona: 'Chief of Staff', accessories: { hat: 'top_hat', monocle: true } },
    { persona: 'Engineer', accessories: { hat: 'baseball_cap' } },
  ]
  return (
    <section data-proof-section="recorded-history">
      <h2>Recorded snapshots next to a live preference control</h2>
      <div className="proof-history">
        {rows.map((row) => (
          <div
            key={row.persona}
            className="proof-history-row"
            data-proof-history-persona={row.persona}
            data-proof-history-hat={row.accessories.hat ?? ''}
            data-proof-history-monocle={row.accessories.monocle ? 'true' : 'false'}
          >
            <AgentAvatar
              agentId="software_dev"
              alt={row.persona}
              size="sm"
              persona={row.persona}
              accessories={row.accessories}
            />
            <span>{row.persona}</span>
          </div>
        ))}
        <div className="proof-picker">
          <PersonaAvatarThemePicker agentId="software_dev" persona="Chief of Staff" />
        </div>
      </div>
    </section>
  )
}

function App() {
  return (
    <main className="proof-page">
      <h1>SYNTHETIC proof surface — persona avatar accessories</h1>
      <p className="proof-note">
        Real components, real stylesheet, no server. This proves layout only; it says
        nothing about a harness having run.
      </p>
      <SizeMatrix />
      <DelegatedActionSurface />
      <RecordedHistoryRows />
    </main>
  )
}

const container = document.getElementById('os-persona-proof-root')
if (!container) throw new Error('persona proof: mount point missing')
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)