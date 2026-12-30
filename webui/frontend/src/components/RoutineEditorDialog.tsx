/**
 * Shared routine editor dialog (#513).
 *
 * One editor in the codebase: extracted from ComputerRoutinesPane's inline
 * editor so the calendar's `+` and the pane drive the same fields. Opened
 * with `initial` (an existing routine) or `prefill` ({ date, agentId }) —
 * a date prefill means a one-shot `run_at` on that date, since a single
 * date is only expressible there (issue #513 scope 3).
 *
 * The body is framed as the three questions a routine actually answers, in the
 * order they are decided: **when it runs** (trigger), **what it does**
 * (instruction/model/tools), **which seat acts** (target). The target used to
 * be resolved into `targetAgent` and never rendered, so a routine created from
 * a day cell could be saved under a seat the operator never saw — including the
 * `api_agent` literal when nothing named one.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Clock, Search, X } from 'lucide-react'
import { Button, Input, Select, useOptionalToast } from './DaisyUI'
import { OverlayFocusTrap } from './OverlayFocusTrap'
import { GithubTriggerComposer } from './GithubTriggerComposer'
import { githubTriggerSaveError, isGithubRoutineTrigger } from '../lib/githubTriggerComposer'
import {
  RoutineAgentInstructions,
  RoutineArmedToggle,
  RoutineDryRunPreview,
  resolveRoutinePreview,
} from './RoutineBuilderChrome'
import {
  ROUTINE_FALLBACK_SEAT_ID,
  ROUTINE_TRIGGER_CRON,
  ROUTINE_TRIGGER_GITHUB_EVENT,
  ROUTINE_TRIGGER_GITHUB_PR_MERGED,
  ROUTINE_TRIGGER_INTERVAL,
  ROUTINE_TRIGGER_MAILBOX_MESSAGE,
  ROUTINE_TRIGGER_ONE_SHOT,
  createRoutine,
  cronTimezone,
  defaultToolsForTrigger,
  deleteRoutine,
  emptyTrigger,
  effectiveRoutineTools,
  formatNextRunInZone,
  formatScheduledNextRun,
  isDuplicateRoutineError,
  mergeRoutineSave,
  previewRoutineDryRun,
  routineDraftWrite,
  routineTriggerDelivery,
  testRunRoutine,
  toggleOpenPullRequestTool,
  updateRoutine,
  type Routine,
  type RoutineDryRunPreview as DryRunPreview,
  type RoutineSeatRow,
  type RoutineTrigger,
  type RoutineTriggerKind,
} from '../lib/routines'
import { RoutineTimezoneField } from './RoutineTimezoneField'
import { RoutineToolsFields } from './RoutineToolsFields'
import { RoutineMemoriesFields } from './RoutineMemoriesFields'
import { routineEnableGate } from '../lib/routinePack'
import { agentLabel } from '../lib/supportAgent'
import {apiGet} from '../lib/api'
import {useDraftPrincipal} from '../features/chat/usePerAgentDraft'

export interface RoutineEditorDialogProps {
  open: boolean
  showGlobalProviderCapability?:boolean
  onClose: () => void
  /** Existing routine to edit; omit when creating from a prefill. */
  initial?: Routine | null
  /** Creation prefill: the day's `YYYY-MM-DD` and the seat's agent id. */
  prefill?: { date?: string; agentId?: string } | null
  /** Called with the saved routine after create/update. */
  onSaved?: (routine: Routine) => void
  /** Default agent id when creating without a prefill. */
  agentId?: string
  /**
   * The seat catalog the caller already holds, offered as the creation-time
   * target. Optional on purpose: a host with no catalog still renders the
   * resolved target (and the `api_agent` fallback) instead of a blank field,
   * and offers no picker rather than an empty one.
   */
  agents?: ReadonlyArray<RoutineSeatRow>
  /** Proof harness only — open the + Add Tool or MCP picker (#1406). */
  toolsPickerOpen?: boolean
  /** Proof harness only — pre-dismiss instruction-gap suggestions (#1410). */
  suggestionDismissed?: Record<string, string>
  /**
   * The host renders this dialog INSIDE another modal overlay that already owns
   * a focus trap — today only the Routines overlay (`AgentCalendarView`), and
   * only because it is the product's entry to routines.
   *
   * It buys two things, and both are about ownership rather than paint:
   *
   *  - **Focus and Escape.** The dialog takes a second, NESTED
   *    `OverlayFocusTrap`. `focus-trap` keeps one stack: activating the inner
   *    trap pauses the outer one, so Tab cycles inside the editor and the first
   *    Escape closes the editor and leaves the overlay up, while the second
   *    Escape closes the overlay. Without it the calendar's trap keeps both and
   *    the editor is a dialog the keyboard cannot reach.
   *  - **Layering.** The host must mount the dialog inside the overlay's own
   *    layer, after its panel. Two `fixed inset-0 z-50` siblings are separated
   *    by document order alone, so the editor used to render BEFORE the overlay
   *    and be painted under it: 0 of 25 `elementFromPoint` samples reached it,
   *    every click on it timed out, and 24 Tab presses never entered it, while
   *    `getByTestId('routine-editor-dialog')` still found it. As the overlay's
   *    own child it cannot be painted under it at any z-index.
   *    See `scripts/measure-routines-editor-1754.mjs`.
   *
   * False everywhere else, deliberately: a host that renders this dialog inside
   * a native `<dialog>.showModal()` must not add a second trap against the UA's
   * (#313), and a host that renders it in the open page has nothing to nest.
   */
  nestedInModalOverlay?: boolean
}

/** Local ISO timestamp at mid-morning on the given YYYY-MM-DD. */
const seatMatches = (seat: RoutineSeatRow, query: string): boolean => {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return `${seat.id} ${seat.name || ''} ${seat.kind || ''}`.toLowerCase().includes(needle)
}

function dateKeyToRunAt(dateKey: string): string {
  return `${dateKey}T09:00:00`
}

export function RoutineEditorDialog({
  open,
  showGlobalProviderCapability=false,
  onClose,
  initial = null,
  prefill = null,
  onSaved,
  agentId,
  agents = [],
  toolsPickerOpen = false,
  suggestionDismissed,
  nestedInModalOverlay = false,
}: RoutineEditorDialogProps) {
  // Optional toast: the dialog must render inside hosts that do not mount a
  // ToastProvider (e.g. the calendar overlay in isolated tests).
  const toast = useOptionalToast()
  const notifySuccess = (title: string, message: string) => toast?.success(title, message)
  const notifyError = (title: string, message: string) => toast?.error(title, message)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [draft, setDraft] = useState<Routine | null>(null)
  const [preview, setPreview] = useState<DryRunPreview | null>(null)
  // #1316 — the conflicting routine when the server blocks a twin.
  const [conflictRoutine, setConflictRoutine] = useState<Routine | null>(null)
  // Creation-time target. A persisted routine's seat is fixed by the server
  // contract (see `targetAgent` below), so this only ever moves a
  // not-yet-created draft.
  const [chosenSeatId, setChosenSeatId] = useState('')
  const [seatPickerOpen, setSeatPickerOpen] = useState(false)
  const [seatQuery, setSeatQuery] = useState('')

  /**
   * Gates every `setState` and every caller callback after an `await`.
   *
   * Closing the editor mid-save is ordinary — the calendar unmounts this
   * dialog rather than hiding it — and without this a resolved create/delete
   * would still call `onSaved`/`onClose` on a host that had already torn the
   * dialog down. Same contract as the mounted ref in `AgentModelCatalog`.
   */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const editing = useMemo<Routine | null>(() => {
    if (draft) return draft
    if (initial) return initial
    if (open && prefill) {
      const trigger: RoutineTrigger = prefill.date
        ? { kind: ROUTINE_TRIGGER_ONE_SHOT, run_at: dateKeyToRunAt(prefill.date) }
        : emptyTrigger(ROUTINE_TRIGGER_GITHUB_PR_MERGED)
      return {
        id: '',
        name: 'New routine',
        instruction: '',
        active: false,
        model: '',
        agent_id: prefill.agentId || agentId || ROUTINE_FALLBACK_SEAT_ID,
        when_to_run: '',
        next_run: '',
        trigger,
        tools: defaultToolsForTrigger(trigger),
        tools_explicit: false,
        history: [],
      } as unknown as Routine
    }
    return null
  }, [draft, initial, open, prefill, agentId])

  const isPersisted = Boolean(editing?.id)
  /**
   * True when the acting seat is the `api_agent` fallback rather than anything
   * anyone named. Read from the *context and the pick*, not from the draft — the
   * draft has already substituted the fallback by the time this runs, so asking
   * it would answer "always false". A pick clears it, because after a pick the
   * seat is no longer a default nobody chose.
   */
  const seatIsFallback = !chosenSeatId && !prefill?.agentId && !agentId
  /** What the host resolved: the row's own seat, then the prefill, then the prop. */
  const hostSeatId = editing?.agent_id || prefill?.agentId || agentId || ''
  /**
   * Named once, resolved once.
   *
   * `targetAgent` used to fall through `editing?.agent_id || prefill?.agentId ||
   * agentId || ''`, which rendered nothing and then POSTed to `'api_agent'`
   * when every term was empty — an invisible seat. A creation-time pick now
   * overrides the host default, and the `api_agent` fallback is a named value
   * the editor displays rather than a literal applied at the call site.
   *
   * A persisted routine's seat stays where the row put it: `_apply_routine_patch`
   * whitelists no `agent_id`, so the only way to move one would be
   * create-then-delete, which drops the run history.
   */
  const targetAgent = isPersisted
    ? hostSeatId || ROUTINE_FALLBACK_SEAT_ID
    : chosenSeatId || hostSeatId || ROUTINE_FALLBACK_SEAT_ID

  const principal=useDraftPrincipal()
  const [capability,setCapability]=useState<{seat:string;principal:string;state:'pending'|'api-schedules'|'api'|'other'|'unknown'}|null>(null)
  useEffect(()=>{
    if(!showGlobalProviderCapability||!open||!targetAgent)return
    const controller=new AbortController()
    setCapability({seat:targetAgent,principal,state:'pending'})
    const path='/v1/agents/'+encodeURIComponent(targetAgent)
    // Global legacy routines are not the same as an owner's conversation
    // scheduler. The latter is reported separately; never disable saved or new
    // legacy global targets based on an unrelated per-agent capability.
    void Promise.all([
      apiGet<{supported:boolean}>(path+'/activity/?capability=1',{signal:controller.signal,credential:'session'}),
      apiGet<{supported:boolean}>(path+'/profile-routines/',{signal:controller.signal,credential:'session'}),
    ]).then(([api,schedule])=>{
      if(controller.signal.aborted)return
      const state=api.supported===true?(schedule.supported===true?'api-schedules':'api'):
        api.supported===false?'other':'unknown'
      setCapability({seat:targetAgent,principal,state})
    }).catch(()=>{
      if(!controller.signal.aborted)setCapability({seat:targetAgent,principal,state:'unknown'})
    })
    return ()=>controller.abort()
  },[showGlobalProviderCapability,open,targetAgent,principal])
  const capabilityState=capability?.seat===targetAgent&&capability.principal===principal?capability.state:'pending'

  const targetSeat = agents.find((seat) => seat.id === targetAgent) || null
  const targetSeatName = agentLabel({
    id: targetAgent || ROUTINE_FALLBACK_SEAT_ID,
    name: targetSeat?.name ?? editing?.agent_name ?? null,
  })

  const seatOptions = useMemo(
    () => agents.filter((seat) => seat.id && seat.id !== targetAgent && seatMatches(seat, seatQuery)),
    [agents, targetAgent, seatQuery],
  )

  const saveField = async (patch: Partial<Routine>, local?: Partial<Routine>) => {
    if (!editing) return
    const routineId = editing.id
    const previous = editing
    setConflictRoutine(null)
    // `local` is optimistic UI only. The API rejects unknown keys such as tools_explicit.
    setDraft((current) => {
      const base = current ?? editing
      return { ...base, ...patch, ...local }
    })
    if (!routineId) return // unsaved draft — fields persist in the draft
    try {
      const updated = await updateRoutine(targetAgent, routineId, patch)
      if (!mounted.current) return
      setDraft((current) => {
        const base = current ?? { ...editing, ...patch, ...local }
        if (base.id !== updated.id) return current
        return mergeRoutineSave(base, updated, patch)
      })
      onSaved?.(updated)
    } catch (err) {
      // Revert only this save's fields. A full draft reset would drop a name
      // or instruction edit the operator made while the PATCH was in flight.
      if (!mounted.current) return
      setDraft((current) => {
        if (!current) return previous
        const localPatch = { ...patch, ...local }
        const optimistic = { ...previous, ...localPatch }
        const keys = Object.keys(localPatch) as (keyof Routine)[]
        const stillOurs = keys.every((key) => Object.is(current[key], optimistic[key]))
        if (!stillOurs) return current
        const reverted = { ...current }
        for (const key of keys) {
          ;(reverted as unknown as Record<string, unknown>)[key] = (
            previous as unknown as Record<string, unknown>
          )[key]
        }
        return reverted
      })
      setError(err instanceof Error ? err.message : 'Could not save routine.')
    }
  }

  const setEditingState = (next: Routine) => {
    // Any edit invalidates a previous duplicate warning.
    setConflictRoutine(null)
    setDraft(next)
  }

  const handleSave = async ({ allowDuplicate = false }: { allowDuplicate?: boolean } = {}) => {
    if (!editing) return
    const triggerProblem = githubTriggerSaveError(editing.trigger)
    if (triggerProblem) {
      setError(triggerProblem)
      return
    }
    setBusy(true)
    setError(null)
    setConflictRoutine(null)
    const write = routineDraftWrite(editing)
    try {
      if (editing.id) {
        const updated = await updateRoutine(targetAgent, editing.id, write)
        if (!mounted.current) return
        setEditingState(updated)
        notifySuccess('Routine saved', updated.name || 'Routine')
        onSaved?.(updated)
        return
      }
      const created = await createRoutine(targetAgent || ROUTINE_FALLBACK_SEAT_ID, {
        ...write,
        ...(editing.tools_explicit ? { tools: effectiveRoutineTools(editing) } : {}),
        allow_duplicate: allowDuplicate,
      })
      if (!mounted.current) return
      notifySuccess('Routine saved', created.name || 'New routine')
      onSaved?.(created)
      onClose()
    } catch (err) {
      if (!mounted.current) return
      if (isDuplicateRoutineError(err)) {
        // Honest "already exists" instead of a silent twin (#1316).
        setConflictRoutine(err.existingRoutine)
        return
      }
      setError(err instanceof Error ? err.message : 'Could not save routine.')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const openExisting = () => {
    if (!conflictRoutine) return
    notifySuccess('Routine already exists', conflictRoutine.name || '')
    onSaved?.(conflictRoutine)
    onClose()
  }

  const handleTestRun = async () => {
    if (!editing || busy) return
    setBusy(true)
    try {
      if (!editing.id) {
        if (!mounted.current) return
        setPreview(previewRoutineDryRun(editing))
        notifySuccess('Test preview', 'Dry-run only — no messages sent.')
        return
      }
      const result = await testRunRoutine(targetAgent, editing.id)
      if (!mounted.current) return
      setPreview(resolveRoutinePreview(editing, result))
      notifySuccess('Test preview', 'Dry-run only — no messages sent.')
    } catch (err) {
      if (!mounted.current) return
      notifyError('Test preview failed', err instanceof Error ? err.message : 'Unknown error.')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!editing?.id) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setBusy(true)
    try {
      await deleteRoutine(targetAgent, editing.id)
      if (!mounted.current) return
      notifySuccess('Routine deleted', editing.name || '')
      onSaved?.(editing)
      onClose()
    } catch (err) {
      if (!mounted.current) return
      setError(err instanceof Error ? err.message : 'Could not delete routine.')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  if (!open || !editing) return null
  const trigger = editing.trigger
  const enableGate = routineEnableGate(editing)
  const deliveryNote = routineTriggerDelivery(trigger.kind)

  // The layer itself, unchanged. `nestedInModalOverlay` only decides whether it
  // is wrapped in a second, nested trap — the markup, the testids and the
  // backdrop click are the same dialog for every host.
  const dialog = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      data-testid="routine-editor-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={editing.id ? `Edit routine ${editing.name}` : 'New routine'}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-box bg-base-100 p-4 shadow-xl">
        <div className="flex items-center justify-between gap-2 pb-2">
          <h3 className="text-base font-semibold">
            {editing.id ? 'Routine' : 'New routine'}
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-circle"
            aria-label="Close routine editor"
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {error ? (
          <p className="mb-2 text-sm text-error" role="alert">
            {error}
          </p>
        ) : null}

        {conflictRoutine ? (
          <div
            className="mb-2 flex flex-wrap items-center gap-2 rounded-box bg-base-200 p-2"
            data-testid="routine-duplicate-conflict"
            role="alert"
          >
            <span className="text-sm">
              A routine with the same name, instruction, and trigger already exists.
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={openExisting}>
              Open existing
            </Button>
            <Button
              type="button"
              size="sm"
              color="warning"
              data-testid="routine-create-anyway"
              onClick={() => void handleSave({ allowDuplicate: true })}
            >
              Create anyway
            </Button>
          </div>
        ) : null}

        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <RoutineArmedToggle
              active={editing.active}
              disabled={enableGate.blocked}
              onChange={(active) => {
                if (enableGate.blocked && active) return
                void saveField({ active })
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="routine-editor-test"
              onClick={() => void handleTestRun()}
              disabled={busy}
            >
              Test
            </Button>
            {editing.id ? (
              <Button type="button" size="sm" color="error" variant="ghost" onClick={() => void handleDelete()}>
                {confirmDelete ? 'Confirm delete' : 'Delete'}
              </Button>
            ) : null}
          </div>
          {enableGate.message ? (
            <p id="routine-enable-gated" className="text-xs text-base-content/60" data-testid="routine-enable-gated">
              {enableGate.message}
            </p>
          ) : null}
        </div>

        <div className="mt-3 space-y-3">
          <Input
            label="Name"
            size="sm"
            value={editing.name}
            onChange={(event) => setEditingState({ ...editing, name: event.target.value })}
          />

          <fieldset className="space-y-2" data-testid="routine-stage-trigger">
            <legend className="flex items-center gap-1.5 text-sm font-medium">
              <span className="badge badge-xs badge-ghost" aria-hidden="true">
                1
              </span>
              <span>When to run</span>
            </legend>
            <Select
              label="Trigger"
              size="sm"
              value={trigger.kind}
              onChange={(event) => {
                const next = emptyTrigger(event.target.value as RoutineTriggerKind)
                const tools = editing.tools_explicit
                  ? effectiveRoutineTools(editing)
                  : defaultToolsForTrigger(next)
                setEditingState({ ...editing, trigger: next, tools })
              }}
            >
              <option value={ROUTINE_TRIGGER_GITHUB_PR_MERGED}>When a PR merges</option>
              <option value={ROUTINE_TRIGGER_GITHUB_EVENT}>GitHub event</option>
              <option value={ROUTINE_TRIGGER_INTERVAL}>Interval</option>
              <option value={ROUTINE_TRIGGER_CRON}>Cron</option>
              <option value={ROUTINE_TRIGGER_ONE_SHOT}>One-shot</option>
              <option value={ROUTINE_TRIGGER_MAILBOX_MESSAGE}>Mailbox message</option>
            </Select>

            {trigger.kind === ROUTINE_TRIGGER_ONE_SHOT ? (
              <Input
                label="Run at"
                size="sm"
                placeholder="2026-09-16T03:00:00Z"
                value={trigger.run_at}
                onChange={(event) =>
                  setEditingState({
                    ...editing,
                    trigger: { kind: ROUTINE_TRIGGER_ONE_SHOT, run_at: event.target.value },
                  })
                }
              />
            ) : null}

            {trigger.kind === ROUTINE_TRIGGER_INTERVAL ? (
              <Input
                label="Every (seconds)"
                size="sm"
                type="number"
                min={1}
                value={String(trigger.seconds || 3600)}
                onChange={(event) =>
                  setEditingState({
                    ...editing,
                    trigger: { kind: ROUTINE_TRIGGER_INTERVAL, seconds: Number(event.target.value) || 0 },
                  })
                }
              />
            ) : null}

            {trigger.kind === ROUTINE_TRIGGER_CRON ? (
              <>
                <Input
                  label="Cron expression"
                  size="sm"
                  placeholder="0 3 * * *"
                  value={trigger.expression}
                  onChange={(event) =>
                    setEditingState({
                      ...editing,
                      trigger: {
                        kind: ROUTINE_TRIGGER_CRON,
                        expression: event.target.value,
                        timezone: cronTimezone(trigger),
                      },
                    })
                  }
                />
                <RoutineTimezoneField
                  trigger={trigger}
                  onChange={(timezone) =>
                    setEditingState({
                      ...editing,
                      trigger: { ...trigger, timezone },
                    })
                  }
                />
                {editing.next_run ? (
                  <p
                    className="flex items-center gap-1 text-xs text-base-content/60"
                    data-testid="routine-next-run"
                  >
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    Next run {formatScheduledNextRun(editing.next_run)}
                  </p>
                ) : null}
              </>
            ) : null}

            {isGithubRoutineTrigger(trigger) ? (
              <GithubTriggerComposer
                trigger={trigger}
                onChange={(next) => setEditingState({ ...editing, trigger: next })}
              />
            ) : null}

            {trigger.kind === ROUTINE_TRIGGER_MAILBOX_MESSAGE ? (
              <>
                <Input
                  label="Sender"
                  size="sm"
                  placeholder="anyone"
                  value={trigger.sender}
                  onChange={(event) =>
                    setEditingState({
                      ...editing,
                      trigger: { ...trigger, sender: event.target.value },
                    })
                  }
                />
                <Input
                  label="Pattern"
                  size="sm"
                  placeholder="substring match"
                  value={trigger.pattern}
                  onChange={(event) =>
                    setEditingState({
                      ...editing,
                      trigger: { ...trigger, pattern: event.target.value },
                    })
                  }
                />
              </>
            ) : null}
            {deliveryNote ? (
              <p className="text-xs text-base-content/60" data-testid="routine-trigger-delivery">
                {deliveryNote}
              </p>
            ) : null}
          </fieldset>

          <fieldset className="space-y-2" data-testid="routine-stage-action">
            <legend className="flex items-center gap-1.5 text-sm font-medium">
              <span className="badge badge-xs badge-ghost" aria-hidden="true">
                2
              </span>
              <span>What to do</span>
            </legend>
            <RoutineAgentInstructions
              instruction={editing.instruction}
              model={editing.model}
              onInstructionChange={(instruction) => setEditingState({ ...editing, instruction })}
              onModelChange={(model) => setEditingState({ ...editing, model })}
            />

            <RoutineDryRunPreview preview={preview} />
          </fieldset>

          <fieldset className="space-y-2" data-testid="routine-stage-agent">
            <legend className="flex items-center gap-1.5 text-sm font-medium">
              <span className="badge badge-xs badge-ghost" aria-hidden="true">
                3
              </span>
              <span>Runs as</span>
            </legend>
            <p className="text-xs text-base-content/60" data-testid="routine-seat-help">
              {isPersisted
                ? 'The seat that owns this routine. It cannot be changed here — the routine is filed under that seat.'
                : 'The seat that will run this routine. It is saved against that seat.'}
            </p>
            <p className="flex flex-wrap items-center gap-1.5 text-sm" data-testid="routine-target-seat">
              <span className="font-medium">{targetSeatName}</span>
              <code className="text-[10px] text-base-content/60 bg-base-300 px-1 py-0.5 rounded">
                {targetAgent || ROUTINE_FALLBACK_SEAT_ID}
              </code>
              {!isPersisted && seatIsFallback ? (
                <span className="badge badge-xs badge-warning" data-testid="routine-seat-fallback">
                  No seat in context — defaulting to {ROUTINE_FALLBACK_SEAT_ID}
                </span>
              ) : null}
            </p>
            {showGlobalProviderCapability&&<p role="status" className="text-xs text-base-content/70">
              {capabilityState==='api-schedules'?'API seat · conversation schedules supported.':
                capabilityState==='api'?'API seat · Swarm-managed global routines; conversation schedules unavailable.':
                capabilityState==='other'?'Swarm-managed global routine target. Native scheduler and conversation schedules are not exposed here; execution depends on the configured runtime.':
                capabilityState==='pending'?'Checking provider capabilities…':'Provider capabilities could not be verified. Global routine management remains available.'}
            </p>}
            {!isPersisted && agents.length > 0 ? (
              <div className="space-y-1.5">
                <button
                  type="button"
                  className="btn btn-ghost btn-xs gap-1"
                  data-testid="routine-seat-picker-toggle"
                  aria-expanded={seatPickerOpen}
                  aria-controls="routine-seat-picker"
                  onClick={() => setSeatPickerOpen((open) => !open)}
                >
                  <Search className="h-3 w-3" aria-hidden="true" />
                  {seatPickerOpen ? 'Cancel seat change' : 'Choose a different seat'}
                </button>
                {seatPickerOpen ? (
                  <div id="routine-seat-picker" className="space-y-1.5" data-testid="routine-seat-picker">
                    <Input
                      label="Search seats"
                      size="sm"
                      value={seatQuery}
                      placeholder="Type a seat name or id"
                      onChange={(event) => setSeatQuery(event.target.value)}
                    />
                    {seatOptions.length === 0 ? (
                      <p className="text-xs text-base-content/60" data-testid="routine-seat-empty">
                        No other seat matches “{seatQuery.trim()}”.
                      </p>
                    ) : (
                      <ul className="max-h-40 overflow-y-auto space-y-0.5" aria-label="Existing seats">
                        {seatOptions.map((seat) => (
                          <li key={seat.id}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs w-full justify-start gap-1.5"
                              data-testid={`routine-seat-option-${seat.id}`}
                              onClick={() => {
                                setChosenSeatId(seat.id)
                                setSeatPickerOpen(false)
                                setSeatQuery('')
                              }}
                            >
                              <span>{agentLabel({ id: seat.id, name: seat.name ?? null })}</span>
                              {seat.kind ? (
                                <span className="badge badge-xs badge-ghost">{seat.kind}</span>
                              ) : null}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </fieldset>

          <RoutineToolsFields
            tools={effectiveRoutineTools(editing)}
            instruction={editing.instruction}
            trigger={editing.trigger}
            onToggleOpenPullRequest={(enabled) => {
              const tools = toggleOpenPullRequestTool(effectiveRoutineTools(editing), enabled)
              if (editing.id) {
                // tools_explicit stays off the wire; without it locally the checkbox
                // keeps the trigger default and the uncheck looks ignored.
                void saveField({ tools }, { tools_explicit: true })
                return
              }
              setEditingState({ ...editing, tools, tools_explicit: true })
            }}
            onChangeTools={(tools) => {
              if (editing.id) {
                void saveField({ tools }, { tools_explicit: true })
                return
              }
              setEditingState({ ...editing, tools, tools_explicit: true })
            }}
            pickerOpen={toolsPickerOpen || undefined}
            suggestionDismissed={suggestionDismissed}
          />

          <RoutineMemoriesFields
            tools={effectiveRoutineTools(editing)}
            memory={editing.memories}
            onSaveMemory={(memories) => {
              if (!editing.id) {
                setEditingState({ ...editing, memories })
                return
              }
              void saveField({ memories })
            }}
          />

          {editing.next_run && trigger.kind !== ROUTINE_TRIGGER_CRON ? (
            <p
              className="flex items-center gap-1 text-xs text-base-content/60"
              data-testid="routine-next-run"
            >
              <Clock className="h-3 w-3" aria-hidden="true" />
              Next run {formatNextRunInZone(editing.next_run, 'UTC')}
            </p>
          ) : null}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={busy}
            data-testid="routine-editor-save"
            onClick={() => void handleSave()}
          >
            Save
          </Button>
        </div>
      </div>
    </div>
  )

  /**
   * Nested case: the host already owns a trap (`focus-trap` keeps ONE stack, and
   * activating a trap pauses the previous one), so this second trap takes Tab,
   * Escape and focus return for as long as the editor is open — and hands them
   * straight back when it closes. Its container is the dialog's own root, which
   * is the element the backdrop click and the testids already belong to.
   */
  if (!nestedInModalOverlay) return dialog
  return <OverlayFocusTrap onClose={onClose}>{dialog}</OverlayFocusTrap>
}

export default RoutineEditorDialog
