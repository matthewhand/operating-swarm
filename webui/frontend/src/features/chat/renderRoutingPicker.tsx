import type * as React from 'react'
import { RemoteModelPicker } from './RemoteModelPicker'
import { ModelSelect } from './ModelSelect'
import { ApiExactModelPicker } from './ApiExactModelPicker'
import { isOpaqueLabel } from '../../lib/selectedSessionLabel'
import {
  ALL_MEMBERS_TARGET as WHOLE_ROSTER_TARGET,
  formatMemberSelectionCount,
  isWholeRosterTarget,
  memberSelectionCount,
  memberTargetLabel,
  soloMemberTarget,
  splitMemberTarget,
  toggleTeamMemberTarget,
} from '../../lib/teamRosters'

type Props = Record<string, any>

export function renderRoutingPickerImpl(props: Props): React.ReactNode {
  const {
    ALL_MEMBERS_TARGET, MANAGE_TEAMS_HREF, MANAGE_TEAMS_VALUE, NavbarRoutingPicker,
    apiChoices, applyApiRoutingChange, applyCliRoutingChange,
    applyTeamMemberSessionParam, availableCliModels, capabilityCatalog,
    composerShowProvider, currentCli, currentCliModel, isApiAgent, isCliAgent,
    llmProfilesQuery, memberOptionLabel, memberTarget, recordDropdownChange,
    selectedModelId, selectedTeam, setMemberTarget, setSearchParams,
    showRemotesControl, teamFromUrl, warnBeforeEngineSwitch,
  } = props
  if (!composerShowProvider) return null
  const renderTeamToControl = () => {
    if (!teamFromUrl) return null
    const members = selectedTeam?.members ?? []
    const currentTarget = memberTarget || ALL_MEMBERS_TARGET
    const applyTarget = (nextTarget: string) => {
      setMemberTarget(nextTarget)
      setSearchParams(
        (prevParams: URLSearchParams) =>
          applyTeamMemberSessionParam(prevParams, teamFromUrl, nextTarget),
        { replace: true },
      )
      if (nextTarget !== currentTarget) {
        recordDropdownChange(
          'team',
          memberTargetLabel(currentTarget, selectedTeam),
          memberTargetLabel(nextTarget, selectedTeam),
        )
      }
    }
    return (
      <label className="inline-flex min-w-0 items-center gap-1.5 text-xs" data-testid="composer-team-to">
        <span className="shrink-0 opacity-70">To:</span>
        <select
          aria-label="Team recipient"
          className="select select-ghost select-xs max-w-40 rounded bg-transparent px-1 font-medium"
          value={currentTarget}
          onChange={(e) => applyTarget(e.target.value)}
        >
          <option value={ALL_MEMBERS_TARGET}>All members</option>
          {members.map((member: any) => (
            <option key={member.id} value={member.id}>{memberOptionLabel(member)}</option>
          ))}
        </select>
      </label>
    )
  }

  if ((showRemotesControl && !props.showEmptyRemoteChrome) || (props.remoteFromUrl && !teamFromUrl)) {
    return <>
      {renderTeamToControl()}
      {props.remoteModel?.enabled && <RemoteModelPicker state={props.remoteModel} variant="composer" />}
    </>
  }
  if (teamFromUrl) {
    // #755: team member routing is the same composer picker every other
    // seat uses — the legacy navbar <select> is retired. All members is
    // the first row (its id is the send-target sentinel 'all'); Manage
    // Team is the footer action, which never writes a session (#331).
    // #1445: reached only when remotes chrome is off — leftover AnythingLLM
    // kind no longer keeps showRemotesControl true on a regular team.
    const members = selectedTeam?.members ?? []
    const memberIds = members.map((member: { id?: string }) => String(member?.id || ''))
    const currentTarget = memberTarget || ALL_MEMBERS_TARGET
    const addressedIds = splitMemberTarget(currentTarget)
    const selection = memberSelectionCount(currentTarget, memberIds)
    const applyMemberTarget = (nextTarget: string) => {
      setMemberTarget(nextTarget)
      setSearchParams(
        (prevParams: URLSearchParams) =>
          applyTeamMemberSessionParam(prevParams, teamFromUrl, nextTarget),
        { replace: true },
      )
      if (nextTarget !== currentTarget) {
        recordDropdownChange(
          'team',
          memberTargetLabel(currentTarget, selectedTeam),
          memberTargetLabel(nextTarget, selectedTeam),
        )
      }
    }
    return (
      <NavbarRoutingPicker
        seatKind="team"
        aria-label="Team recipient"
        agents={[
          { id: ALL_MEMBERS_TARGET, label: 'All members', kind: 'team' as const },
          ...members.map((member: any) => ({
            id: member.id,
            label: memberOptionLabel(member),
            kind: 'team' as const,
          })),
        ]}
        selectedAgent={currentTarget}
        multiSelect={true}
        selectedIds={addressedIds.length > 0 ? addressedIds : [ALL_MEMBERS_TARGET]}
        memberRoster={{
          selected: selection.selected,
          total: selection.total,
          selectAllDisabled: isWholeRosterTarget(currentTarget),
          soloDisabled: selection.total === 0,
          countLabel: formatMemberSelectionCount(selection),
          onSelectAll: () => applyMemberTarget(WHOLE_ROSTER_TARGET),
          onSolo: (highlightedId: string | undefined) =>
            applyMemberTarget(soloMemberTarget(currentTarget, highlightedId, memberIds)),
        }}
        onToggleSelect={(option: { id?: string }) => {
          applyMemberTarget(toggleTeamMemberTarget(currentTarget, String(option?.id || '')))
        }}
        models={[]}
        selectedModel=""
        // #1812: a team seat's provider is the roster; the closed chip names it
        // beside the icon and shows the bound member as its agent.
        providerLabel={String(selectedTeam?.name || teamFromUrl || '')}
        capabilityCatalog={capabilityCatalog}
        onEngineSwitchWarning={warnBeforeEngineSwitch}
        placeholder="Team"
        footerAction={{
          id: MANAGE_TEAMS_VALUE,
          label: 'Manage teams',
          onSelect: () => {
            window.location.assign(
              teamFromUrl
                ? `${MANAGE_TEAMS_HREF}#${encodeURIComponent(teamFromUrl)}`
                : MANAGE_TEAMS_HREF,
            )
          },
        }}
        onChange={(next: any) => {
          const value = next.agent
          const prev = memberTarget
          const prevMember = members.find((m: any) => m.id === prev)
          const nextMember = members.find((m: any) => m.id === value)
          const fromLabel = prev === ALL_MEMBERS_TARGET ? 'All members' : memberOptionLabel(prevMember || { id: prev, name: prev })
          const toLabel = value === ALL_MEMBERS_TARGET ? 'All members' : memberOptionLabel(nextMember || { id: value, name: value })
          setMemberTarget(value)
          setSearchParams(
            (prevParams: any) => applyTeamMemberSessionParam(prevParams, teamFromUrl, value),
            { replace: true },
          )
          recordDropdownChange('team', fromLabel, toLabel)
        }}
      />
    )
  }
  const fallback = llmProfilesQuery?.data?.default_llm_profile
  const choices: {id: string; label: string}[] = isCliAgent
    ? (availableCliModels ?? []).map((id: string) => ({ id, label: id }))
    : isApiAgent ? apiChoices ?? [] : []
  const models = choices.filter(row => row.id && row.label && !isOpaqueLabel(row.label))
  if (isApiAgent && !isCliAgent && props.customApiBase) return (
    <ApiExactModelPicker key={props.customApiBase} models={models} profile={props.customApiBase}
      custom={props.customApiModel || ''}
      onProfile={id => applyApiRoutingChange({ profileId: id, previousId: props.customApiBase })}
      onCustom={props.applyCustomApiModel} />
  )
  const piNativeDefault = isCliAgent && currentCli === 'pi'
  if (!models.length && !piNativeDefault) return isCliAgent && props.cliModelWarning
    ? <span role="status" data-testid="routing-model-warning" className="text-xs text-warning">{props.cliModelWarning}</span> : null
  const current = isCliAgent ? currentCliModel : props.boundApiProfile ?? (selectedModelId || fallback)
  const selected = piNativeDefault ? current || '' : models.some(row => row.id === current) ? current : ''
  if (isCliAgent && !selected && !piNativeDefault) return null
  return (
    <ModelSelect className="select select-ghost" aria-label="Model"
      label={models.find(row => row.id === selected)?.label || (piNativeDefault ? selected || "Provider default" : "Choose model")}
      value={selected} onChange={event => {
        const model = event.target.value
        if (!models.some(row => row.id === model) && !(piNativeDefault && (model === '' || model === selected))) return
        if (isCliAgent) {
          applyCliRoutingChange({ changed: 'model', agent: currentCli, model, modelBase: model,
            previous: { agent: currentCli, model: currentCliModel } })
        } else {
          applyApiRoutingChange({ profileId: model, previousId: current || '' })
        }
      }}>
      {piNativeDefault ? <option value="">Provider default</option> : !selected && <option value="" disabled>Choose model</option>}
      {piNativeDefault && selected && !models.some(row => row.id === selected) && <option value={selected}>{selected}</option>}
      {models.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
    </ModelSelect>
  )
}
