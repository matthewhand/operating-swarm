/**
 * #2190 / #2192 / #2193 / #2194 — the settings-navigation leaf.
 *
 * Four tickets #1832 asked for, deferred by #2078/#2083/#2088, closed without by
 * #2126, and one mechanism rather than four features: a settings section is a
 * *place*, so it has an address, a way back, a search that answers, and a guard
 * on what leaving it costs.
 *
 * jsdom proves the DOM contract — the URL, the crumb, the dialog, the filter —
 * and says nothing about pixels, focus rings or real navigation timing. The
 * browser receipts for this leaf are in the lane report; nothing here is
 * presented as a substitute for them.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import {
  SETTINGS_SEARCH_DEBOUNCE_MS,
  SETTINGS_SECTION_PARAM,
  SETTINGS_SECTIONS,
  resolveSettingsSectionId,
  settingsDetailFromQuery,
  firstVisibleSettingsSection,
  type SettingsSection,
} from '../settings/kernel'
import {
  SettingsUnsavedBoundary,
  usePendingSettingsDrafts,
} from '../settings/unsavedEdits'
import LlmProfileAddForm from '../LlmProfileAddForm'
import { RemotesCatalogPane } from '../settings/panes/RemotesCatalogPane'
import type { LlmProfile, LlmProfilesSettings } from '../../lib/api'

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [], kinds: [], configured: [] }),
    } as Response),
  )
}

/** A place a test can read the address bar from. */
function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location-search">{location.search}</span>
}

/**
 * The sheet on the real MCP pane, with a real unsubmitted draft.
 *
 * Deliberately *not* a stand-in pane that calls `useSettingsUnsavedDraft` itself:
 * a fake registrant would prove the registry works and nothing about whether the
 * pane a user actually types into registers with it. This drives the actual add
 * form — click "Add MCP server", type a name — so the assertions are about the
 * product path.
 */
function renderMcpDraft() {
  const view = render(
    <Providers>
      <LocationProbe />
      <SettingsSheet
        isOpen
        onClose={vi.fn()}
        initialSection="mcp"
        sectionParam="mcp"
        onSectionParamChange={vi.fn()}
        initialSurface="operator"
      />
    </Providers>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Add MCP server' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'files' } })
  return view
}

function Providers({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <MemoryRouter initialEntries={['/chat']}>
      <QueryClientProvider client={client}>
        <ToastProvider>{children}</ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>
  )
}

function renderSheet({
  initialSection = null,
  sectionParam = null,
  onSectionParamChange = vi.fn(),
  onClose = vi.fn(),
  initialSurface = 'operator',
}: {
  initialSection?: SettingsSection | null
  sectionParam?: string | null
  onSectionParamChange?: (next: string | null) => void
  onClose?: () => void
  initialSurface?: 'simple' | 'operator'
} = {}) {
  const view = render(
    <Providers>
      <LocationProbe />
      <SettingsSheet
        isOpen
        onClose={onClose}
        initialSection={initialSection}
        sectionParam={sectionParam}
        onSectionParamChange={onSectionParamChange}
        initialSurface={initialSurface}
      />
    </Providers>,
  )
  return { ...view, onClose, onSectionParamChange }
}

beforeEach(() => {
  stubFetch()
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('#2190 — a settings section is deep-linkable, with a breadcrumb and back', () => {
  it('replaces ?settings-section= on a switch, and does not re-publish what the host holds', async () => {
    const { onSectionParamChange } = renderSheet({ sectionParam: 'retention' })
    // Already published by the host: re-publishing the same value would push a
    // history entry on every render.
    expect(onSectionParamChange).not.toHaveBeenCalledWith('retention')

    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await waitFor(() => expect(onSectionParamChange).toHaveBeenCalledWith('roles'))
    expect(screen.getByTestId('location-search')).toHaveTextContent(
      `${SETTINGS_SECTION_PARAM}=roles`,
    )
    // The writer must not immediately take it back. This is a real regression,
    // not a defensive assertion: `setSearchParams` is re-created by
    // react-router whenever `location.search` changes, so a mount-once cleanup
    // that depended on it re-ran after the component's own first write and
    // deleted the parameter it had just published — the URL silently never kept
    // the section, and no other assertion in this file would have noticed.
    await waitFor(() => {
      expect(screen.getByTestId('location-search')).toHaveTextContent(
        `${SETTINGS_SECTION_PARAM}=roles`,
      )
    })
    expect(onSectionParamChange).not.toHaveBeenCalledWith(null)
  })

  it('opens on the section named in the URL — the reload case, with no click', () => {
    render(
      <Providers>
        <LocationProbe />
        <SettingsSheet
          isOpen
          onClose={vi.fn()}
          initialSection="roles"
          sectionParam="roles"
          onSectionParamChange={vi.fn()}
          initialSurface="operator"
        />
      </Providers>,
    )
    expect(screen.getByRole('heading', { name: 'Roles settings' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Roles' })).toHaveClass('menu-active')
  })

  it('strips the parameter when an open sheet is closed, so a reload does not re-open it', async () => {
    // Rerendered rather than mounted closed, because that is the shape that has to
    // work: a host's `onClose` clears its own copy of the parameter BEFORE the
    // sheet sees `isOpen === false`, so an implementation gated on the incoming
    // prop value sees `null` on both exits and never strips — leaving
    // `?settings-section=roles` in the URL and re-opening the sheet on the next
    // reload. That is a real defect Chromium measured (check C3); this is its
    // cheap regression, and the browser harness is what proved it.
    const onSectionParamChange = vi.fn()
    const host = (isOpen: boolean) => (
      <Providers>
        <LocationProbe />
        <SettingsSheet
          isOpen={isOpen}
          onClose={vi.fn()}
          sectionParam="roles"
          onSectionParamChange={onSectionParamChange}
        />
      </Providers>
    )
    const view = render(host(true))
    await waitFor(() =>
      expect(screen.getByTestId('location-search').textContent).toContain(
        SETTINGS_SECTION_PARAM,
      ),
    )
    view.rerender(host(false))
    await waitFor(() => expect(onSectionParamChange).toHaveBeenCalledWith(null))
    expect(screen.getByTestId('location-search').textContent).not.toContain(
      SETTINGS_SECTION_PARAM,
    )
  })

  it('a sheet that was never open does not touch the address bar', () => {
    // The other half of the latch: a sheet mounted closed must not strip a
    // parameter it never wrote, or an unrelated `?settings-section=` in a URL the
    // operator arrived with would be rewritten by a component that was never shown.
    const onSectionParamChange = vi.fn()
    render(
      <Providers>
        <LocationProbe />
        <SettingsSheet
          isOpen={false}
          onClose={vi.fn()}
          sectionParam={null}
          onSectionParamChange={onSectionParamChange}
        />
      </Providers>,
    )
    expect(onSectionParamChange).not.toHaveBeenCalled()
  })

  it('renders a two-level breadcrumb whose first crumb is the way back (#1832 depth cap)', () => {
    const { onClose } = renderSheet({ sectionParam: 'roles', initialSection: 'roles' })
    const crumbs = screen.getByTestId('settings-breadcrumb')
    const items = within(crumbs).getAllByRole('listitem', { hidden: true })
    // Three nodes: the back control, the separator, the current pane. The
    // separator is `aria-hidden`, so it is in the DOM and out of the accessibility
    // tree — a screen reader hears two crumbs and a pause, not a stray slash.
    expect(items).toHaveLength(3)
    expect(within(crumbs).getAllByRole('listitem')).toHaveLength(2)
    expect(items[1]).toHaveAttribute('aria-hidden', 'true')
    expect(items[1]).toHaveTextContent('/')
    // Depth stays at two: the sheet and the pane. The group is the line below the
    // title, where it already was, so folding it in would make three.
    expect(items[2]).toHaveAttribute('aria-current', 'page')
    expect(crumbs.textContent).toContain('← All settings')
    expect(crumbs.textContent).toContain('Roles')
    fireEvent.click(screen.getByTestId('settings-breadcrumb-back'))
    expect(crumbs.closest('.os-settings-shell')).toHaveAttribute('data-navigation-open', 'true')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('resolves a retired section id through the rename redirect table', () => {
    // The shipped table is empty on purpose — no id has been renamed since they
    // were pinned — so the survival path is proven through the *same* resolver
    // the product uses, against a table modelling two chained renames.
    const oneRename: Readonly<Record<string, string>> = {
      'llm-profile': 'llm-profiles',
    }
    expect(resolveSettingsSectionId('llm-profiles', oneRename)).toBe('llm-profiles')
    expect(resolveSettingsSectionId('llm-profile', oneRename)).toBe('llm-profiles')
    // Chain-following, so a link older than *two* renames still resolves. Values
    // are always live ids — that is what makes a chain possible at all — so this
    // is the shape a second rename actually produces.
    // Two renames: the intermediate value is itself a *retired* id, which is the
    // only shape a second rename produces, and the reason the table's values are
    // `string` rather than `SettingsSection`. A token that is still live stops
    // there — it never needs a redirect — so the hop only happens once the
    // intermediate has been retired too.
    const twoRenames: Readonly<Record<string, string>> = {
      'llm-profile': 'llm-profiles-old',
      'llm-profiles-old': 'llm-profiles',
    }
    expect(resolveSettingsSectionId('llm-profile', twoRenames)).toBe('llm-profiles')
    // A cycle between retired ids fails closed instead of hanging the sheet.
    const cyclic: Readonly<Record<string, string>> = { old: 'older', older: 'old' }
    expect(resolveSettingsSectionId('old', cyclic)).toBeNull()
    expect(resolveSettingsSectionId('never-existed', oneRename)).toBeNull()
    expect(resolveSettingsSectionId(null)).toBeNull()
  })

  it('resolves an inbound ?settings= link through the same table; junk still bare-opens', () => {
    expect(settingsDetailFromQuery('true')).toEqual({})
    expect(settingsDetailFromQuery('not-a-section')).toEqual({})
    expect(settingsDetailFromQuery('mcp')).toEqual({ section: 'mcp' })
  })

  it('offers the first surviving section in nav order, and null for no match', () => {
    expect(firstVisibleSettingsSection('')).toBe(SETTINGS_SECTIONS[0])
    expect(firstVisibleSettingsSection('zzzz-nothing')).toBeNull()
  })
})

describe('#2194 — switching sections warns or preserves unsaved edits', () => {
  it('lets a clean pane switch with no dialog', async () => {
    renderSheet({ sectionParam: 'mcp', initialSection: 'mcp' })
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Roles settings' })).toBeInTheDocument()
    })
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
  })

  it('warns before discarding a draft, and names what is lost', async () => {
    renderMcpDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    const dialog = await screen.findByTestId('settings-unsaved-switch')
    expect(dialog).toHaveTextContent('Unsaved changes in MCP servers')
    expect(dialog).toHaveTextContent('has not been saved')
    expect(dialog).toHaveTextContent('discards it')
    // Still on the pane that owns the draft — nothing thrown away yet.
    expect(screen.getByRole('heading', { name: 'MCP servers settings' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('files')
  })

  it('the recovery path: cancelling keeps the pane, its typed draft, and its warning', async () => {
    renderMcpDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await screen.findByTestId('settings-unsaved-switch')
    // Cancel takes focus on open, so the default action is the safe one — the
    // shared dialog's own contract, inherited rather than re-implemented.
    expect(document.activeElement).toBe(screen.getByTestId('settings-unsaved-switch-cancel'))
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    await waitFor(() => {
      expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
    })
    // Back on MCP, the typed name still there, and a second attempt warns again —
    // the proof the draft survived the refusal instead of being cleared by it.
    expect(screen.getByRole('heading', { name: 'MCP servers settings' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('files')
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    expect(await screen.findByTestId('settings-unsaved-switch')).toBeInTheDocument()
  })

  it('Escape is the other recovery route, and it discards nothing', async () => {
    renderMcpDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await screen.findByTestId('settings-unsaved-switch')
    fireEvent.keyDown(screen.getByTestId('settings-unsaved-switch'), { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
    })
    expect(screen.getByLabelText('Name')).toHaveValue('files')
    expect(screen.getByRole('heading', { name: 'MCP servers settings' })).toBeInTheDocument()
  })

  it('an explicit confirm is the only thing that discards, and it then switches', async () => {
    renderMcpDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await screen.findByTestId('settings-unsaved-switch')
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-confirm'))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Roles settings' })).toBeInTheDocument()
    })
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
  })

  it('the debounced auto-select goes through the same gate (#2193 + #2194)', async () => {
    renderMcpDraft()
    // A query that filters MCP out. Had the auto-select bypassed the gate, the
    // pane would have swapped to the first survivor with no dialog at all.
    fireEvent.change(screen.getByLabelText('Search settings'), {
      target: { value: 'seat doctor' },
    })
    await waitFor(
      () => {
        expect(screen.getByTestId('settings-unsaved-switch')).toBeInTheDocument()
      },
      { timeout: SETTINGS_SEARCH_DEBOUNCE_MS * 10 },
    )
    expect(screen.getByRole('heading', { name: 'MCP servers settings' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('files')
  })

  it('an emptied add form is not an unsaved draft, so the guard stays quiet', async () => {
    renderMcpDraft()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Roles settings' })).toBeInTheDocument()
    })
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
  })
})

/** Reads the real registry the sheet acts on. */
function DraftProbe() {
  const drafts = usePendingSettingsDrafts()
  return (
    <span data-testid="draft-probe">
      {drafts.map((draft) => `${draft.section}:${draft.summary}`).join(' || ')}
    </span>
  )
}

function storedSettings(profiles: LlmProfile[]): LlmProfilesSettings {
  return {
    object: 'llm_profiles',
    profiles,
    disabled_profiles: [],
    default_llm_profile: profiles[0]?.id ?? '',
    default_is_auto: false,
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: {},
    warnings: [],
    routes: {},
    task_classes: [],
  } as unknown as LlmProfilesSettings
}

const STORED_ROW = {
  object: 'llm_profile',
  id: 'acme-us',
  source: 'config',
  namespace: 'api',
  owned_by: 'openai',
  model_type: 'chat',
  model: 'gpt-4o',
  base_url: 'https://gateway.example/v1',
  api_key_env: 'ACME_KEY',
  model_ids: ['gpt-4o', 'gpt-4o-mini'],
  prefix: 'acme/',
} as unknown as LlmProfile

describe('#2194 — every add form that owns a draft registers it', () => {
  it('plugins: a name typed into the real add form warns before the section is left', async () => {
    renderSheet({ sectionParam: 'plugins', initialSection: 'plugins' })
    fireEvent.click(screen.getByRole('button', { name: 'Add: Local MCP' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'files' } })
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    const dialog = await screen.findByTestId('settings-unsaved-switch')
    expect(dialog).toHaveTextContent('Unsaved changes in Plugins')
    expect(dialog).toHaveTextContent('plugin server you added here has not been saved')
    // The refusal did not move the pane or throw the draft away.
    expect(screen.getByLabelText('Name')).toHaveValue('files')
  })

  it('cli-agents: an opened but empty add form is silent, a typed one warns', async () => {
    renderSheet({ sectionParam: 'cli-agents', initialSection: 'cli-agents' })
    // Opened and left empty first: a form the operator merely opened has nothing
    // to lose, so this switch must not raise a dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Add CLI agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Roles settings' })).toBeInTheDocument()
    })
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()

    // Back to the pane, open it again, and type. This is the half that would pass
    // against a guard which simply warned whenever a form was open.
    fireEvent.click(screen.getByRole('button', { name: 'CLI agents' }))
    await screen.findByRole('heading', { name: 'CLI agents settings' })
    fireEvent.click(screen.getByRole('button', { name: 'Add CLI agent' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'codex' } })
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    const dialog = await screen.findByTestId('settings-unsaved-switch')
    expect(dialog).toHaveTextContent('CLI agent you added here has not been saved')
    expect(screen.getByLabelText('Name')).toHaveValue('codex')
  })

  it('llm-profiles: a name typed into the real shared add form warns', async () => {
    renderSheet({ sectionParam: 'llm-profiles', initialSection: 'llm-profiles' })
    fireEvent.click(screen.getByRole('button', { name: 'Add LLM profile' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme-us' } })
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    const dialog = await screen.findByTestId('settings-unsaved-switch')
    expect(dialog).toHaveTextContent('LLM profile you added here has not been saved')
    expect(screen.getByLabelText('Name')).toHaveValue('acme-us')
  })

  it('remotes: the real pane registers a typed field in the real registry', async () => {
    // The remote pane's add form is reached through a kind picker whose options
    // come from the server's catalogue, so this renders the REAL pane inside the
    // REAL registry boundary with the same `startAdding` entry point
    // SettingsSheet passes, and reads the product's own registry back. The
    // readout is a probe; the registrant is the pane.
    render(
      <Providers>
        <SettingsUnsavedBoundary>
          <DraftProbe />
          <RemotesCatalogPane startAdding />
        </SettingsUnsavedBoundary>
      </Providers>,
    )
    // The pane resolves its own catalogue query before it renders the form, and
    // the form itself is gated on a KIND having been picked. `startAdding` opens
    // the kind picker, so this walks the rest of the real entry path: the first
    // kind the server's catalogue offers, then the real input.
    await waitFor(() => {
      expect(
        screen
          .getAllByRole('button')
          .filter((button) =>
            (button.getAttribute('data-testid') ?? '').startsWith('remote-kind-'),
          ).length,
      ).toBeGreaterThan(0)
    })
    const kindButtons = screen
      .getAllByRole('button')
      .filter((button) => (button.getAttribute('data-testid') ?? '').startsWith('remote-kind-'))
    fireEvent.click(kindButtons[0])
    await screen.findByLabelText('Remote ID (optional)')
    expect(screen.getByTestId('draft-probe')).toHaveTextContent('')
    fireEvent.change(screen.getByLabelText('Remote ID (optional)'), {
      target: { value: 'build-box' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('draft-probe')).toHaveTextContent(
        'remotes:A remote you added here has not been saved.',
      )
    })
  })
})

describe('#2194 — a form prefilled from a stored record is not a draft', () => {
  function renderSharedForm(editing: LlmProfile | null, unsavedSection?: SettingsSection) {
    return render(
      <Providers>
        <SettingsUnsavedBoundary>
          <DraftProbe />
          <LlmProfileAddForm
            existing={storedSettings(editing ? [editing] : [])}
            editing={editing}
            unsavedSection={unsavedSection}
            onCancel={vi.fn()}
            onSaved={vi.fn()}
          />
        </SettingsUnsavedBoundary>
      </Providers>,
    )
  }

  it('an Edit nobody has typed in registers nothing, and one keystroke does', async () => {
    renderSharedForm(STORED_ROW, 'llm-profiles')
    // The form opens filled in from the stored record, so an "is any field
    // non-empty" implementation would warn here — on a form nobody has touched.
    await waitFor(() => {
      expect(screen.getByLabelText('Name')).toHaveValue('acme-us')
    })
    expect(screen.getByTestId('draft-probe')).toHaveTextContent('')
    // One keystroke and it does register, which is what makes the empty probe
    // above a measurement rather than a form that never registers at all.
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme-eu' } })
    await waitFor(() => {
      expect(screen.getByTestId('draft-probe')).toHaveTextContent(
        'llm-profiles:An LLM profile edit you started here has not been saved.',
      )
    })
  })

  it('the same form outside a settings section registers nothing at all', async () => {
    // The chat-side agent editor mounts the SAME component. Without a section it
    // must not file chat form state under a section the sheet is not showing, or
    // the sheet would warn about a pane that is not on screen.
    renderSharedForm(null)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme-us' } })
    await waitFor(() => {
      expect(screen.getByLabelText('Name')).toHaveValue('acme-us')
    })
    expect(screen.getByTestId('draft-probe')).toHaveTextContent('')
  })
})

describe('#2193 — the debounce window is one named constant', () => {
  it('is neither instant nor a spinner', () => {
    expect(SETTINGS_SEARCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(100)
    expect(SETTINGS_SEARCH_DEBOUNCE_MS).toBeLessThanOrEqual(400)
  })
})
