/**
 * #1834 — the agent editor's per-agent default model, bound to the server home.
 *
 * What this is for
 * -----------------
 * `agentModelStore.ts` owns the one ladder and the one PATCH, and until this
 * hook existed **neither had a production caller**: the editor's model selects
 * wrote `saveAgentEdit(...)`, which is `localStorage`. So the pick survived a
 * reload in one browser and nothing else — a second tab, or the operator's own
 * settings pane, answered differently. That is the defect the issue opens with
 * ("two browsers, two answers"), and it was still true with the server field,
 * the resolver and the provenance all in place, because the one place an
 * operator actually chooses the value was the one place that never asked the
 * server.
 *
 * So this hook is the editor's binding to that home. It owns three things the
 * ladder does not, all of which are about *time* rather than about which value
 * wins:
 *
 *   - **A late response cannot overwrite a newer choice.** `saveAgentSettings`
 *     falls back to a locally-assembled object on a transport failure, so two
 *     writes can settle out of order. Every `choose` takes a ticket; a
 *     resolution only lands while its ticket is still the newest. Without this,
 *     picking A then B quickly can leave the control showing A.
 *   - **A failed write returns the control to what the server acknowledged**,
 *     not to what was asked for. The editor shows the stored value, so a save
 *     that did not happen must not be visible.
 *   - **Hydration never clobbers a choice the operator already made.** The same
 *     rule `#592` states for the seat toggles: the settings fetch resolves after
 *     the panel is interactive, and a server default landing then must not win
 *     over a click.
 *
 * The one-way legacy migration is here too, for the same reason it is not in
 * `agentModelStore.ts`: promoting a browser's pick into the home is a
 * *lifecycle* decision, and the only place that knows the server has answered
 * is the editor's hydrate. `migrateLegacy` is idempotent and refuses to
 * overwrite, so calling it on every open is safe.
 *
 * Provider vs model vs profile id
 * ------------------------------
 * Three id namespaces meet in this panel and the server field has two slots, so
 * the mapping is stated rather than guessed:
 *
 * | editor control        | server slot              | what it is |
 * |-----------------------|--------------------------|------------|
 * | Model                 | `default_model`          | the **routing id**. For an API seat this is what `apiModelOptionsFromProfiles` put in the select: an LLM-profile id *or* a bare model id, because this codebase routes on either. |
 * | API / LLM profile     | `default_model_provider` | which configured profile the seat routes through. Not the vendor registry's provider id — the editor offers no provider control, and inventing one would be a slot nothing can fill. |
 * | CLI                   | *not written here*       | a different axis. A CLI seat's model is a CLI model id with no API provider, so its `default_model_provider` stays `''`. |
 *
 * `default_model` therefore carries the routing id, which is exactly what
 * `preferences_default_pair` already does when it migrates the legacy dropdown's
 * `api` field into the model slot beside an empty provider. One rule sits on
 * top: **clearing either half clears both**, because `validate_agent_default`
 * refuses a provider with no model ("half a default is not a default"). Asking
 * to inherit is therefore reachable by clearing the pair, and not by leaving
 * one select dangling over a provider the other no longer matches.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { migrateLegacyAgentModelDefault, writeAgentModelDefault } from './agentModelStore'
import type { AgentSettings } from './agentSettings'

/** The pair the server stores: a provider slot and a routing id. */
export interface AgentModelDefaultPair {
  provider: string
  model: string
}

/** "Inherits" — the only pair with nothing chosen in it. */
export const INHERITED_AGENT_MODEL_DEFAULT: AgentModelDefaultPair = { provider: '', model: '' }

function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** The pair a settings payload already holds, or `null` when it holds none. */
export function pairFromSettings(
  settings: Partial<AgentSettings> | null | undefined,
): AgentModelDefaultPair | null {
  const model = trimmed(settings?.default_model)
  if (!model) return null
  return { provider: trimmed(settings?.default_model_provider), model }
}

/**
 * The pair to send for a choice, with clearing applied to both halves.
 *
 * Exported so the mapping above is testable without a component, and so no
 * second caller can invent a third convention for what clearing means. An
 * omitted `provider` keeps the current one — the editor's two selects each
 * change one half of one pair and must not blank the other by accident.
 */
export function pairForChoice(
  next: Partial<AgentModelDefaultPair> | null | undefined,
  current: AgentModelDefaultPair,
): AgentModelDefaultPair {
  const model = trimmed(next?.model)
  // Clearing the model is how an operator asks to inherit, and inheritance is a
  // statement about the whole pair. A provider with no model is a 400, and a
  // provider with no model kept locally is a default nobody chose.
  if (!model) return { ...INHERITED_AGENT_MODEL_DEFAULT }
  const provider = next?.provider === undefined ? current.provider : trimmed(next.provider)
  return { provider, model }
}

export interface UseAgentModelDefault {
  /** The pair the server last acknowledged. Never a pending choice. */
  value: AgentModelDefaultPair
  /** True while a write is in flight. */
  saving: boolean
  /** Why the last write did not land, or `null`. */
  error: string | null
  /** True once the operator has chosen in this session. */
  touched: boolean
  /**
   * Settle the pair from the server's answer, once the fetch has returned.
   *
   * Resolves the pair the panel should show, or `null` when it should keep what
   * it is already showing:
   *
   * - the operator has already chosen this session — `null`, because a fetch
   *   that resolves after a click must not win over the click;
   * - the home holds a pair — that pair, adopted. The server is the home, so a
   *   legacy local store does not get to overrule it;
   * - the home is empty and a legacy store has a pick — the promoted pair,
   *   which is now the explicit default and no longer a cache;
   * - the home is empty and nothing local has a pick — `null`, so the panel
   *   keeps showing "inherits".
   *
   * Returning the pair rather than only setting it is deliberate: the caller
   * has to copy it into its own selects in the same tick, and reading it back
   * out of a `useState` would hand it the pre-settle value.
   */
  hydrate: (
    settings: Partial<AgentSettings> | null | undefined,
    installationDefault?: string | null,
  ) => Promise<AgentModelDefaultPair | null>
  /**
   * Persist a choice; resolve the pair the **server** now holds.
   *
   * - the stored pair, when the PATCH confirmed the choice;
   * - the last acknowledged pair, when it did not — so a caller that mirrors
   *   this into its own controls puts back what is actually stored instead of
   *   leaving a rejected choice on screen;
   * - `null`, when a newer choice has superseded this one or the component is
   *   gone. `null` means "do not touch the control": a later choice owns it, and
   *   rewriting it here is exactly the late-response clobber this exists to
   *   prevent.
   */
  choose: (next: Partial<AgentModelDefaultPair> | null | undefined) => Promise<AgentModelDefaultPair | null>
  /** Clear this session's error and touch flag — the editor's reset path. */
  reset: () => void
}

export function useAgentModelDefault(agentId: string): UseAgentModelDefault {
  const id = (agentId || '').trim()
  const [value, setValue] = useState<AgentModelDefaultPair>(INHERITED_AGENT_MODEL_DEFAULT)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)

  /** Newest write wins; an older resolution is discarded on arrival. */
  const ticketRef = useRef(0)
  /** The last pair the server confirmed. A failed write falls back to this. */
  const acknowledgedRef = useRef<AgentModelDefaultPair>(INHERITED_AGENT_MODEL_DEFAULT)
  const touchedRef = useRef(false)
  /** False once unmounted, so no resolution can write into a dead component. */
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // A write still in flight belongs to the previous agent. Retiring its
      // ticket means its resolution is discarded even if it lands late.
      ticketRef.current += 1
    }
  }, [id])

  const adopt = useCallback((pair: AgentModelDefaultPair) => {
    acknowledgedRef.current = pair
    setValue(pair)
  }, [])

  const hydrate = useCallback(
    async (
      settings: Partial<AgentSettings> | null | undefined,
      installationDefault?: string | null,
    ): Promise<AgentModelDefaultPair | null> => {
      if (touchedRef.current) return null
      const stored = pairFromSettings(settings)
      if (stored) {
        adopt(stored)
        return stored
      }
      // The home is empty. Promote the browser's pick once, so the legacy stores
      // stop being a source of truth only one browser can see. Idempotent, and
      // it refuses to overwrite, so this is safe on every open.
      const migrated = await migrateLegacyAgentModelDefault(id, settings, installationDefault)
      // A late fetch for a previous agent must not adopt into this one.
      if (!mountedRef.current) return null
      // A legacy rung carries no provider — all three of the client ladder's
      // legacy rungs resolve with an empty provider — so the promotion invents
      // nothing, and the operator can see the pair is only half declared.
      if (!migrated) return null
      const pair = { provider: '', model: migrated }
      adopt(pair)
      return pair
    },
    [id, adopt],
  )

  const choose = useCallback(
    async (next: Partial<AgentModelDefaultPair> | null | undefined) => {
      const pair = pairForChoice(next, acknowledgedRef.current)
      const ticket = (ticketRef.current += 1)
      touchedRef.current = true
      setTouched(true)
      setError(null)
      setSaving(true)
      const superseded = () => !mountedRef.current || ticket !== ticketRef.current
      try {
        const saved = await writeAgentModelDefault(id, pair)
        // A newer choice already went out, so this answer describes a world the
        // operator has moved on from. Adopting it would rewind the control.
        if (superseded()) return null
        const settled = { provider: saved.provider, model: saved.model }
        acknowledgedRef.current = settled
        setValue(settled)
        return settled
      } catch (err) {
        if (superseded()) return null
        // Report what is stored, not what was asked for. `saveAgentSettings`
        // answers `default_model: ''` on a transport failure, so reaching this
        // branch means the PATCH did not confirm the value.
        setError(
          err instanceof Error ? err.message : 'Could not save the default model.',
        )
        return acknowledgedRef.current
      } finally {
        if (!superseded()) setSaving(false)
      }
    },
    [id],
  )

  const reset = useCallback(() => {
    touchedRef.current = false
    setTouched(false)
    setError(null)
  }, [])

  return { value, saving, error, touched, hydrate, choose, reset }
}
