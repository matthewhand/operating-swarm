/**
 * The "Group chat" rename is all-or-nothing, and #1904 made it one name too
 * many.
 *
 * A partial rename is worse than none: the operator sees "Groups" in the rail
 * and "Group chat lead" in the composer and concludes the product has two
 * names for one thing. So this file renders each surface that carries the old
 * word and asserts both halves — the new word is there, and the old one is
 * gone from *everything the operator can perceive*: text content, button and
 * link labels, placeholders, titles, and `aria-label` / `aria-describedby`
 * values (which a screen reader announces but no text assertion would see).
 *
 * What #1904 changed, and why this file follows
 * ---------------------------------------------
 * #1881 renamed "Group chat" to "Groups" everywhere, which left **one**
 * display word doing three unrelated jobs: the composer's grouping editor, the
 * rail, and the LLM-profile alias registry this file's `TeamsSheet` describe
 * block renders. An alias is one seat's model profile under a second name —
 * it has no relation between members and groups nothing — so calling it a
 * "Group" is the collision #1904 was raised to remove, and `docs/GLOSSARY.md`
 * had already resolved this surface to "Profile" and written "Do not call
 * those aliases a Team."
 *
 * So the alias sheet now says "Profiles", and the assertions below are
 * *updated, not relaxed*: they still pin a specific name to every perceivable
 * string, and `expectNoSharedGroupWord` adds the stronger half that the old
 * rename could not state — this surface never reads the bare word "Group" at
 * all, because no grouping and no alias shares it any more. The composer and
 * the add-bot menu genuinely are grouping surfaces, so they keep saying
 * "Group"; they are unchanged here and by this PR.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AddBotMenu, { ADD_BOT_MENU_CREATE_GROUP_TESTID, ADD_BOT_MENU_PANEL_TESTID, ADD_BOT_MENU_TRIGGER_TESTID } from '../AddBotMenu'
import TeamComposer from '../TeamComposer'
import TeamsSheet from '../overlays/TeamsSheet'
import { ToastProvider } from '../DaisyUI'
import { PROFILE, PROFILES_LOWER } from '../../lib/rigLabels'

// Only the alias registry is stubbed; everything else the composer imports
// from the api module stays real so its own fetches still exercise the stub.
const { fetchTeamsMock } = vi.hoisted(() => ({
  fetchTeamsMock: vi.fn(async () => ({ object: 'list', data: [] as unknown[] })),
}))

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return { ...actual, fetchTeams: (...args: unknown[]) => fetchTeamsMock(...(args as [])) }
})

const OLD_WORD = /group chats?/i
/**
 * The bare word that named a profile alias and both roster relations at once.
 * Matched case-insensitively on word boundaries so a longer name built from
 * it ("Concurrent group") is not a false positive on a surface that really
 * is a grouping.
 */
const SHARED_WORD = /\bgroups?\b/i

const AGENTS = [
  { id: 'jeeves', name: 'Jeeves', kind: 'api', source: 'blueprint:jeeves' },
  { id: 'codey', name: 'Codey', kind: 'api', source: 'blueprint:codey' },
]

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

const SAVED_ROSTER = {
  id: 'squad',
  object: 'team_roster',
  name: 'Squad',
  members: [{ id: 'jeeves', name: 'Jeeves', kind: 'api', role: 'default', source: 'blueprint:jeeves' }],
  wires: { handoff: true, as_tool: true },
  tools: [],
  chief_of_staff_id: null,
  chief_of_staff_instructions: '',
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/team-agents')) return json({ object: 'list', data: AGENTS })
      if (url.includes('/v1/team-rosters')) return json({ object: 'list', data: [SAVED_ROSTER] })
      if (url.includes('/v1/mcp-plugins')) {
        return json({ object: 'mcp_plugins', scope: 'user', servers: [] })
      }
      if (url.includes('/v1/marketplace')) {
        return json({
          object: 'marketplace_catalog',
          kind: 'teams',
          sources: ['os_team_pack'],
          external: true,
          items: [],
          warnings: [],
        })
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }),
  )
}

function withClient(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>{node}</ToastProvider>
    </QueryClientProvider>,
  )
}

/**
 * Every string a screen reader or a sighted operator can perceive out of the
 * rendered tree. `textContent` alone misses accessible names, which is how
 * the old wording survived in the first place.
 */
function perceivableStrings(root: ParentNode): string[] {
  const out: string[] = [root.textContent ?? '']
  for (const el of root.querySelectorAll('*')) {
    for (const attr of ['aria-label', 'aria-describedby', 'aria-placeholder', 'title', 'placeholder', 'alt']) {
      const value = el.getAttribute(attr)
      if (value) out.push(value)
    }
  }
  return out
}

function expectNoOldWord(root: ParentNode, surface: string) {
  const offenders = perceivableStrings(root).filter((text) => OLD_WORD.test(text))
  expect(offenders, `${surface} still says "group chat"`).toEqual([])
}

/**
 * Nothing on this surface may read "Group"/"Groups" at all. Before #1904 the
 * alias sheet and both roster relations were rendered by one exported constant,
 * so the word could not be forbidden here without forbidding it from the
 * groupings too. Each grouping now has its own name
 * (`lib/groupingTaxonomy.ts`), which is what makes this assertion possible.
 */
function expectNoSharedGroupWord(root: ParentNode, surface: string) {
  const offenders = perceivableStrings(root).filter((text) => SHARED_WORD.test(text))
  expect(offenders, `${surface} still reads the shared word "Group"`).toEqual([])
}

describe('the composer names the object "Groups"', () => {
  beforeEach(stubFetch)
  afterEach(() => vi.unstubAllGlobals())

  it('renames every label the operator reads', async () => {
    const { container } = withClient(<TeamComposer isOpen onClose={() => {}} />)

    expect(await screen.findByRole('heading', { name: 'Groups' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create group' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Group name' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Select group' })).toBeInTheDocument()
    const picker = screen.getByRole('combobox', { name: 'Select group' })
    expect(await within(picker).findByRole('option', { name: /^Squad/ })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Saved groups' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('team-cos-fieldset')).getByText('Group lead')).toBeInTheDocument()
    expect(screen.getByText('Group members')).toBeInTheDocument()
    expect(screen.getByText(/Build a group: add API, CLI, and remote agents/i)).toBeInTheDocument()

    expectNoOldWord(container, 'TeamComposer')
  })

  it('renames the group avatar label once members exist', async () => {
    const { container } = withClient(<TeamComposer isOpen onClose={() => {}} />)
    const available = await screen.findByRole('list', { name: /available agents list/i })
    const row = within(available).getByText('Jeeves').closest('li') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Add' }))

    expect(screen.getByLabelText('1 member in this group')).toBeInTheDocument()
    expectNoOldWord(container, 'TeamComposer with members')
  })
})

describe('the alias registry sheet names the object "Profiles"', () => {
  afterEach(() => {
    fetchTeamsMock.mockResolvedValue({ object: 'list', data: [] })
    vi.unstubAllGlobals()
  })

  it('renames the heading, the create flow, and the empty state', async () => {
    const { container } = withClient(<TeamsSheet isOpen onClose={() => {}} />)

    expect(await screen.findByText('Profiles')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: `+ New ${PROFILE}` })).toHaveTextContent(
      `New ${PROFILE}`,
    )
    expect(await screen.findByText(/No profiles registered yet/i)).toBeInTheDocument()
    expect(screen.getByText('Operator registry')).toBeInTheDocument()
    expect(
      screen.getByText(/Registered profiles\. Each is one seat's model profile under a second name\./),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: `+ New ${PROFILE}` }))
    const dialog = await screen.findByRole('dialog', { name: `New ${PROFILE}` })
    expect(within(dialog).getByLabelText(`${PROFILE} name`)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: `Create ${PROFILE}` })).toBeInTheDocument()

    expectNoOldWord(container, 'TeamsSheet (empty)')
    // The stronger half: this surface holds no grouping, so it must not borrow
    // the grouping word. Before #1904 the same constant rendered both.
    expectNoSharedGroupWord(container, 'TeamsSheet (empty)')
  })

  it('renames the populated list and its accessible name', async () => {
    fetchTeamsMock.mockResolvedValue({
      object: 'list',
      data: [{ id: 'lab', object: 'team', description: 'Lab work', llm_profile: 'default' }],
    })
    const { container } = withClient(<TeamsSheet isOpen onClose={() => {}} />)

    expect(
      await screen.findByRole('list', { name: `Registered ${PROFILES_LOWER}` }),
    ).toBeInTheDocument()
    expectNoOldWord(container, 'TeamsSheet (populated)')
    expectNoSharedGroupWord(container, 'TeamsSheet (populated)')
  })
})

describe('the add-bot menu names the object "Groups"', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('offers "Create group" and nothing that says "group chat"', () => {
    const { container } = render(
      <AddBotMenu
        agents={[{ id: 'codey', label: 'Codey' }]}
        onCreateBot={vi.fn()}
        onCreateGroupChat={vi.fn()}
        onStartChat={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId(ADD_BOT_MENU_TRIGGER_TESTID))

    expect(within(screen.getByTestId(ADD_BOT_MENU_PANEL_TESTID)).getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveTextContent(
      'Create group',
    )
    expectNoOldWord(container, 'AddBotMenu')
  })
})
