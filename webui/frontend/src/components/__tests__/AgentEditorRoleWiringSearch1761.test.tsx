/**
 * #1761 — Edit Agent → Role & wiring shows the *currently wired* consumers (or a
 * literal "None yet") and an explicit **Add** that opens a SEARCH picker.
 *
 * The surface this replaces rendered every catalog row as a checkbox, so opening
 * the editor on a workspace of any size presented the operator with a full roster
 * of the entire catalog — the thing the product note rejected as UX. These tests
 * pin the replacement, and each one is written to go red against the old flat
 * list:
 *
 *  - the roster is NOT rendered as (checked or unchecked) controls until Add is
 *    used, asserted on the rendered DOM rather than on the source text, because a
 *    substring assertion over `AgentEditor.tsx` passes on a comment;
 *  - "who is wired" and "who could be wired" are separate surfaces, so a wired
 *    consumer that is missing from a refreshed catalog is still listed and still
 *    removable rather than silently dropped;
 *  - the picker's eligibility uses the EXISTING catalog rules, so the seat under
 *    edit, an already-wired agent, and an ineligible (webui) blueprint never appear
 *    as candidates;
 *  - the wiring is persisted by the CANONICAL owner, and the assertions read the
 *    resulting `PATCH /v1/preferences/` body rather than trusting the row count.
 *
 * Two limits of this environment are stated rather than papered over:
 *
 *  1. jsdom has no top layer, so it cannot decide whether the picker is reachable
 *     at all. `AgentEditor` renders through a native `showModal()` dialog, and a
 *     body-portalled overlay inside one is inert — which this file would not be
 *     able to detect. That is measured instead, in installed Chromium, by
 *     `scripts/role-wiring-modal-probe.mjs`.
 *  2. jsdom does not synthesise Escape for `<dialog>`. The browser raises
 *     `cancel`, `Modal` turns it into `onClose`, and that event is what the
 *     Escape case below dispatches — the real mechanism, driven directly rather
 *     than through a keypress the environment cannot model.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import {
  ROLE_ASSIGNMENTS_CACHE_KEY,
  ROLE_CONSUMERS_CHANGED_EVENT,
  __resetRoleAssignmentsCacheForTests,
  flushRoleAssignmentsSync,
  hydrateRoleAssignments,
  loadRoleConsumers,
  saveRoleConsumers,
} from '../../lib/roleConsumers'
import { USER_PREFS_PATH } from '../../lib/userPrefs'

/** A seat shape the editor's catalog query accepts. */
function seat(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    object: 'blueprint' as const,
    name,
    description: `${name} seat`,
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    ...extra,
  }
}

/**
 * Eight assignable seats plus one the existing catalog rules reject
 * (`webui: true` → `isWebuiBlueprint`). Eight is the point of the falsifier: the
 * old control painted one checkbox per row regardless of size.
 */
const ROSTER = [
  seat('charles', 'Charles', { role: 'suggestions' }),
  seat('codey', 'Codey', { role: 'engineer' }),
  seat('dora', 'Dora', { role: 'gate' }),
  seat('erin', 'Erin'),
  seat('frank', 'Frank'),
  seat('grace', 'Grace'),
  seat('heidi', 'Heidi'),
  seat('ivan', 'Ivan'),
  seat('judy', 'Judy', { webui: true }),
]

interface FetchProbe {
  /** Every PATCH body sent to the canonical preferences endpoint, in order. */
  patches: Array<Record<string, unknown>>
  /** What the server reports for `role_assignments_problems`. */
  serverProblems: string[]
}

function stubCatalog(rows = ROSTER, serverProblems: string[] = []): FetchProbe {
  const probe: FetchProbe = { patches: [], serverProblems }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method ?? 'GET').toUpperCase()
      if (url.includes(USER_PREFS_PATH)) {
        if (method === 'PATCH') {
          probe.patches.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return { ok: true, status: 200, json: async () => ({}) } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'user_preferences',
            empty: false,
            values: {},
            role_assignments_problems: serverProblems,
          }),
        } as Response
      }
      if (url.includes('/v1/blueprints') && url.includes('/source')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: 'blueprint not found' }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: rows }),
      } as Response
    }),
  )
  return probe
}

function renderEditor(agentId = 'charles') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={client}>
      <ToastProvider>{node}</ToastProvider>
    </QueryClientProvider>
  )
  const view = render(wrap(<AgentEditor isOpen onClose={vi.fn()} agentId={agentId} />))
  return {
    ...view,
    rerenderEditor: (nextId: string) =>
      view.rerender(wrap(<AgentEditor isOpen onClose={vi.fn()} agentId={nextId} />)),
  }
}

/** Open the Role & wiring tab so the panel is visible, not just present. */
async function openRoleTab() {
  await screen.findByLabelText('Role')
  fireEvent.click(
    within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Role & wiring' }),
  )
  // The panel's own render depends on the catalog query resolving (it needs the
  // seat's role), so wait for the panel rather than for the select.
  await screen.findByTestId('role-consumer-wireup')
}

const wireup = () => screen.getByTestId('role-consumer-wireup')

/** Everything the panel currently offers as a wiring control. */
function wiringControls(): HTMLElement[] {
  return within(wireup()).queryAllByRole('checkbox')
}

/**
 * The picker is MOUNTED WHILE CLOSED on purpose (see the component header), so
 * presence in the DOM says nothing about visibility. `Modal` drives the native
 * `open` attribute through `showModal()`/`close()`, and that is what an operator
 * sees — so that is what these helpers read.
 */
function pickerDialog(): HTMLDialogElement | null {
  return screen.queryByTestId('role-wiring-picker')?.closest('dialog') ?? null
}

const pickerIsOpen = () => pickerDialog()?.open === true

/**
 * The `<dialog>` element itself, found by its accessible name.
 *
 * `Modal` names it with `aria-labelledby` pointing at its own title, so this is
 * a Testing Library query rather than a walk up the tree from the picker's
 * testid — the editor's own dialog is also in the document and also open, so a
 * bare `getByRole('dialog')` would be ambiguous.
 */
function pickerModal(label = /Wire an agent/): HTMLDialogElement {
  return screen.getByRole('dialog', { name: label })
}

async function openPicker() {
  fireEvent.click(screen.getByTestId('role-wiring-add'))
  await waitFor(() => expect(pickerIsOpen()).toBe(true))
  return screen.getByTestId('role-wiring-picker')
}

/** What the operator would find inside the picker right now. */
function pickerOptions(): HTMLElement[] {
  return within(screen.getByTestId('role-wiring-picker')).queryAllByRole('option')
}

describe('#1761 Role & wiring — wired list plus Add search', () => {
  beforeEach(() => {
    window.localStorage.clear()
    // The store keeps module state (a pending debounced PATCH, and whether the
    // server row was damaged). A leaked pending write from the previous test
    // would fire into this one's fetch stub and make the write assertions lie.
    __resetRoleAssignmentsCacheForTests()
    stubCatalog()
  })

  afterEach(() => {
    // The store's server write is debounced. Left pending, it fires after this
    // test has ended, announces the change over `ROLE_CONSUMERS_CHANGED_EVENT`
    // and updates an editor that is no longer on screen — which is a real leak,
    // not just noise, and it surfaces as an act() warning in the NEXT test.
    __resetRoleAssignmentsCacheForTests()
  })

  it('shows "None yet" and no roster controls when nothing is wired', async () => {
    renderEditor()
    await openRoleTab()

    expect(wireup()).toBeInTheDocument()
    expect(screen.getByTestId('role-wiring-empty')).toHaveTextContent('None yet')
    // The falsifier: with eight assignable seats in the catalog, the default
    // view still paints ZERO wiring controls. The old flat list painted one
    // checkbox per catalog row here.
    expect(wiringControls()).toHaveLength(0)
    // …and no unwired seat is named as a candidate anywhere in the PANEL. Scoped
    // to the panel because the picker stays mounted while closed — a closed
    // dialog is not something the operator can see, so its rows are not
    // "offered", and asserting on the whole document would measure the mounting
    // strategy instead of this claim.
    const inPanel = within(wireup())
    const panelText = wireup().textContent || ''
    for (const seatId of ['codey', 'dora', 'erin', 'frank', 'grace', 'heidi', 'ivan']) {
      expect(inPanel.queryByTestId(`role-wiring-option-${seatId}`)).toBeNull()
      expect(inPanel.queryByTestId(`role-wiring-row-${seatId}`)).toBeNull()
      expect(panelText).not.toContain(seatId)
    }
    expect(screen.getByTestId('role-wiring-add')).toBeInTheDocument()
    expect(pickerIsOpen()).toBe(false)
  })

  it('lists only the wired consumer, with an unwire control', async () => {
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    renderEditor()
    await openRoleTab()

    expect(screen.queryByTestId('role-wiring-empty')).toBeNull()
    const row = screen.getByTestId('role-wiring-row-codey')
    expect(row).toHaveTextContent('Codey')
    expect(screen.getByTestId('role-wiring-unwire-codey')).toBeInTheDocument()
    // The wired set is still not a roster of controls.
    expect(wiringControls()).toHaveLength(0)
    expect(screen.queryByTestId('role-wiring-row-dora')).toBeNull()
  })

  it('Add opens a search picker and wires the chosen agent', async () => {
    renderEditor()
    await openRoleTab()

    const picker = await openPicker()
    // Accessible search/list semantics. The dialog is native here, so the modal
    // comes from the `<dialog>` element `Modal` owns; the combobox filter and the
    // listbox are the picker's own.
    const dialog = pickerModal()
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    const search = within(picker).getByRole('combobox')
    expect(search).toHaveAttribute('aria-expanded', 'true')
    const listbox = within(picker).getByRole('listbox')
    expect(search).toHaveAttribute('aria-controls', listbox.id)

    fireEvent.change(search, { target: { value: 'dor' } })
    await waitFor(() =>
      expect(within(picker).getByTestId('role-wiring-option-dora')).toBeInTheDocument(),
    )
    expect(within(picker).queryByTestId('role-wiring-option-codey')).toBeNull()

    fireEvent.click(within(picker).getByTestId('role-wiring-option-dora'))
    await waitFor(() => expect(pickerIsOpen()).toBe(false))

    // Persisted through the canonical owner, not a private list.
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['dora'])
    expect(screen.getByTestId('role-wiring-row-dora')).toHaveTextContent('Dora')
  })

  it('offers no already-wired, self, or ineligible seat as a candidate', async () => {
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    renderEditor()
    await openRoleTab()

    const picker = await openPicker()
    // Self (the provider seat under edit), the already-wired consumer, and the
    // `webui: true` blueprint the existing catalog rules already reject.
    expect(within(picker).queryByTestId('role-wiring-option-charles')).toBeNull()
    expect(within(picker).queryByTestId('role-wiring-option-codey')).toBeNull()
    expect(within(picker).queryByTestId('role-wiring-option-judy')).toBeNull()
    // …while an ordinary unwired seat is still offered, so the picker is not
    // simply empty.
    expect(within(picker).getByTestId('role-wiring-option-erin')).toBeInTheDocument()
  })

  it('says "nothing to add" apart from "nothing matched"', async () => {
    renderEditor()
    await openRoleTab()

    const picker = await openPicker()
    const search = within(picker).getByRole('combobox')
    fireEvent.change(search, { target: { value: 'nobody-by-that-name' } })
    await waitFor(() =>
      expect(within(picker).getByTestId('role-wiring-picker-empty')).toHaveTextContent(
        'No matching agents.',
      ),
    )
    // A mistyped query and a fully-wired workspace are different problems, and a
    // single "nothing here" string would hide the second one entirely.
    fireEvent.change(search, { target: { value: '' } })
    await waitFor(() => expect(pickerOptions().length).toBeGreaterThan(0))

    // Wire every remaining candidate, then the list is empty for a different
    // reason and says so. The ids come from the rendered options rather than a
    // hand-written list: the catalog carries seats this fixture never declared
    // (the editor injects its example role agents), and naming them by hand would
    // silently leave candidates behind and pass for the wrong reason.
    const remaining = pickerOptions().map((node) => node.getAttribute('data-agent-id') ?? '')
    expect(remaining.length).toBeGreaterThan(0)
    for (const seatId of remaining) {
      saveRoleConsumers('charles', 'suggestions', [
        ...loadRoleConsumers('charles', 'suggestions'),
        seatId,
      ])
    }
    window.dispatchEvent(new CustomEvent(ROLE_CONSUMERS_CHANGED_EVENT))
    await waitFor(() => expect(pickerOptions()).toHaveLength(0))
    expect(within(picker).getByTestId('role-wiring-picker-empty')).toHaveTextContent(
      'No other agents available.',
    )
  })

  it('supports keyboard navigation and Enter to wire', async () => {
    renderEditor()
    await openRoleTab()
    const picker = await openPicker()
    const search = within(picker).getByRole('combobox')

    fireEvent.change(search, { target: { value: 'erin' } })
    await waitFor(() =>
      expect(within(picker).getByTestId('role-wiring-option-erin')).toBeInTheDocument(),
    )
    // Enter wires the active option; the arrow keys move which option is active
    // and the combobox announces it.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    await waitFor(() => expect(search).toHaveAttribute('aria-activedescendant'))
    fireEvent.keyDown(search, { key: 'Enter' })

    await waitFor(() => expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['erin']))
    expect(pickerIsOpen()).toBe(false)
  })

  it('unwires a row and persists the removal', async () => {
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({ charles: { suggestions: ['codey', 'dora'] } }),
    )
    renderEditor()
    await openRoleTab()

    fireEvent.click(screen.getByTestId('role-wiring-unwire-dora'))
    await waitFor(() => expect(screen.queryByTestId('role-wiring-row-dora')).toBeNull())
    expect(screen.getByTestId('role-wiring-row-codey')).toBeInTheDocument()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })

  it('keeps a wired consumer that left the catalog removable', async () => {
    // The provider's persisted wiring names a seat this browser's catalog no
    // longer offers (deleted/archived elsewhere). It must still be listed with
    // an unwire control — dropping it would make the wiring unremovable.
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({ charles: { suggestions: ['ghost-seat'] } }),
    )
    renderEditor()
    await openRoleTab()

    const row = await screen.findByTestId('role-wiring-row-ghost-seat')
    expect(row).toHaveTextContent('ghost-seat')
    // The row says the id is all it has, rather than implying a current name.
    expect(row).toHaveAttribute('data-in-catalog', 'false')
    fireEvent.click(screen.getByTestId('role-wiring-unwire-ghost-seat'))
    await waitFor(() => expect(loadRoleConsumers('charles', 'suggestions')).toEqual([]))
  })

  it('persists a new wiring through the canonical preferences endpoint', async () => {
    const probe = stubCatalog()
    renderEditor()
    await openRoleTab()
    const picker = await openPicker()

    fireEvent.click(within(picker).getByTestId('role-wiring-option-dora'))
    await waitFor(() => expect(pickerIsOpen()).toBe(false))
    await flushRoleAssignmentsSync()

    // Not "a write happened" — the actual body the server receives. A picker
    // that wired its own private list would render a row and send nothing.
    expect(probe.patches).toHaveLength(1)
    expect(probe.patches[0].role_assignments).toEqual({
      charles: { suggestions: ['dora'] },
    })
  })

  it('refuses the server write while the stored wiring is damaged', async () => {
    // The canonical owner refuses to PATCH over a row it could not fully read:
    // the local cache would replace a recoverable server value with whatever
    // this browser happens to hold. The optimistic row still appears — the cache
    // is written synchronously — but nothing is sent.
    const probe = stubCatalog(ROSTER, ["charles[suggestions]: not a known role."])
    await hydrateRoleAssignments()

    renderEditor()
    await openRoleTab()
    const picker = await openPicker()
    fireEvent.click(within(picker).getByTestId('role-wiring-option-dora'))
    await waitFor(() => expect(pickerIsOpen()).toBe(false))
    await flushRoleAssignmentsSync()

    expect(screen.getByTestId('role-wiring-row-dora')).toBeInTheDocument()
    expect(probe.patches).toEqual([])
  })

  it('drops a candidate that another writer wires while the picker is open', async () => {
    renderEditor()
    await openRoleTab()
    const picker = await openPicker()
    expect(within(picker).getByTestId('role-wiring-option-dora')).toBeInTheDocument()

    // Another surface writes the same edge: the chat pills, or a second editor.
    // The picker was opened against a stale candidate list, so a row left in it
    // would let this operator wire a seat that is already wired.
    saveRoleConsumers('charles', 'suggestions', ['dora'])
    window.dispatchEvent(new CustomEvent(ROLE_CONSUMERS_CHANGED_EVENT))

    await waitFor(() =>
      expect(within(picker).queryByTestId('role-wiring-option-dora')).toBeNull(),
    )
    expect(pickerOptions().map((n) => n.getAttribute('data-agent-id'))).not.toContain('dora')
  })

  it('Escape closes the picker and returns focus to Add', async () => {
    renderEditor()
    await openRoleTab()
    const add = screen.getByTestId('role-wiring-add')
    // `Modal` remembers `document.activeElement` as the trigger to return focus
    // to, so the operator has to actually be on the button. `fireEvent.click`
    // does not move focus the way a real click does, which is why this is
    // explicit rather than implied.
    add.focus()
    expect(add).toHaveFocus()
    await openPicker()
    const dialog = pickerModal()

    // Escape is the browser raising `cancel` on a native dialog, which is exactly
    // what `Modal` listens for and turns into `onClose`. Dispatched directly —
    // wrapped in `act`, because a raw `dispatchEvent` is not a `fireEvent` and
    // React would otherwise warn about the update it triggers — because jsdom
    // does not synthesise `cancel` from a keypress. The handler, the close and
    // the focus return are still the real ones.
    act(() => {
      dialog.dispatchEvent(new Event('cancel'))
    })
    await waitFor(() => expect(pickerIsOpen()).toBe(false))
    // Focus returns to the trigger that opened the picker — `Modal`'s
    // `isOpen=false` path — so the operator is not dropped at the top of the
    // document after closing a dialog. `scripts/role-wiring-modal-probe.mjs`
    // measures that this path restores focus and that unmounting does not.
    await waitFor(() => expect(add).toHaveFocus())
  })

  it('unmounts cleanly with the picker open', async () => {
    const { unmount } = renderEditor()
    await openRoleTab()
    await openPicker()

    unmount()
    // Nothing may survive the editor that opened it, and `screen` is bound to
    // <body>, so a leftover node would still be visible to this query.
    expect(screen.queryAllByTestId('role-wiring-picker')).toHaveLength(0)
    expect(screen.queryAllByTestId('role-wiring-search')).toHaveLength(0)
  })

  it('resets picker state on a role change and keeps each role own wiring', async () => {
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({
        charles: { suggestions: ['codey'], advisor: ['erin'] },
      }),
    )
    renderEditor()
    await openRoleTab()
    await openPicker()

    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'advisor' } })
    await waitFor(() => expect(pickerIsOpen()).toBe(false))
    // The right role's persisted wiring is what the panel now shows.
    expect(await screen.findByTestId('role-wiring-row-erin')).toBeInTheDocument()
    expect(screen.queryByTestId('role-wiring-row-codey')).toBeNull()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
    expect(loadRoleConsumers('charles', 'advisor')).toEqual(['erin'])
  })

  it('resets picker state on a seat switch and keeps each seat own wiring', async () => {
    window.localStorage.setItem(
      ROLE_ASSIGNMENTS_CACHE_KEY,
      JSON.stringify({
        charles: { suggestions: ['codey'] },
        dora: { gate: [] },
      }),
    )
    const { rerenderEditor } = renderEditor('charles')
    await openRoleTab()
    await openPicker()

    rerenderEditor('dora')
    await waitFor(() => expect(pickerIsOpen()).toBe(false))
    // Dora is opened on her own role; her wiring is empty, and Charles' wiring
    // is untouched by having looked at another seat.
    await waitFor(() =>
      expect(screen.getByTestId('role-wiring-empty')).toHaveTextContent('None yet'),
    )
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })
})
