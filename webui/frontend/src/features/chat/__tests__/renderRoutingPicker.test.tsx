import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'

import { renderRoutingPickerImpl } from '../renderRoutingPicker'
import { resolvePiModelChoice } from '../../../lib/piModelChoice'
import { applyTeamMemberSessionParam } from '../../../lib/teamRosters'

const stubNRP = ({ seatKind, footerAction }: any) =>
  createElement(
    'div',
    { 'data-testid': 'nrp', 'data-seat': seatKind },
    footerAction?.label ?? '',
  )

describe('#856 slice K — renderRoutingPicker', () => {
  it('renders nothing for a seat kind with no picker', () => {
    render(createElement(renderRoutingPickerImpl as any, {}))
    expect(screen.queryByTestId('nrp')).toBeNull()
  })

  it.each(['api', 'cli'])('renders only models for %s, never the old route picker', kind => {
    render(createElement(renderRoutingPickerImpl as any, {
      NavbarRoutingPicker: stubNRP, composerShowProvider: true,
      isApiAgent: kind === 'api', isCliAgent: kind === 'cli',
      apiChoices: [{id:'a', label:'Alpha'}],
      selectedModelId:'a', currentCli:'opencode', currentCliModel:'Alpha',
      availableCliModels:['Alpha','w3:p2'],
    }))
    expect(screen.queryByTestId('nrp')).toBeNull()
    expect(screen.getByRole('combobox', {name:'Model'})).toHaveAttribute('title','Alpha')
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Alpha'])
    expect(screen.queryByText('Manage providers')).toBeNull()
  })

  it('Pi has a real native provider-default option, never the first discovered model', () => {
    const route = vi.fn()
    const props = {composerShowProvider: true, isCliAgent: true, currentCli: 'pi', currentCliModel: resolvePiModelChoice('', ''),
      availableCliModels: ['cloud/first', 'litellm-local/local-orchestration'], applyCliRoutingChange: route}
    const {rerender} = render(createElement(renderRoutingPickerImpl as any, props))
    const select = screen.getByRole('combobox', {name: 'Model'})
    expect(select).toHaveValue('')
    expect(select).toHaveAttribute('title', 'Provider default')
    expect(resolvePiModelChoice('', 'hidden/model')).toBe('hidden/model')
    expect(resolvePiModelChoice('default', 'cloud/first')).toBe('')
    rerender(createElement(renderRoutingPickerImpl as any, {...props,currentCliModel:'hidden/model',availableCliModels:[]}))
    expect(screen.getByRole('combobox',{name:'Model'})).toHaveValue('hidden/model')
    fireEvent.change(screen.getByRole('combobox',{name:'Model'}),{target:{value:''}})
    expect(route).toHaveBeenCalledWith(expect.objectContaining({agent:'pi',model:''}))
  })

  it('the team branch reports N/M and Select all / Solo on the member target', () => {
    const setMemberTarget = vi.fn()
    const setSearchParams = vi.fn()
    const recordDropdownChange = vi.fn()
    type MemberRosterProp = {
      selected: number
      total: number
      countLabel: string
      selectAllDisabled?: boolean
      onSelectAll: () => void
      onSolo: (id: string | undefined) => void
    }
    const seen: { roster: MemberRosterProp | null } = { roster: null }
    const stub = (props: { memberRoster?: MemberRosterProp; seatKind?: string }) => {
      seen.roster = props.memberRoster ?? null
      return createElement('div', {
        'data-testid': 'nrp',
        'data-seat': props.seatKind,
      })
    }
    render(
      createElement(renderRoutingPickerImpl as any, {
        NavbarRoutingPicker: stub,
        composerShowProvider: true,
        teamFromUrl: 'demo-team',
        ALL_MEMBERS_TARGET: 'all',
        MANAGE_TEAMS_VALUE: '__manage__',
        MANAGE_TEAMS_HREF: '/teams/',
        selectedTeam: {
          id: 'demo-team',
          name: 'Demo',
          members: [
            { id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' },
            { id: 'stewie', name: 'Stewie', kind: 'agent', role: 'ops' },
            { id: 'brian', name: 'Brian', kind: 'agent', role: 'writer' },
          ],
        },
        memberTarget: 'codey,stewie',
        memberOptionLabel: (member: { name?: string; id?: string }) => member.name || member.id,
        setMemberTarget,
        setSearchParams,
        recordDropdownChange,
        applyTeamMemberSessionParam,
      }),
    )
    expect(screen.getByTestId('nrp').getAttribute('data-seat')).toBe('team')
    expect(seen.roster).toMatchObject({
      selected: 2,
      total: 3,
      countLabel: '2/3 selected',
      selectAllDisabled: false,
    })
    seen.roster?.onSelectAll()
    expect(setMemberTarget).toHaveBeenCalledWith('all')
    seen.roster?.onSolo('brian')
    expect(setMemberTarget).toHaveBeenCalledWith('brian')
    seen.roster?.onSolo('all')
    expect(setMemberTarget).toHaveBeenLastCalledWith('codey')
    expect(recordDropdownChange).toHaveBeenCalledWith('team', 'Codey, Stewie', 'All members')
  })

  it('a CLI seat does not grow a member roster', () => {
    let roster: unknown = 'missing'
    const stub = (props: { memberRoster?: unknown }) => {
      roster = props.memberRoster
      return createElement('div', { 'data-testid': 'nrp' })
    }
    render(
      createElement(renderRoutingPickerImpl as any, {
        NavbarRoutingPicker: stub,
        composerShowProvider: true,
        isCliAgent: true,
        discoveredClis: [],
        persistedDropdown: {},
        cliModelsQuery: { isFetching: false, isPending: false },
        currentCli: 'opencode',
        composerProviders: [],
        composerOptionsForProvider: () => [],
        applyCliRoutingChange: () => {},
      }),
    )
    expect(roster).toBe('missing')
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('ChatPage consumes the module (no inline branches)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- source introspection
    const fs = require('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- source introspection
    const path = require('node:path')
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'pages', 'ChatPage.tsx'),
      'utf8',
    )
    expect(src).toContain('renderRoutingPickerImpl')
    expect(src).not.toContain('seatKind="api"')
  })
})
