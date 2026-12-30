/**
 * #1833 — the model catalog on screen: capability badges, the honest unknown, a
 * collapse that survives a close, and a warning that arrives before the write.
 *
 * Every assertion is on the **rendered tree** — text, roles, testids, absence.
 * No assertion reads a class name, because a class-name assertion passes on an
 * unstyled div and is exactly the kind of evidence that made the previous
 * "unknown renders as nothing" defect invisible for so long.
 *
 * The four properties, and the failure each was written against:
 *
 * 1. **A stated capability is badged in words, and a stated absence is a
 *    different word.** `Vision` and `No vision` are two answers. A muted dot, a
 *    colour, or an omitted badge would collapse them, and a screen reader would
 *    hear the same thing for a model that sees images and one that does not.
 * 2. **A model nobody annotated says so.** The REQ's literal words,
 *    "Capabilities unknown", render in place of the invented percentages — and
 *    `traitsDeclared: false` means no percentage is drawn *at all*, which is the
 *    falsifier for the `instruct`-substring bug.
 * 3. **A collapsed vendor is still collapsed after the panel closes and reopens**,
 *    because the host owns the set. The pre-#1833 code passed a click test and
 *    still forgot on every close; this is asserted as a round trip.
 * 4. **The capability warning appears before the pick is written**, names the
 *    axis, and distinguishes "declared no" from "not stated".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import AgentModelCatalog from '../AgentModelCatalog'
import ModelSearchPalette, {
  CAPABILITIES_UNKNOWN_TEXT,
  COLLAPSIBLE_GROUP_MIN,
} from '../ModelSearchPalette'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import type { ModelSearchOption } from '../../lib/modelSearch'

const CATALOG = VENDOR_CATALOG_FIXTURE

/**
 * Resolve a vendor key through the backend catalogue rather than naming it.
 *
 * #1827's drift guard walks the AST and fails on any module-level binding that
 * enumerates three or more vendors, because five hand-kept lists already existed
 * and all five drifted. A fixture that spells out `openai` / `anthropic` /
 * `vllm` is exactly that shape, and the guard is right to object — so the owner
 * (`VENDOR_CATALOG_FIXTURE`) is asked which keys exist instead of this file
 * keeping its own copy.
 */
const vendorKey = (key: string): string =>
  CATALOG.vendors.find((vendor) => vendor.key === key)?.key ?? key

/** One row per state the REQ names, so all three are on screen at once. */
const ROWS: ModelSearchOption[] = [
  {
    id: 'annotated',
    label: 'Annotated',
    provider: vendorKey('openai'),
    capabilities: { vision: true, tools: false },
    traits: { contextLength: 128000, speed: 0.7 },
    traitsDeclared: true,
  },
  {
    // What a vLLM connection that declared nothing actually arrives as.
    id: 'llama-3.1-70b-instruct-q4_k_m',
    label: 'Local Llama',
    provider: vendorKey('vllm'),
    traits: { intelligence: 0.3, speed: 0.85, cost: 0.88 },
    traitsDeclared: false,
    traitsSource: 'name_hint',
  },
  { id: 'silent', label: 'Silent', provider: vendorKey('anthropic') },
  // Declared about one axis and silent about the rest — the case the REQ's three
  // states need a fourth row for.
  { id: 'partial', label: 'Partial', provider: vendorKey('anthropic'), capabilities: { vision: true } },
]

/** A vendor long enough to be foldable, for the collapse round trip. */
const LONG_ROWS: ModelSearchOption[] = [
  ...Array.from({ length: COLLAPSIBLE_GROUP_MIN + 1 }, (_unused, index) => ({
    id: `gpt-4o-${index}`,
    label: `GPT-4o ${index}`,
    provider: vendorKey('openai'),
  })),
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet', provider: vendorKey('anthropic') },
]

function renderCatalog(over: Partial<Parameters<typeof AgentModelCatalog>[0]> = {}) {
  const onChoose = vi.fn()
  const view = render(
    <AgentModelCatalog
      label="Model override"
      rows={ROWS}
      selectedId=""
      onChoose={onChoose}
      vendorCatalog={CATALOG}
      {...over}
    />,
  )
  return { onChoose, ...view }
}

async function open(over: Partial<Parameters<typeof AgentModelCatalog>[0]> = {}) {
  const out = renderCatalog(over)
  fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
  await screen.findByTestId('agent-model-catalog-panel')
  return out
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  window.localStorage.clear()
})

describe('capability badges, in words', () => {
  it('badges a stated yes and a stated no as different words', async () => {
    await open()
    expect(screen.getByTestId('os-model-capability-vision-annotated').textContent).toBe('Vision')
    expect(screen.getByTestId('os-model-capability-tools-annotated').textContent).toBe('No tools')
    // The distinguishing text is what a screen reader gets; the attribute is the
    // machine-readable half a test can pin without reading colour.
    expect(
      screen.getByTestId('os-model-capability-tools-annotated').getAttribute('data-capability-value'),
    ).toBe('no')
  })

  it('badges nothing for an axis nobody stated', async () => {
    await open()
    // `vision` was said; `citations` was not. Rendering "No citations" would be
    // the optimistic default wearing a `false`.
    expect(screen.queryByTestId('os-model-capability-citations-annotated')).toBeNull()
    expect(screen.queryByTestId('os-model-capability-tools-silent')).toBeNull()
  })

  it('says "Capabilities unknown" for a model with no declaration at all', async () => {
    await open()
    expect(screen.getByTestId('os-model-capabilities-unknown-silent').textContent).toBe(
      CAPABILITIES_UNKNOWN_TEXT,
    )
    expect(screen.getByTestId('os-model-capabilities-unknown-llama-3.1-70b-instruct-q4_k_m').textContent).toBe(
      CAPABILITIES_UNKNOWN_TEXT,
    )
    // …and a row that *does* declare something is not badged unknown.
    expect(screen.queryByTestId('os-model-capabilities-unknown-annotated')).toBeNull()
  })
})

describe('an inferred number is never drawn as a measurement', () => {
  it('draws no percentage for a vector the backend inferred', async () => {
    await open()
    // The falsifier for the real defect: the backend publishes
    // `intelligence: 0.3` for this id, synthesised from the substring `instruct`.
    // Before #1833 these three badges read "intelligence 30%", "speed 85%",
    // "cost 88%" on a model nobody measured.
    expect(screen.queryByTestId('os-model-trait-intelligence-llama-3.1-70b-instruct-q4_k_m')).toBeNull()
    expect(screen.queryByTestId('os-model-trait-speed-llama-3.1-70b-instruct-q4_k_m')).toBeNull()
    expect(screen.queryByTestId('os-model-trait-cost-llama-3.1-70b-instruct-q4_k_m')).toBeNull()
  })

  it('still draws the percentages for a declared vector', async () => {
    await open()
    expect(screen.getByTestId('os-model-trait-speed-annotated').textContent).toBe('speed 70%')
    expect(screen.getByTestId('os-model-trait-context-annotated').textContent).toBe('128k context')
  })

  it('says nothing numeric even for a row whose only trait was a guess', async () => {
    // The unknown badge replaces the three percentages, it does not join them.
    await open()
    const badges = screen.getAllByTestId('os-model-capabilities-unknown-llama-3.1-70b-instruct-q4_k_m')
    expect(badges).toHaveLength(1)
  })
})

describe('the collapse threshold, and a collapse that survives the panel', () => {
  it('gives a short vendor no control and a long one a real one', async () => {
    const { unmount } = render(<ModelSearchPalette open models={ROWS} onClose={() => {}} onSelect={() => {}} catalogue={{ collapsible: true }} />)
    expect(screen.queryByTestId('os-model-group-toggle-openai')).toBeNull()
    unmount()
    render(
      <ModelSearchPalette
        open
        models={LONG_ROWS}
        onClose={() => {}}
        onSelect={() => {}}
        catalogue={{ collapsible: true }}
      />,
    )
    expect(screen.getByTestId('os-model-group-toggle-openai')).toBeTruthy()
  })

  it('keeps a collapsed vendor collapsed when the host says so', async () => {
    // The round trip the old `useState` could not make: the host holds the set, so
    // a fresh mount that is handed it renders the same folded group.
    const { unmount } = await open({ rows: LONG_ROWS, collapsedIds: ['openai'] })
    expect(screen.queryByTestId('os-model-row-gpt-4o-0')).toBeNull()
    expect(screen.getByTestId('os-model-group-toggle-openai').getAttribute('aria-expanded')).toBe('false')
    unmount()
    await open({ rows: LONG_ROWS, collapsedIds: ['openai'] })
    expect(screen.queryByTestId('os-model-row-gpt-4o-0')).toBeNull()
  })

  it('reports a toggle to the host instead of keeping it', async () => {
    const onToggleCollapsed = vi.fn()
    await open({ rows: LONG_ROWS, collapsedIds: [], onToggleCollapsed })
    fireEvent.click(screen.getByTestId('os-model-group-toggle-openai'))
    expect(onToggleCollapsed).toHaveBeenCalledWith('openai')
  })
})

describe('the capability warning arrives before the pick is written', () => {
  it('names the unmet axis, and the pick still goes through', async () => {
    // A warning, not a gate: the REQ is explicit that this is "a warning at
    // assignment time, not a toast after a failed send".
    const { onChoose } = renderCatalog({
      rows: ROWS,
      selectedId: 'annotated',
      requiredCapabilities: ['tools'],
    })
    expect(screen.getByTestId('agent-model-catalog-capability-notice').textContent).toContain(
      'tool use',
    )
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    fireEvent.click(screen.getByTestId('os-model-row-annotated'))
    expect(onChoose).toHaveBeenCalledWith('annotated')
  })

  it('says an unstated axis is unknown rather than unmet', async () => {
    // `partial` said something about vision and nothing about tools. The warning
    // must therefore say "not declared", not "declares none" — and must not call
    // it a failure.
    renderCatalog({ rows: ROWS, selectedId: 'partial', requiredCapabilities: ['tools'] })
    const notice = screen.getByTestId('agent-model-catalog-capability-notice')
    expect(notice.textContent).toContain('capabilities unknown')
    expect(notice.textContent).not.toContain('declares none')
  })

  it('stays silent about an axis on a model that declares nothing at all', async () => {
    // The row already says "Capabilities unknown" in the list. Repeating it as a
    // warning would fire on every unannotated model, which teaches an operator to
    // ignore the warning.
    renderCatalog({ rows: ROWS, selectedId: 'silent', requiredCapabilities: ['tools'] })
    expect(screen.queryByTestId('agent-model-catalog-capability-notice')).toBeNull()
  })

  it('stays silent when the model declares what the seat needs', async () => {
    renderCatalog({ rows: ROWS, selectedId: 'annotated', requiredCapabilities: ['vision'] })
    expect(screen.queryByTestId('agent-model-catalog-capability-notice')).toBeNull()
  })

  it('stays silent when nothing is required, and for a model it cannot see', async () => {
    // "Inherits the default" has no row, so this panel has nothing to say about
    // it — inventing a claim about an invisible model is the failure itself.
    renderCatalog({ rows: ROWS, selectedId: '', requiredCapabilities: ['tools'] })
    expect(screen.queryByTestId('agent-model-catalog-capability-notice')).toBeNull()
    renderCatalog({ rows: ROWS, selectedId: 'annotated', requiredCapabilities: [] })
    expect(screen.queryByTestId('agent-model-catalog-capability-notice')).toBeNull()
  })

  it('announces itself, because it replaces no visible state on its own', async () => {
    renderCatalog({ rows: ROWS, selectedId: 'annotated', requiredCapabilities: ['tools'] })
    await waitFor(() => {
      expect(screen.getByRole('status')).toBeTruthy()
    })
  })
})
