/**
 * #2059 — the edit-agent sandbox chooser.
 *
 * The `<select>` this replaces could not name a machine, could not reach
 * Settings, and offered "Follow global Settings" as if that were a sandbox.
 * These assertions are on the RENDERED control: roles and accessible names from
 * the accessibility tree, the value the pane stages, the persisted PATCH body,
 * and the live cascade read out of the real stylesheet. Nothing here reads the
 * component's source, and nothing asserts a class name as a proxy for a
 * behaviour — the one place a stylesheet property matters (a long machine name at
 * 1.5x text) is checked by asking the SHEET which selectors single-line a node,
 * then asking the DOM whether the name matches any of them.
 *
 * What is NOT asserted here, and cannot be: that the popup is not clipped, does
 * not overlap the sheet, or is reachable by a pointer — jsdom has no layout
 * engine. The reason this control is in-flow rather than portalled is written in
 * `SandboxChooser.tsx`: the host is a native `<dialog>`, and a body-portalled
 * popup would be inert inside it in a real browser, which no test here could see.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import SandboxChooser, { SANDBOX_INHERIT } from '../SandboxChooser'
import { OPEN_SETTINGS_EVENT, type OpenSettingsDetail } from '../settings/kernel'
import {
  declarations,
  readCssSource,
  ruleBodies,
  selectors,
} from '../../lib/__tests__/helpers/cssRules'

const SETTINGS = {
  object: 'sandbox_settings',
  provider: 'bare_metal',
  enable_sandbox_tools: true,
  timeout_seconds: 30,
  work_dir: '',
  dangerous_confirmed: false,
  providers: [
    { id: 'none', label: 'None (default)', description: 'No sandbox tools attached.' },
    {
      id: 'bare_metal',
      label: 'Bare metal host',
      description: 'Execute directly on this host.',
      dangerous: true,
      requires: ['confirm_dangerous'],
    },
    { id: 'workstation', label: 'Workstation', description: 'A named execution machine.' },
  ],
}

/** A machine label with no spaces in it — the shape that overflows a narrow sheet. */
const LONG_LABEL = 'build-runner-eu-west-2-microvm-pool-017-cluster-primary'

interface StubRoutes {
  settings?: unknown
  settingsStatus?: number
  settingsError?: string
  neverSettles?: boolean
  probe?: (provider: string) => { ok: boolean; detail: string; [key: string]: unknown }
}

function stubFetch(routes: StubRoutes) {
  const calls: { url: string; method: string; body: unknown }[] = []
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method || 'GET').toUpperCase()
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    if (url.includes('/v1/settings/sandbox/test')) {
      const provider = String((init?.body ? JSON.parse(String(init.body)) : {}).provider)
      const result = routes.probe?.(provider) ?? { ok: true, detail: 'ok', latency_ms: 12 }
      return { ok: true, status: 200, json: async () => ({ provider, ...result }) }
    }
    if (url.includes('/v1/settings/sandbox/')) {
      if (routes.neverSettles) return new Promise(() => {})
      if (routes.settingsError) {
        return {
          ok: false,
          status: routes.settingsStatus ?? 503,
          json: async () => ({ error: routes.settingsError }),
        }
      }
      return { ok: true, status: 200, json: async () => routes.settings ?? SETTINGS }
    }
    return { ok: true, status: 200, json: async () => ({ data: [], profiles: [] }) }
  })
  vi.stubGlobal('fetch', impl)
  return calls
}

function renderChooser(value = SANDBOX_INHERIT) {
  const onSelect = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  const utils = render(
    <QueryClientProvider client={client}>
      <SandboxChooser value={value} onSelect={onSelect} />
    </QueryClientProvider>,
  )
  return { ...utils, onSelect, client }
}

async function openChooser(): Promise<HTMLElement> {
  fireEvent.click(screen.getByTestId('sandbox-opt-in'))
  return screen.findByTestId('sandbox-chooser-list')
}

/**
 * The trigger's `aria-describedby` target — the collapsed hint. Read by id
 * because the inherit row repeats "Inherits <provider> from Settings." in the
 * list, and a text query for that sentence would match both.
 */
function hintText(): string {
  const hint = document.getElementById('sandbox-chooser-hint')
  expect(hint).not.toBeNull()
  return hint?.textContent ?? ''
}

/**
 * `selectors()` returns each prelude as it sits in the file, which means a rule
 * written under a comment arrives with that comment glued to the front — and
 * `ruleBodies()` matches a selector as a whole compound, so the glued form finds
 * no body. This sheet documents every rule it owns, so the fix is to strip the
 * comment and ask about the selector.
 */
function withoutLeadingComment(selector: string): string {
  return selector.replace(/^[\s\S]*?\*\//, '').trim()
}

describe('#2059 sandbox chooser', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('lists every configured sandbox by name, with the provider that backs each one', async () => {
    stubFetch({})
    renderChooser()

    const list = await openChooser()
    const options = within(list).getAllByRole('option')
    expect(options.map((o) => o.getAttribute('data-sandbox-value'))).toEqual([
      SANDBOX_INHERIT,
      'none',
      'bare_metal',
      'workstation',
    ])
    // The operator-facing name, and the provider identifier under it: the pair
    // is what tells a bare-metal entry from a SaaS one. A list of ids (what the
    // `<select>` had) cannot.
    expect(within(options[2]).getByText('Bare metal host')).toBeInTheDocument()
    expect(within(options[2]).getByText('bare_metal')).toBeInTheDocument()
    expect(within(options[3]).getByText('Workstation')).toBeInTheDocument()
    expect(within(options[3]).getByText('workstation')).toBeInTheDocument()
    expect(list).toHaveAttribute('aria-labelledby', 'sandbox-chooser-label')
    expect(screen.getByText('Sandbox tools')).toBeInTheDocument()
  })

  it('keeps inheritance distinguishable from picking the deployment default', async () => {
    stubFetch({})
    // Settings' own provider is `bare_metal` and the agent inherits it.
    const { unmount } = renderChooser(SANDBOX_INHERIT)
    const list = await openChooser()

    const inherit = within(list).getByTestId(`sandbox-option-${SANDBOX_INHERIT}`)
    const bareMetal = within(list).getByTestId('sandbox-option-bare_metal')
    // Selection sits on the inherit row, and inherit NAMES the provider it
    // defers to instead of repeating that provider's own label — so the two
    // options never read as the same sentence.
    expect(inherit).toHaveAttribute('aria-selected', 'true')
    expect(bareMetal).toHaveAttribute('aria-selected', 'false')
    expect(inherit).toHaveTextContent('Follow Settings')
    expect(inherit).toHaveTextContent('Inherits Bare metal host from Settings.')
    // "Is the deployment default" is a different statement from "is in effect",
    // and the deployment default is badged as such on its own row.
    expect(within(bareMetal).getByText('Settings default')).toBeInTheDocument()
    expect(within(bareMetal).queryByText('In effect')).toBeNull()

    // Collapsed, inheritance says so in words and in its accessible name.
    const inheritedTrigger = screen.getByTestId('sandbox-opt-in')
    expect(inheritedTrigger).toHaveAccessibleName('Sandbox tools: Follow Settings')
    await waitFor(() => expect(hintText()).toContain('Inherits Bare metal host from Settings.'))
    unmount()

    // The SAME provider, chosen explicitly. Different intent, so the collapsed
    // control stops claiming inheritance and the value handed back is the
    // provider id — which is what persists as an override rather than a clear.
    const chosen = renderChooser('bare_metal')
    const chosenTrigger = await screen.findByTestId('sandbox-opt-in')
    fireEvent.click(chosenTrigger)
    await screen.findByTestId('sandbox-chooser-list')
    fireEvent.keyDown(screen.getByTestId('sandbox-option-bare_metal'), { key: 'Escape' })
    await waitFor(() => expect(chosenTrigger).toHaveAccessibleName('Sandbox tools: Bare metal host'))
    expect(hintText()).toContain('This agent only — overrides Settings (Bare metal host).')
    expect(hintText()).not.toContain('Inherits')
    chosen.unmount()

    // And clicking the default's row from the inherited state yields that
    // provider id, not the inherit token: the two intents stay two values.
    const again = renderChooser(SANDBOX_INHERIT)
    const againList = await openChooser()
    fireEvent.click(within(againList).getByTestId('sandbox-option-bare_metal'))
    expect(again.onSelect).toHaveBeenCalledWith('bare_metal')
    expect(again.onSelect).not.toHaveBeenCalledWith(SANDBOX_INHERIT)
  })

  it('marks the explicitly chosen provider as in effect rather than inherited', async () => {
    stubFetch({})
    const { onSelect } = renderChooser(SANDBOX_INHERIT)
    const list = await openChooser()

    fireEvent.click(within(list).getByTestId('sandbox-option-bare_metal'))

    expect(onSelect).toHaveBeenCalledWith('bare_metal')
    expect(onSelect).not.toHaveBeenCalledWith(SANDBOX_INHERIT)
  })

  it('says which provider the agent is on, in the collapsed control', async () => {
    stubFetch({})
    renderChooser('bare_metal')
    const trigger = screen.getByTestId('sandbox-opt-in')
    // Collapsed, before anything has been read: the token stands in, and it is
    // emphatically NOT "Follow Settings".
    expect(trigger).toHaveAccessibleName('Sandbox tools: bare_metal')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    // Open once and close again. The popup read the set and reported it back, so
    // the collapsed control now names the machine and the provider it defers to —
    // which is the answer `'settings'` used to gesture at.
    fireEvent.click(trigger)
    await screen.findByTestId('sandbox-chooser-list')
    fireEvent.keyDown(screen.getByTestId('sandbox-option-bare_metal'), { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveAccessibleName('Sandbox tools: Bare metal host'))
    expect(hintText()).toContain('This agent only — overrides Settings (Bare metal host).')
  })

  it('never answers "Follow Settings" for a value that is not inheriting', () => {
    // No payload yet: there is no label for this provider, so the raw token
    // stands in. Falling back to the inherit label here would collapse the two
    // intents in exactly the state where the operator cannot see the list.
    stubFetch({ neverSettles: true })
    renderChooser('bare_metal')
    const trigger = screen.getByTestId('sandbox-opt-in')
    expect(trigger).toHaveAccessibleName('Sandbox tools: bare_metal')
    expect(trigger).toHaveTextContent('bare_metal')
  })

  it('shows an unreachable sandbox as unreachable, still listed, and still selectable', async () => {
    stubFetch({
      probe: (provider) =>
        provider === 'bare_metal'
          ? {
              ok: false,
              detail: 'connection refused',
              classification: 'network',
              operator_hint: 'check the route to this host',
            }
          : { ok: true, detail: 'ok', latency_ms: 31 },
    })
    const { onSelect } = renderChooser(SANDBOX_INHERIT)
    const list = await openChooser()

    fireEvent.click(screen.getByTestId('sandbox-chooser-check'))
    await waitFor(() =>
      expect(screen.getByTestId('sandbox-status-bare_metal')).toHaveTextContent('Unreachable'),
    )

    // Present, marked, and NOT dropped: "not in the list" and "it's down" are
    // different problems with different fixes.
    const bareMetal = within(list).getByTestId('sandbox-option-bare_metal')
    expect(bareMetal).toBeInTheDocument()
    expect(within(bareMetal).getByText(/Unreachable — connection refused/)).toBeInTheDocument()
    expect(within(bareMetal).getByText(/\[network\]/)).toBeInTheDocument()
    // The failure is not colour-only: the status is text, and the summary is a
    // live region naming the machine.
    expect(screen.getByTestId('sandbox-chooser-status')).toHaveTextContent(
      'Bare metal host unreachable',
    )
    expect(screen.getByTestId('sandbox-status-none')).toHaveTextContent('Reachable (31 ms)')

    // Selectable: a config value records intent, not a health snapshot.
    fireEvent.click(bareMetal)
    expect(onSelect).toHaveBeenCalledWith('bare_metal')
  })

  it('keeps availability unchecked for a shared preview without probing the host', async () => {
    const calls = stubFetch({ settings: { ...SETTINGS, read_only: true } })
    const { onSelect } = renderChooser(SANDBOX_INHERIT)
    await openChooser()
    const option = await screen.findByTestId('sandbox-option-bare_metal')
    expect(option).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(option)
    option.focus()
    fireEvent.keyDown(option, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
    const check = screen.getByTestId('sandbox-chooser-check')
    expect(check).toBeDisabled()
    fireEvent.click(check)
    expect(calls.filter((c) => c.url.includes('/test'))).toHaveLength(0)
    expect(screen.queryByTestId('sandbox-status-bare_metal')).toBeNull()
  })

  it('never probes on its own — availability stays unchecked until asked', async () => {
    const calls = stubFetch({})
    renderChooser(SANDBOX_INHERIT)
    await openChooser()
    await waitFor(() => expect(screen.getByTestId('sandbox-chooser-list')).toBeInTheDocument())
    expect(calls.filter((c) => c.url.includes('/test'))).toHaveLength(0)
    expect(screen.queryByTestId('sandbox-status-none')).toBeNull()
  })

  it('routes into the Sandboxes settings pane, and says so even when nothing is configured', async () => {
    const seen: OpenSettingsDetail[] = []
    window.addEventListener(OPEN_SETTINGS_EVENT, (event) => {
      seen.push((event as CustomEvent<OpenSettingsDetail>).detail)
    })
    stubFetch({ settings: { ...SETTINGS, provider: 'none', providers: [] } })
    renderChooser(SANDBOX_INHERIT)
    const list = await openChooser()

    // The empty state is a route, not a shrug.
    expect(screen.getByTestId('sandbox-chooser-empty')).toHaveTextContent(
      'No sandbox is configured yet',
    )
    // Inheritance is still offered, because it is still the answer.
    expect(within(list).getByTestId(`sandbox-option-${SANDBOX_INHERIT}`)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('sandbox-chooser-settings'))
    expect(seen).toEqual([{ section: 'sandboxes' }])
    // Leaving for Settings closes the chooser rather than stranding it open
    // behind the sheet that just opened.
    expect(screen.queryByTestId('sandbox-chooser-popup')).toBeNull()
  })

  it('says loading, and keeps the route into Settings while it does', async () => {
    stubFetch({ neverSettles: true })
    renderChooser(SANDBOX_INHERIT)
    fireEvent.click(screen.getByTestId('sandbox-opt-in'))
    expect(await screen.findByTestId('sandbox-chooser-loading')).toHaveTextContent(
      'Loading configured sandboxes',
    )
    // An empty list is not what "still loading" looks like.
    expect(screen.queryByTestId('sandbox-chooser-list')).toBeNull()
    expect(screen.queryByTestId('sandbox-chooser-empty')).toBeNull()
    expect(screen.getByTestId('sandbox-chooser-settings')).toBeInTheDocument()
  })

  it('says error, and never shows an error as an empty list', async () => {
    stubFetch({ settingsError: 'sandbox settings unavailable' })
    renderChooser(SANDBOX_INHERIT)
    fireEvent.click(screen.getByTestId('sandbox-opt-in'))
    const error = await screen.findByTestId('sandbox-chooser-error')
    expect(within(error).getByRole('alert')).toHaveTextContent('sandbox settings unavailable')
    expect(within(error).getByTestId('sandbox-chooser-retry')).toBeInTheDocument()
    // A failed read must not masquerade as "you have no sandboxes".
    expect(screen.queryByTestId('sandbox-chooser-empty')).toBeNull()
    expect(screen.queryByTestId('sandbox-chooser-list')).toBeNull()
    expect(screen.getByTestId('sandbox-chooser-settings')).toBeInTheDocument()
  })

  it('reads the set from the same query the Sandboxes settings pane uses', async () => {
    const calls = stubFetch({})
    const { client } = renderChooser(SANDBOX_INHERIT)
    await openChooser()
    await waitFor(() => expect(screen.getByTestId('sandbox-chooser-list')).toBeInTheDocument())

    // One cache entry under the shared key: the chooser did not invent a second
    // query, so the two surfaces cannot hold two different lists.
    expect(client.getQueryData(['settings-sandbox'])).toEqual(SETTINGS)
    expect(calls.filter((c) => c.url.includes('/v1/settings/sandbox/'))).toHaveLength(1)
  })

  describe('keyboard', () => {
    it('opens onto the current choice, moves with arrows without choosing, and commits on Enter', async () => {
      stubFetch({})
      const { onSelect } = renderChooser(SANDBOX_INHERIT)
      fireEvent.click(screen.getByTestId('sandbox-opt-in'))
      const inherit = await screen.findByTestId(`sandbox-option-${SANDBOX_INHERIT}`)
      const none = screen.getByTestId('sandbox-option-none')
      const bareMetal = screen.getByTestId('sandbox-option-bare_metal')

      // Initial focus is the current choice, not blindly the first row.
      expect(document.activeElement).toBe(inherit)

      fireEvent.keyDown(inherit, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(none)
      fireEvent.keyDown(none, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(bareMetal)
      const workstation = screen.getByTestId('sandbox-option-workstation')
      fireEvent.keyDown(bareMetal, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(workstation)
      // Navigating is not choosing: walking the list staged nothing.
      expect(onSelect).not.toHaveBeenCalled()

      fireEvent.keyDown(workstation, { key: 'Enter' })
      expect(onSelect).toHaveBeenCalledWith('workstation')
      expect(screen.queryByTestId('sandbox-chooser-popup')).toBeNull()
    })

    it('wraps Home, End and Tab inside the popup instead of walking out of it', async () => {
      stubFetch({})
      renderChooser(SANDBOX_INHERIT)
      fireEvent.click(screen.getByTestId('sandbox-opt-in'))
      const inherit = await screen.findByTestId(`sandbox-option-${SANDBOX_INHERIT}`)
      const checkButton = screen.getByTestId('sandbox-chooser-check')
      const settingsButton = screen.getByTestId('sandbox-chooser-settings')

      fireEvent.keyDown(inherit, { key: 'End' })
      expect(document.activeElement).toBe(settingsButton)
      // Tab from the last contained node wraps to the first, and Tab is consumed
      // (cancelled), so the browser never advances past the popup.
      expect(fireEvent.keyDown(settingsButton, { key: 'Tab' })).toBe(false)
      expect(document.activeElement).toBe(inherit)
      expect(fireEvent.keyDown(inherit, { key: 'Tab', shiftKey: true })).toBe(false)
      expect(document.activeElement).toBe(settingsButton)
      // Arrows walk the same nodes in the same order, wrap included.
      fireEvent.keyDown(settingsButton, { key: 'ArrowUp' })
      expect(document.activeElement).toBe(checkButton)
      fireEvent.keyDown(checkButton, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(settingsButton)
      expect(fireEvent.keyDown(settingsButton, { key: 'Home' })).toBe(false)
      expect(document.activeElement).toBe(inherit)
      // ↑ from the first row wraps to the last contained node, not out of the
      // popup and not to nothing.
      fireEvent.keyDown(inherit, { key: 'ArrowUp' })
      expect(document.activeElement).toBe(settingsButton)
    })

    it('closes on Escape, mutates nothing, and hands focus back to the trigger', async () => {
      const calls = stubFetch({})
      const { onSelect } = renderChooser('bare_metal')
      const trigger = screen.getByTestId('sandbox-opt-in')
      fireEvent.click(trigger)
      const bareMetal = await screen.findByTestId('sandbox-option-bare_metal')
      fireEvent.keyDown(bareMetal, { key: 'ArrowUp' })

      // `false` from fireEvent is "the keydown was cancelled", which is what
      // stops the host <dialog> closing on Escape. jsdom has no UA Escape →
      // dialog-close, so the cause is asserted rather than the effect.
      expect(fireEvent.keyDown(bareMetal, { key: 'Escape' })).toBe(false)

      expect(screen.queryByTestId('sandbox-chooser-popup')).toBeNull()
      expect(document.activeElement).toBe(trigger)
      // Nothing was chosen and nothing was written.
      expect(onSelect).not.toHaveBeenCalled()
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0)
    })

    it('closes when the pointer lands outside it', async () => {
      stubFetch({})
      renderChooser(SANDBOX_INHERIT)
      fireEvent.click(screen.getByTestId('sandbox-opt-in'))
      await screen.findByTestId('sandbox-chooser-list')
      fireEvent.mouseDown(document.body)
      expect(screen.queryByTestId('sandbox-chooser-popup')).toBeNull()
    })
  })

  it('conveys the selected state without relying on colour', async () => {
    stubFetch({})
    renderChooser(SANDBOX_INHERIT)
    const list = await openChooser()
    const inherit = within(list).getByTestId(`sandbox-option-${SANDBOX_INHERIT}`)
    const bareMetal = within(list).getByTestId('sandbox-option-bare_metal')

    // Selected: the accessibility state, and a word.
    expect(inherit).toHaveAttribute('aria-selected', 'true')
    expect(inherit).toHaveAttribute('aria-current', 'true')
    expect(within(inherit).getByText('In effect')).toBeInTheDocument()
    expect(inherit.querySelector('svg')).not.toBeNull()

    // Not selected: neither the word nor the glyph. No colour is load-bearing
    // anywhere, so the difference survives a monochrome / high-contrast render.
    expect(bareMetal).toHaveAttribute('aria-selected', 'false')
    expect(bareMetal).not.toHaveAttribute('aria-current')
    expect(within(bareMetal).queryByText('In effect')).toBeNull()
    expect(bareMetal.querySelector('svg')).toBeNull()
  })

  it('renders a long machine name whole, and nothing single-lines it', async () => {
    stubFetch({
      settings: {
        ...SETTINGS,
        providers: [
          ...SETTINGS.providers,
          { id: 'longpool', label: LONG_LABEL, description: 'Pool of build machines.' },
        ],
      },
    })
    // The agent is ON the long-named sandbox, so the name has to survive in both
    // places it is read: the collapsed control (the narrowest box in the pane)
    // and the row in the list.
    renderChooser('longpool')
    const trigger = screen.getByTestId('sandbox-opt-in')
    fireEvent.click(trigger)
    const list = await screen.findByTestId('sandbox-chooser-list')
    const row = within(list).getByTestId('sandbox-option-longpool')
    const name = row.querySelector('.os-sandbox-chooser__name') as HTMLElement

    // The whole label is in the DOM: nothing truncated it in JS either.
    expect(name.textContent).toBe(LONG_LABEL)
    expect(name).toBeInTheDocument()

    // And nothing in the SHEET single-lines it. Computed from the parsed
    // stylesheet — every selector that declares `white-space: nowrap` or an
    // ellipsis — then asked against the DOM from the name up to the list AND from
    // the trigger's label up to the control's root, so this goes red if a
    // `truncate` is ever added to either. That is the 1.5x-text failure jsdom
    // cannot measure and `measure:ci` does not cover for this surface.
    const sheet = readCssSource()
    const singleLine = selectors(sheet).filter((selector) =>
      ruleBodies(sheet, withoutLeadingComment(selector)).some((body) => {
        const decls = declarations(body)
        return decls['white-space'] === 'nowrap' || decls['text-overflow'] === 'ellipsis'
      }),
    )
    expect(singleLine.length).toBeGreaterThan(0)
    const roots: Array<[HTMLElement, HTMLElement]> = [
      [name, list],
      [
        trigger.querySelector('.os-sandbox-chooser__name') as HTMLElement,
        screen.getByTestId('sandbox-chooser'),
      ],
    ]
    for (const [start, root] of roots) {
      expect(start, 'the long name is rendered somewhere to measure').not.toBeNull()
      let node: HTMLElement | null = start
      while (node && root.contains(node)) {
        const matched = singleLine.filter((selector) => {
          try {
            return node?.matches(selector)
          } catch {
            // A selector jsdom's engine cannot parse is not evidence either way.
            return false
          }
        })
        expect(matched, `${node.tagName}.${node.className} matches a single-line rule`).toEqual([])
        node = node.parentElement
      }
    }

    // Collapsed, with the set read, the trigger carries the whole name too.
    fireEvent.keyDown(row, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveAccessibleName(`Sandbox tools: ${LONG_LABEL}`))
    expect(
      (trigger.querySelector('.os-sandbox-chooser__name') as HTMLElement).textContent,
    ).toBe(LONG_LABEL)
  })
})

it('describes inherited unavailable Docker honestly without adding a selectable Docker option', async()=>{
  stubFetch({settings:{...SETTINGS,provider:'none',enable_sandbox_tools:false,unavailable_provider:{id:'docker',label:'Docker',detail:'not available',operator_hint:'Configure an isolated runtime'}}})
  renderChooser()
  const popup=await openChooser()
  expect(await within(popup).findByText('Docker is unavailable. Inherited execution tools are disabled.')).toBeVisible()
  expect(screen.getByText('Docker is unavailable. Inherited execution tools are disabled.',{selector:'#sandbox-chooser-hint'})).toBeVisible()
  expect(within(popup).queryByTestId('sandbox-option-docker')).toBeNull()
})
