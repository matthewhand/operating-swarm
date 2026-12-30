/**
 * Where the role badge's class list comes from, asserted on the rendered DOM.
 *
 * The badge used to be a `<span>` written out in the rail row's own
 * `className`, so its base class and the role's colour class sat next to each
 * other in one template literal. Two backend pins read that adjacency as a
 * substring, and they went red the moment the badge became `<RoleBadgeIcon>` --
 * correctly, and for a reason no substring could see: the base class moved into
 * the component. `RoleBadgeIcon` composes `os-agent-role-badge os-role-badge`
 * with whatever the caller passes, and the caller passes the layout class and
 * the role colour. Two halves, two places, one element.
 *
 * So the contract is asserted where it is now assembled: on the element the
 * renderer produced. That also makes it stronger than what it replaces, because
 * it pins all three facts together -- the component contributes the base class,
 * the row contributes the role colour, and the row itself carries neither.
 *
 * A substring check could not tell those apart. `os-agent-role-badge` appears
 * elsewhere in the same renderer (a nested tile's own badge), and
 * `roleCssClass(role)` appears in unrelated contexts, so both needles stayed
 * satisfiable by the wrong element.
 *
 * Why it also cannot be checked from python: the class list does not exist until
 * a component runs. `tests/helpers/ts_source.py` declines to read JSX for the
 * same reason and points here.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { RoleBadgeIcon } from '../RoleBadgeIcon'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { roleCssClass } from '../../lib/agentRoles'

const BASE = 'os-agent-role-badge'

/** The base class the component owns, independent of any caller's `className`. */
const OWNED_BY_COMPONENT = [BASE, 'os-role-badge']

const blueprints = [
  {
    id: 'cos_agent',
    object: 'blueprint' as const,
    name: 'Pat Chief',
    description: 'Oversees operations and strategic goals',
    role: 'chief_of_staff',
    installed: true,
    compiled: true,
    rail: true,
  },
  {
    id: 'support_agent',
    object: 'blueprint' as const,
    name: 'Sam Support',
    description: 'Answers questions',
    role: 'support',
    installed: true,
    compiled: true,
    rail: true,
  },
]

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('team_rosters') || url.includes('team-rosters')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    if (url.includes('/v1/cli-agents') || url.includes('/v1/herdr-agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [], clis: [], rail: [] }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: blueprints }) } as Response
  })
}

function railRow(name: RegExp): Promise<HTMLElement> {
  return screen
    .findByRole('navigation', { name: 'Agent list' })
    .then((list) => within(list as HTMLElement).findByRole('link', { name }))
}

describe('the role badge class list is assembled, not spelled', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
  })

  it('the component owns the base classes even with no caller className', () => {
    // The half the row no longer says. If this stops holding, every caller that
    // relied on the component supplying them silently loses their styling, and
    // a substring pin over the caller's source would not notice.
    const { container } = render(<RoleBadgeIcon role="support" label="Support" />)
    const badge = container.querySelector(`.${BASE}`)
    expect(badge, 'the component no longer renders the badge class at all').not.toBeNull()
    for (const owned of OWNED_BY_COMPONENT) {
      expect(badge, `the component dropped ${owned}`).toHaveClass(owned)
    }
  })

  it("a caller's classes are added to the base, never substituted for it", () => {
    const { container } = render(
      <RoleBadgeIcon role="support" label="Support" className="shrink-0 os-agent-role-support" />,
    )
    const badge = container.querySelector(`.${BASE}`) as HTMLElement
    for (const owned of OWNED_BY_COMPONENT) {
      expect(badge).toHaveClass(owned)
    }
    expect(badge).toHaveClass('shrink-0')
    expect(badge).toHaveClass(roleCssClass('support'))
  })

  it('the rail row gets base, role colour and layout class on the badge, and none of it on the row', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chat']}>
          <AgentSidebar open />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    const row = await railRow(/Pat Chief/i)
    const badge = row.querySelector(`.${BASE}`)
    expect(badge, 'the agent row renders no role badge').not.toBeNull()

    // The role colour is on the badge, and it is the role's OWN class -- read
    // from the module rather than spelled here, so a change to how a role maps
    // to a class moves this assertion with it instead of breaking it.
    expect(badge, 'the badge lost the role colour class').toHaveClass(roleCssClass('chief_of_staff'))
    // The badge keeps a layout class: it is a flex sibling on the name line, and
    // a shrinkable sibling is how the time got evicted from that line.
    expect(badge, 'the badge is shrinkable again').toHaveClass('shrink-0')
    expect(badge, 'the role is not announced as data-role, so no per-role rule matches').toHaveAttribute(
      'data-role',
      'chief_of_staff',
    )

    // REQ-67: role colour belongs on the badge only. A role class on the ROW is
    // a fill on the whole row, which is the thing that was retired.
    const roleClassesOnRow = [...row.classList].filter((c) => c.startsWith('os-agent-role-'))
    expect(roleClassesOnRow, 'the rail row itself is wearing a role colour class').toEqual([])
  })

  it('each role reaches the badge as its own class, not one hard-coded colour', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chat']}>
          <AgentSidebar open />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    const chief = (await railRow(/Pat Chief/i)).querySelector(`.${BASE}`) as HTMLElement
    const support = (await railRow(/Sam Support/i)).querySelector(`.${BASE}`) as HTMLElement

    expect(chief).toHaveClass(roleCssClass('chief_of_staff'))
    expect(support).toHaveClass(roleCssClass('support'))
    // Two different roles, two different classes -- and neither picked up the
    // other's. A single hard-coded class in the row would satisfy both of the
    // assertions above and fail this one.
    expect(chief.classList.contains(roleCssClass('support'))).toBe(false)
    expect(support.classList.contains(roleCssClass('chief_of_staff'))).toBe(false)
  })
})