import { lazy, Suspense, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, fetchAsOwner, isAuthError, readApiJson } from '../../../lib/api/client'

import { useDraftPrincipal } from '../usePerAgentDraft'

const SavedRoutines = lazy(() => import('../../../components/ComputerRoutinesPane'))

type Trigger = 'interval' | 'daily' | 'github_pr_merged'
type ScheduleList = {
  supported: boolean
  scheduler_running?: boolean
  github_ready?: boolean
  saved_seat_routines?: boolean
  routines?: Schedule[]
}

type Schedule = {
  id: string
  name: string
  instruction: string
  kind?: Trigger
  interval_minutes?: number
  wall_time?: string
  timezone?: string
  owner_repo?: string
  enabled: boolean
  next_run: string | null
  last_error?: string
}

async function request<T>(url: string, method = 'GET', data?: unknown, signal?: AbortSignal) {
  const response = await fetchAsOwner(url, {
    method, signal, cache: 'no-store',
    ...(data ? { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } } : {}),
  })
  return readApiJson<T>(url, response)
}

function ScheduleEditor({ initial, save, cancel, pending, githubReady }: {
  initial?: Schedule
  save: (change: Partial<Schedule>) => void
  cancel: () => void
  pending: boolean
  githubReady: boolean
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [instruction, setInstruction] = useState(initial?.instruction ?? '')
  const [interval, setInterval] = useState(String(initial?.interval_minutes ?? 1440))
  const [kind, setKind] = useState<Trigger>(initial?.kind ?? 'interval')
  const [wallTime, setWallTime] = useState(initial?.wall_time ?? '09:00')
  const [timezone, setTimezone] = useState(initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC')
  const [repository, setRepository] = useState(initial?.owner_repo ?? '')
  function submit(event: FormEvent) {
    event.preventDefault()
    const trigger = kind === 'daily' ? { wall_time: wallTime, timezone } :
      kind === 'github_pr_merged' ? { owner_repo: repository.trim() } : { interval_minutes: Number(interval) }
    save({ name: name.trim(), instruction: instruction.trim(), kind, ...trigger })
  }
  return <form onSubmit={submit} className="space-y-2">
    <label className="block">Routine name
      <input className="input w-full" required maxLength={120} value={name}
        onChange={event => setName(event.target.value)} />
    </label>
    <label className="block">Guided instruction
      <textarea className="textarea w-full" required maxLength={8000} value={instruction}
        onChange={event => setInstruction(event.target.value)}
        placeholder="Describe what to do and what to report back." />
    </label>
    <label className="block">Trigger
      <select className="select w-full" aria-label="Trigger" value={kind} onChange={event => setKind(event.target.value as Trigger)}>
        <option value="interval">Repeat at an interval</option>
        <option value="daily">Daily at a local time</option>
        {(githubReady || initial?.kind === 'github_pr_merged') && <option value="github_pr_merged">GitHub pull request merged</option>}
      </select>
    </label>
    {kind === 'interval' && <label className="block">Repeat every (minutes)
      <input className="input w-full" type="number" required min={15} max={43200} value={interval}
        onChange={event => setInterval(event.target.value)} />
    </label>}
    {kind === 'daily' && <>
      <label className="block">Local time
        <input className="input w-full" type="time" required value={wallTime} onChange={event => setWallTime(event.target.value)} />
      </label>
      <label className="block">Time zone
        <input className="input w-full" required value={timezone} onChange={event => setTimezone(event.target.value)}
          placeholder="America/New_York" />
      </label>
    </>}
    {kind === 'github_pr_merged' && <label className="block">GitHub repository
      <input className="input w-full" required value={repository} onChange={event => setRepository(event.target.value)}
        placeholder="owner/repo" />
    </label>}
    <button type="submit" className="btn btn-sm btn-primary" disabled={pending || !name.trim() || !instruction.trim()}>Save routine</button>
    <button type="button" className="btn btn-sm btn-ghost" disabled={pending} onClick={cancel}>Cancel</button>
  </form>
}

export function ProfileRoutines({ agent, agentName, conversation, signInHref }: {
  agent: string; agentName?: string; conversation?: string; signInHref?: string
}) {
  const queryClient = useQueryClient()
  const principal = useDraftPrincipal()
  const prefix = `/v1/agents/${encodeURIComponent(agent)}/profile-routines/`
  const search = conversation ? '?' + new URLSearchParams({ conversation_id: conversation }) : ''
  const queryKey = ['profile-routines', principal, agent, conversation]
  const list = useQuery({
    queryKey,
    queryFn: ({ signal }) => request<ScheduleList>(prefix + search, 'GET', undefined, signal),
    retry: false,
    refetchInterval: 15000,
  })
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const update = useMutation({
    mutationFn: ({ id, patch }: { id?: string; patch: Partial<Schedule> }) =>
      request<Schedule>(prefix + (id ? encodeURIComponent(id) + '/' : '') + search, id ? 'PATCH' : 'POST', patch),
    onSuccess: async row => {
      await queryClient.cancelQueries({ queryKey, exact: true })
      queryClient.setQueryData<ScheduleList>(queryKey, previous => ({
        ...previous, supported: true,
        routines: previous?.routines?.some(item => item.id === row.id)
          ? previous.routines.map(item => item.id === row.id ? row : item)
          : [...(previous?.routines ?? []), row],
      }))
      if (editing) setEditing(null)
      void queryClient.invalidateQueries({ queryKey, exact: true })
    },
  })

  if (list.isPending) return <p role="status">Loading routines…</p>
  if (list.isError && isAuthError(list.error)) return signInHref
    ? <a className="os-profile-setting-action" href={signInHref}>Sign in to manage routines</a>
    : <button type="button" className="os-profile-setting-action" onClick={() => void list.refetch()}>Retry routines</button>
  if (list.isError && list.error instanceof ApiError && list.error.status === 404) {
    return <p role="status">Open an owned conversation to manage routines.</p>
  }
  if (list.isError) return <p role="alert">Routines could not be loaded.
    <button type="button" className="btn btn-sm btn-ghost" onClick={() => void list.refetch()}>Retry</button>
  </p>
  const rows = list.data?.routines ?? []
  const engineRunning = list.data?.scheduler_running === true
  const githubReady = list.data?.github_ready === true
  return <>
    {list.data?.supported && conversation ? <section className="space-y-3" aria-label="Conversation routines">
      <p>Runs use the agent’s configured model. Follow their results in Activity.</p>
      {!engineRunning && <p role="status">{list.data.scheduler_running === false
        ? 'The schedule engine is currently stopped.' : 'Schedule engine status is unavailable.'}</p>}
      {update.isError && <p role="alert">{update.error instanceof Error
        ? update.error.message : 'Could not save the routine.'}</p>}
      {editing ? <ScheduleEditor githubReady={githubReady} initial={editing === 'new' ? undefined : editing}
        save={patch => update.mutate({ id: editing === 'new' ? undefined : editing.id, patch })}
        cancel={() => { update.reset(); setEditing(null) }} pending={update.isPending} /> : <>
        {rows.length > 0 && <ul className="space-y-2">
          {rows.map(row => <li key={row.id} className="rounded-box border border-base-300 p-2">
            <button type="button" className="font-semibold text-left break-words" disabled={update.isPending}
              aria-label={`Edit ${row.name}`} onClick={() => { update.reset(); setEditing(row) }}>{row.name}</button>
            <p>{row.kind === 'daily' ? `Daily at ${row.wall_time} · ${row.timezone}` :
              row.kind === 'github_pr_merged' ? `PR merge · ${row.owner_repo}` : `Every ${row.interval_minutes} minutes`}</p>
            {row.next_run && <p>Next <time dateTime={row.next_run}>{new Date(row.next_run).toLocaleString(
              undefined, row.timezone ? { timeZone: row.timezone, timeZoneName: 'short' } : undefined,
            )}</time></p>}
            {row.last_error && <p role="status">{row.last_error}</p>}
            <button type="button" role="switch" aria-checked={row.enabled}
              className="btn btn-sm btn-ghost" aria-label={`Enable ${row.name}`}
              disabled={update.isPending || (!row.enabled && (row.kind === 'github_pr_merged' ? !githubReady : !engineRunning))}
              onClick={() => update.mutate({ id: row.id, patch: { enabled: !row.enabled } })}>
              {row.enabled ? 'Enabled' : 'Paused'}
            </button>
          </li>)}
        </ul>}
        <button type="button" className="btn btn-sm btn-primary"
          onClick={() => { update.reset(); setEditing('new') }}>Add routine</button>
      </>}
    </section> : <p>{list.data?.supported ? 'Open an owned conversation to add a routine.'
      : 'This seat does not support background inference.'}</p>}
    {list.data?.saved_seat_routines && !editing &&
      <Suspense fallback={<p role="status">Loading saved seat routines…</p>}>
        <SavedRoutines agentId={agent} agentName={agentName ?? agent} manageSaved />
      </Suspense>}
  </>
}

type JobReceipt = {
  id: string
  agent_id: string
  status: string
  accepted_at?: string
  running_at?: string
  read_at?: string
  inference_started_at?: string
  finished_at?: string
  output_text?: string
  error?: string
  event?: { type: string; scheduled_for: string; routine_name?: string; label?: string }
}

export function ScopedJobReceipts({ agent, conversation }: { agent: string; conversation: string }) {
  const principal = useDraftPrincipal()
  const query = useQuery({
    queryKey: ['profile-job-receipts', principal, conversation, agent],
    queryFn: ({ signal }) => request<{jobs: JobReceipt[]}>('/v1/chat/jobs/?' +
      new URLSearchParams({ conversation_id: conversation }), 'GET', undefined, signal),
    retry: false,
    refetchInterval: 5000,
  })
  if (query.isPending) return <p role="status">Loading job receipts…</p>
  if (query.isError) return <p role="status">Job receipts could not be loaded.</p>
  const jobs = (query.data?.jobs ?? []).filter(job => job.agent_id === agent)
  if (!jobs.length) return <p>No durable jobs in this conversation.</p>
  return <section aria-label="Durable jobs">
    <ul className="os-agent-dock-receipts">
      {jobs.map(job => <li key={job.id}>
        <strong>{job.event?.routine_name || (job.event?.type === 'routine.scheduled' ? 'Scheduled routine' : 'Background job')}</strong>
        <span>{job.status}</span>
        {job.event?.label && <small>{job.event.label}</small>}
        {([
          [job.event?.type === 'routine.github_pr_merged' ? 'Merged at' : 'Scheduled for', job.event?.scheduled_for], ['Accepted', job.accepted_at],
          ['Worker running', job.running_at], ['Inference started', job.inference_started_at],
          ['Provider acknowledged', job.read_at], ['Finished', job.finished_at],
        ] as const).map(([label, stamp]) => stamp &&
          <small key={label}>{label} · <time dateTime={stamp}>{new Date(stamp).toLocaleString()}</time></small>)}
        {job.error && <p>{job.error}</p>}
        {job.output_text && <details><summary>Recorded result</summary><p>{job.output_text}</p></details>}
      </li>)}
    </ul>
  </section>
}
