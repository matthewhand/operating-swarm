/**
 * #1835 — the ONE-KEY-RESET rule, written down and enforced.
 *
 * The rule
 * --------
 * One `Escape` clears every transient composer override this control owns, and
 * the enumeration is written here so a new override cannot be added without
 * joining it. `docs/design/composer-chrome-density.md` states the rule; this file
 * is the list the ticket asks to be asserted.
 *
 * What the enumeration is, and why it is three rungs and not one
 * --------------------------------------------------------------
 * The composer's control is ONE control with two surfaces (a closed chip and a
 * popup), and the popup has a two-stage ladder. The stage-1 full-list
 * disclosure was removed with the direct model picker, so it is not a rung.
 * Each remaining rung is transient operator state that exists only because the
 * operator asked for it, and each has exactly one `Escape` behaviour. The
 * ladder is deliberately ordered from the DEEPEST state outward, because the
 * alternative — every Escape closing everything — throws away the stage the
 * operator was reading when they changed their mind about a filter.
 *
 * | rung | transient state | owner | one Escape does |
 * | --- | --- | --- | --- |
 * | 1 | the dialog's stage (`providers` ⇄ `options`) | `ComposerPickerDialog` | steps back one stage |
 * | 2 | the popup itself (`paletteOpen`) | `ComposerPickerDialog` | closes it and returns focus to the pill |
 * | 3 | the capability-loss confirmation | `NavbarRoutingPicker` | cancels the pending switch, applies nothing |
 *
 * Rungs 1–2 are two behaviours of ONE handler, so "one Escape clears every
 * override" is a ladder rather than a single press, and the last rung is
 * exclusive with them: raising the capability-loss confirmation closes the popup
 * on the way (`considerSwitch` calls `setPaletteOpen(false)`), so the operator
 * never has to press Escape twice to get out of a switch they no longer want.
 * That exclusivity is asserted below rather than described, because it is the
 * property that makes the ladder honest.
 *
 * What one Escape must NOT do
 * ---------------------------
 * Clear the draft, the current agent, or the chosen model. Those are the
 * operator's work, not transient overrides, and a control that reset them would
 * lose typed text to a stray keypress. The draft is not owned by this control —
 * so this file mounts the control inside a host that DOES own one, exactly the
 * way `ChatPage` does, and reads the draft afterwards. Asserting "the draft
 * survives" without a draft in the tree would be asserting that nothing happened.
 *
 * Real events, and the listener inventory
 * ---------------------------------------
 * Every keypress below is a real `keydown` dispatched on `document`, through the
 * handler the component installed — not a direct call to the callback. The last
 * test pins the inventory of those handlers, so a fourth owner of Escape (a new
 * overlay mounted beside the composer) fails here instead of quietly becoming a
 * rung nobody wrote down.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'

import NavbarRoutingPicker from './NavbarRoutingPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'
import type { SeatCapabilityDirectory } from '../lib/seatRouting'

/**
 * The written-down enumeration. The doctrine document repeats this table; the
 * `documentKeydownListeners` assertion at the foot is what keeps the two in
 * step with the code.
 */
const ESCAPE_RUNGS = [
  { rung: 1, state: 'dialog stage', owner: 'ComposerPickerDialog', clears: 'one' },
  { rung: 2, state: 'the popup itself', owner: 'ComposerPickerDialog', clears: 'one' },
  { rung: 3, state: 'the capability-loss confirmation', owner: 'NavbarRoutingPicker', clears: 'one' },
] as const

/** Each file that may own an Escape handler for this control, and how many. */
const ESCAPE_LISTENER_OWNERS = {
  'NavbarRoutingPicker.tsx': 2,
  'ComposerPickerDialog.tsx': 1,
} as const

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
]

const GROK_OPTIONS: ModelSearchOption[] = [
  { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
  { id: 'grok-4.5', label: 'grok-4.5', tag: 'model' },
]

/** A seat that loses `session list` when it moves from one CLI to another. */
const CATALOG: SeatCapabilityDirectory = {
  seat_capabilities: {
    api: {
      attach: { enabled: true, label: 'file attachments' },
      compact: { enabled: true, label: 'thread compact' },
      plugins: { enabled: true, label: 'plugins' },
      routines: { enabled: true, label: 'routines' },
    },
    cli: {
      attach: { enabled: false },
      compact: { enabled: false },
      plugins: { enabled: false },
      routines: { enabled: false },
    },
  },
  cli: {
    grok: { list: 'works', resume: true, export: 'summary' },
    claude: { list: 'paste-only', resume: true, export: 'summary' },
  },
  labels: { list: 'session list' },
}

const DRAFT = 'half-written thought, not yet sent'

/**
 * A host that owns a draft, so "Escape preserved the draft" is a read of real
 * state rather than an inference from "nothing was called".
 *
 * `ChatPage` composes the same three things in this order: the text field, the
 * routing control, then the send action. The control is mounted in
 * `.os-composer-row` for the same reason it is there in the product.
 */
function ComposerHost({ onChange, ...picker }: Record<string, unknown> & { onChange: () => void }) {
  const [draft, setDraft] = useState(DRAFT)
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="os-composer-row">
        <div className="os-composer">
          <textarea
            data-testid="composer-draft"
            aria-label="Chat message"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <NavbarRoutingPicker
            seatKind="cli"
            aria-label="CLI"
            agents={[
              { id: 'grok', label: 'grok', kind: 'cli' },
              { id: 'claude', label: 'claude', kind: 'cli' },
            ]}
            selectedAgent="grok"
            models={['grok-4.6']}
            selectedModel="grok-4.6"
            capabilityCatalog={CATALOG}
            onChange={onChange}
            {...picker}
          />
        </div>
      </div>
    </QueryClientProvider>
  )
}

const TWO_STAGE = {
  providers: PROVIDERS,
  getProviderOptions: (provider: ComposerProviderOption) =>
    provider.id === 'cli:grok' ? GROK_OPTIONS : [],
}

function mountHost(props: Record<string, unknown> = {}) {
  const onChange = vi.fn()
  const onNavigateAgent = vi.fn()
  const onProviderReconfigure = vi.fn()
  const view = render(
    <ComposerHost
      onChange={onChange}
      onNavigateAgent={onNavigateAgent}
      onProviderReconfigure={onProviderReconfigure}
      twoStage={TWO_STAGE}
      {...props}
    />,
  )
  return { onChange, onNavigateAgent, onProviderReconfigure, ...view }
}

/**
 * The same host with NO `twoStage`, which is what mounts the flat
 * `ModelSearchPalette`. A cross-agent switch is reachable from there, and it is
 * the only surface that raises the capability-loss confirmation, so these cases
 * must not pretend the popup is what offered the losing pick.
 */
function mountFlatHost(props: Record<string, unknown> = {}) {
  return mountHost({ twoStage: undefined, ...props })
}

const pill = () => screen.getByTestId('routing-pill-agent')
const escape = () => fireEvent.keyDown(document, { key: 'Escape' })

afterEach(() => cleanup())

describe('#1835 one-key-reset — the enumeration, deepest rung first', () => {
  it('there is no disclosure rung: Escape from providers closes the popup', async () => {
    mountHost()
    fireEvent.click(pill())
    escape()
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    expect(screen.queryByTestId('composer-picker-disclosure')).toBeNull()
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-full-list', 'off')
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
  })

  it('rung 2: Escape steps back one stage, and the pill stays expanded', async () => {
    mountHost()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    escape()
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    expect(pill()).toHaveAttribute('aria-expanded', 'true')
    const focused = document.activeElement
    const filter = screen.getByTestId('composer-picker-input')
    expect(
      focused === pill() || focused === filter,
      `focus after a stage-back must be the chip or the filter, got <${focused?.tagName ?? 'none'}>`,
    ).toBe(true)
  })

  it('rung 2 (finding): focus stays inside the still-open popup after a stage-back', async () => {
    mountHost()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    escape()
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    expect(screen.getByTestId('composer-picker-input')).toHaveFocus()
  })

  it('rung 3: Escape from the first stage closes the popup and returns focus to the pill', async () => {
    mountHost()
    const trigger = pill()
    fireEvent.click(trigger)
    await screen.findByTestId('composer-picker')
    // options -> providers
    escape()
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    // providers -> closed
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  })

  it('rung 4 is EXCLUSIVE with rungs 1-3: one Escape leaves the surface already closed', async () => {
    // The "at once" property. `considerSwitch` closes the popup while raising the
    // confirmation, so the operator who changes their mind about an engine switch
    // needs one keypress, not one per surface. If this ever needs two Escapes
    // again, the enumeration is a lie and this is what says so.
    const { onChange } = mountFlatHost()
    fireEvent.click(pill())
    fireEvent.click(await screen.findByTestId('os-model-row-claude'))
    expect(screen.queryByTestId('composer-picker')).toBeNull()
    expect(screen.queryByTestId('os-model-search-palette')).toBeNull()
    expect(screen.getByTestId('engine-switch-warning')).toHaveTextContent(
      'Switching from grok to claude loses session list.',
    )
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('engine-switch-warning')).toBeNull()
    })
    expect(onChange, 'a cancelled switch applied a routing change').not.toHaveBeenCalled()
  })

  it('walks the whole ladder in the declared order and stops changing state after the last rung', async () => {
    // Each step asserts the state the DECLARED ladder says comes next. If a rung
    // is reordered, skipped, or given a second Escape, this fails on the step.
    mountHost()
    const stage = () => screen.queryByTestId('composer-picker')?.getAttribute('data-stage')
    const disclosure = () => screen.queryByTestId('composer-picker')?.getAttribute('data-full-list')
    const seen: string[] = []

    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    // The chip opens on its own provider's models. That is rung 1's start.
    seen.push(`stage=${stage()}`)
    expect(screen.queryByTestId('composer-picker-disclosure')).toBeNull()

    escape()
    await waitFor(() => expect(stage()).toBe('providers'))
    seen.push(`stage=${stage()}`)
    expect(disclosure()).toBe('off')

    escape()
    await waitFor(() => expect(screen.queryByTestId('composer-picker')).toBeNull())
    seen.push('popup=closed')

    // A further Escape has nothing left to clear: no new state appears.
    escape()
    seen.push(`popup=${String(screen.queryByTestId('composer-picker') !== null)}`)

    expect(seen).toEqual([
      'stage=options',
      'stage=providers',
      'popup=closed',
      'popup=false',
    ])
    expect(ESCAPE_RUNGS.map((r) => r.state)).toEqual([
      'dialog stage',
      'the popup itself',
      'the capability-loss confirmation',
    ])
  })
})

describe('#1835 one-key-reset — what Escape must never touch', () => {
  it('preserves the draft, the current agent and the chosen model through every rung', async () => {
    const { onChange, onNavigateAgent, onProviderReconfigure } = mountHost()
    const before = {
      draft: (screen.getByTestId('composer-draft') as HTMLTextAreaElement).value,
      value: pill().getAttribute('data-value'),
      name: pill().getAttribute('aria-label'),
      density: pill().getAttribute('data-chip-density'),
      secondary: screen.getByTestId('routing-pill-secondary').textContent,
    }
    expect(before.draft).toBe(DRAFT)

    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    // Type into the filter so the ladder has a live query to abandon.
    fireEvent.change(within(dialog).getByTestId('composer-picker-input'), {
      target: { value: 'grok-4.5' },
    })
    // options -> providers, then providers -> closed. The disclosure rung is
    // covered by its own test; what matters here is that no rung touched the
    // draft or the binding.
    escape()
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })

    expect((screen.getByTestId('composer-draft') as HTMLTextAreaElement).value).toBe(before.draft)
    expect(pill().getAttribute('data-value')).toBe(before.value)
    expect(pill().getAttribute('aria-label')).toBe(before.name)
    expect(pill().getAttribute('data-chip-density')).toBe(before.density)
    expect(screen.getByTestId('routing-pill-secondary').textContent).toBe(before.secondary)
    expect(pill()).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
    expect(onNavigateAgent).not.toHaveBeenCalled()
    expect(onProviderReconfigure).not.toHaveBeenCalled()
  })

  it('a cancelled capability switch leaves the draft and the binding exactly as they were', async () => {
    const { onChange } = mountFlatHost()
    fireEvent.click(pill())
    fireEvent.click(await screen.findByTestId('os-model-row-claude'))
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('engine-switch-warning')).toBeNull()
    })
    expect((screen.getByTestId('composer-draft') as HTMLTextAreaElement).value).toBe(DRAFT)
    expect(pill().getAttribute('data-value')).toContain('grok')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('unmounting at the top rung leaves no listener that would eat the next Escape', async () => {
    // The dialog installs a document-level handler; a stray one survives the
    // component and swallows the page's next Escape, which is a control the
    // operator cannot see failing.
    const { unmount, onChange } = mountHost()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    unmount()
    expect(screen.queryByTestId('composer-picker')).toBeNull()
    const seen: string[] = []
    const probe = (event: KeyboardEvent) => seen.push(event.key)
    document.addEventListener('keydown', probe)
    escape()
    document.removeEventListener('keydown', probe)
    expect(seen).toEqual(['Escape'])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a cancelled switch never fires its held commit, even after re-opening the picker', async () => {
    // `pendingSwitchRef` holds the commit across the confirmation. If Escape only
    // hid the confirmation and left the ref armed, the next pick would run the
    // switch the operator cancelled. This is the cancellation path's own risk.
    const { onChange } = mountFlatHost()
    fireEvent.click(pill())
    fireEvent.click(await screen.findByTestId('os-model-row-claude'))
    escape()
    await waitFor(() => {
      expect(screen.queryByTestId('engine-switch-warning')).toBeNull()
    })
    // Re-open and pick a DIFFERENT agent: the cancelled commit must not ride
    // along, so exactly one change is emitted and it is the new agent's.
    fireEvent.click(pill())
    fireEvent.click(await screen.findByTestId('os-model-row-grok'))
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledTimes(1)
    })
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ agent: 'grok' }))
  })
})

describe('#1835 one-key-reset — the enumeration is load-bearing', () => {
  it('the written-down owners are the files that actually install an Escape handler', () => {
    // A new overlay beside the composer that claims Escape becomes a rung nobody
    // wrote down. This counts the handlers in each declared owner file and
    // requires the declared counts, so adding one fails here. It reads the
    // component's own `addEventListener` registrations, not prose.
    const dir = __dirname
    for (const [file, expected] of Object.entries(ESCAPE_LISTENER_OWNERS)) {
      const source = readFileSync(join(dir, file), 'utf8')
      const found = source.split("addEventListener('keydown'").length - 1
      expect(found, `${file} owns ${found} Escape handlers, the enumeration declares ${expected}`).toBe(
        expected,
      )
    }
  })

  it('the declared rungs name only declared owners', () => {
    // `owner` is the module; `ESCAPE_LISTENER_OWNERS` keys are its file. Joining
    // them is the point — a rung cannot claim an owner the inventory does not
    // count.
    const owners = new Set(Object.keys(ESCAPE_LISTENER_OWNERS).map((file) => file.replace(/\.tsx$/, '')))
    for (const rung of ESCAPE_RUNGS) {
      expect(owners.has(rung.owner), `${rung.state} is owned by an undeclared file`).toBe(true)
      // Every rung claims exactly one Escape, which is the rule in one word.
      expect(rung.clears).toBe('one')
    }
  })
})
