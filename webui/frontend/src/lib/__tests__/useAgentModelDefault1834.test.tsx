/**
 * #1834 — the agent editor's binding to the server home, tested on the network.
 *
 * The gap this file exists for
 * -----------------------------
 * `agentModelStore.ts` had the one ladder and the one PATCH, and no production
 * caller: the editor's model selects wrote `saveAgentEdit`, which is
 * localStorage. So the whole #1834 mechanism existed and the operator still got
 * "two browsers, two answers", because the place they choose the value was the
 * one place that never asked the server. These tests are about that binding.
 *
 * The claims, and why each is a claim rather than a restatement
 * --------------------------------------------------------------
 * 1. A choice reaches the **settings resource**, asserted on the `fetch` call
 *    and its body — not on a localStorage key, which is the bug, not the fix.
 * 2. A second reader, given only what the server returned, sees the choice.
 *    That is the issue's "two browsers, two answers" stated as a fact about
 *    payloads rather than about windows.
 * 3. Clearing sends an empty pair, so the seat inherits again.
 * 4. A rejected write resolves the **previously acknowledged** pair, so the
 *    control goes back to what is stored instead of showing a save that did not
 *    happen.
 * 5. A late response cannot overwrite a newer choice — the two-write race,
 *    forced to settle out of order with a deferred resolver.
 * 6. Hydration takes the server's pair over a legacy local pick, and promotes a
 *    legacy pick when the server is empty, exactly once.
 *
 * (5) is the one that would pass on an implementation that only ever had one
 * write in flight; (4) is the one that would pass on an implementation that
 * reported the requested value optimistically. Both go red on the obvious wrong
 * versions — see the mutation notes in the PR body rather than here, because a
 * comment claiming a red run is not the same as one.
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentModelDefault, pairForChoice } from '../useAgentModelDefault'
import { readAgentModelDefault } from '../agentModelStore'
import { saveAgentEdit, loadAgentEdit } from '../agentEdits'
import { useAgentStore } from '../agent-store'

type FetchCall = { url: string; method: string; body: Record<string, unknown> | null }

/** Every request the code under test made, in order. */
let calls: FetchCall[] = []
/** The settings row the server holds. The only durable state in these tests. */
let serverRow: Record<string, unknown> = {}
/** When set, PATCHes reject — the offline / 5xx case. */
let patchFails = false
/**
 * When set, a PATCH does not settle until its release function is called, so a
 * test can decide which of two in-flight writes lands first. This is how the
 * race in claim (5) is forced rather than hoped for.
 *
 * `holdPatches` being EMPTY is what makes a request held, not being non-empty —
 * the array starts empty and fills as requests arrive, so gating on its length
 * would hold nothing at all and the race test would pass for the wrong reason.
 */
let holdPatches = false
/** Releases for the currently held PATCHes, in arrival order. */
let releases: Array<() => void> = []

function ok(body: Record<string, unknown>): Response {
  return { ok: true, status: 200, json: async () => ({ object: 'agent_settings', ...body }) } as Response
}

function settingsBody(): Record<string, unknown> {
  return {
    agent_id: 'worker',
    new_chat_per_task: false,
    use_suggestions: false,
    command_allowlist: { allow: [], deny: [], ask: [] },
    mcp_tool_grants: [],
    mcp_tool_grants_set: false,
    default_model: '',
    default_model_provider: '',
    ...serverRow,
  }
}

function patchCalls(): FetchCall[] {
  return calls.filter((c) => c.method === 'PATCH' && c.url.includes('/settings/'))
}

beforeEach(() => {
  localStorage.clear()
  calls = []
  serverRow = {}
  patchFails = false
  holdPatches = false
  releases = []
  useAgentStore.setState({ llmProfileByAgent: {} })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method || 'GET').toUpperCase()
      let body: Record<string, unknown> | null = null
      if (typeof init?.body === 'string' && init.body) {
        body = JSON.parse(init.body) as Record<string, unknown>
      }
      calls.push({ url, method, body })
      if (method === 'PATCH') {
        if (patchFails) throw new Error('offline')
        if (holdPatches) await new Promise<void>((resolve) => releases.push(resolve))
        serverRow = {
          default_model: String(body?.default_model ?? ''),
          default_model_provider: String(body?.default_model_provider ?? ''),
        }
        return ok(settingsBody())
      }
      return ok(settingsBody())
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('#1834 the editor writes the default model to the server home', () => {
  it('PATCHes the settings resource, and a reader given only the server sees it', async () => {
    const { result } = renderHook(() => useAgentModelDefault('worker'))

    let settled: { provider: string; model: string } | null = null
    await act(async () => {
      settled = await result.current.choose({ provider: 'fast', model: 'gpt-5' })
    })

    // The write went to the settings resource, with both halves named.
    expect(patchCalls()).toHaveLength(1)
    expect(patchCalls()[0].url).toContain('/v1/agents/worker/settings/')
    expect(patchCalls()[0].body).toMatchObject({
      default_model: 'gpt-5',
      default_model_provider: 'fast',
    })
    expect(settled).toEqual({ provider: 'fast', model: 'gpt-5' })

    // The issue's own words: "two browsers, two answers". A reader that has only
    // the server's payload — which is all a second browser has — sees the
    // choice, and reports it as explicit rather than inherited.
    const otherBrowser = readAgentModelDefault('worker', settingsBody() as never)
    expect(otherBrowser.model).toBe('gpt-5')
    expect(otherBrowser.provider).toBe('fast')
    expect(otherBrowser.source).toBe('agent')
    expect(otherBrowser.explicit).toBe(true)
  })

  it('clearing sends an empty pair, so the seat inherits again', async () => {
    const { result } = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      await result.current.choose({ provider: 'fast', model: 'gpt-5' })
    })
    await act(async () => {
      await result.current.choose({ provider: 'fast', model: '' })
    })

    const last = patchCalls()[patchCalls().length - 1]
    expect(last.body).toMatchObject({ default_model: '', default_model_provider: '' })
    // Inherit is a state, and it is reachable: the resolution says so rather than
    // reporting a fallback with the confidence of a choice.
    expect(readAgentModelDefault('worker', settingsBody() as never).source).toBe('unset')
  })

  it('a rejected write resolves the pair the server already had, not the one asked for', async () => {
    const { result } = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      await result.current.choose({ provider: 'fast', model: 'gpt-5' })
    })
    expect(result.current.value).toEqual({ provider: 'fast', model: 'gpt-5' })

    patchFails = true
    let settled: unknown = 'unset'
    await act(async () => {
      settled = await result.current.choose({ provider: 'other', model: 'gpt-4' })
    })

    // Resolves the stored pair so the caller puts it back on screen...
    expect(settled).toEqual({ provider: 'fast', model: 'gpt-5' })
    // ...and the hook's own state is the stored pair, not the rejected request.
    expect(result.current.value).toEqual({ provider: 'fast', model: 'gpt-5' })
    expect(result.current.error).toMatch(/gpt-4/)
    // The server row never saw the rejected value.
    expect(serverRow.default_model).toBe('gpt-5')
  })

  it('a late response cannot overwrite a newer choice', async () => {
    // Releases are owned by the test and every one is released in a `finally`.
    // A held PATCH that outlives its test keeps a promise pending inside the
    // mocked `fetch`, and a pending `act` scope poisons every later `renderHook`
    // in the file — which reads as "the hook returns null" rather than as the
    // timeout it is.
    holdPatches = true
    const held = releases
    const { result } = renderHook(() => useAgentModelDefault('worker'))

    let first!: Promise<unknown>
    let second!: Promise<unknown>
    try {
      await act(async () => {
        // Two picks, the second issued while the first is still in flight. Both
        // requests reach the network layer; which one lands is this test's call.
        first = result.current.choose({ provider: '', model: 'slow-pick' })
        await new Promise((resolve) => setTimeout(resolve, 0))
        second = result.current.choose({ provider: '', model: 'new-pick' })
        // Wait for both requests to reach the network layer. A fixed number of
        // ticks would be guessing at how many awaits `apiPatch` takes, and a
        // wrong guess fails as "no release" rather than as "wrong order".
        await waitFor(() => expect(held).toHaveLength(2))

        // Settle the NEWER request first — the out-of-order case.
        const [, newer] = held
        newer()
        expect(await second).toEqual({ provider: '', model: 'new-pick' })
      })

      expect(result.current.value).toEqual({ provider: '', model: 'new-pick' })

      await act(async () => {
        held[0]()
        await first
      })

      // The late arrival describes a world the operator has moved on from. It
      // must not rewind the control, and it must not report itself as settled —
      // `null` is the signal for "a later choice owns these controls".
      expect(result.current.value).toEqual({ provider: '', model: 'new-pick' })
      expect(await first).toBeNull()
    } finally {
      for (const release of held) release()
      holdPatches = false
    }
  })

  it('hydration takes the server pair over a legacy local pick', async () => {
    // The legacy store holds a pick written by the pre-#1834 editor.
    saveAgentEdit('worker', { llmOverride: 'legacy-pick' })
    expect(loadAgentEdit('worker').llmOverride).toBe('legacy-pick')

    const { result } = renderHook(() => useAgentModelDefault('worker'))
    let settled: unknown = 'unset'
    await act(async () => {
      settled = await result.current.hydrate({
        default_model: 'declared-model',
        default_model_provider: 'declared-provider',
      } as never)
    })

    // The server is the home, so the cache does not get to overrule it.
    expect(settled).toEqual({ provider: 'declared-provider', model: 'declared-model' })
    expect(result.current.value).toEqual({
      provider: 'declared-provider',
      model: 'declared-model',
    })
    // And nothing was promoted over it.
    expect(patchCalls()).toHaveLength(0)
  })

  it('hydration promotes a legacy pick once when the server is empty, and is idempotent', async () => {
    saveAgentEdit('worker', { llmOverride: 'legacy-pick' })
    const { result } = renderHook(() => useAgentModelDefault('worker'))

    let first: unknown = 'unset'
    await act(async () => {
      first = await result.current.hydrate({ default_model: '', default_model_provider: '' } as never)
    })
    expect(first).toEqual({ provider: '', model: 'legacy-pick' })
    expect(patchCalls()).toHaveLength(1)

    // A second open of the same panel: the server now holds it, so there is
    // nothing to promote and nothing is written.
    const second = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      expect(
        await second.result.current.hydrate(settingsBody() as never),
      ).toEqual({ provider: '', model: 'legacy-pick' })
    })
    expect(patchCalls()).toHaveLength(1)
  })

  it('hydration does not clobber a choice the operator already made', async () => {
    const { result } = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      await result.current.choose({ provider: '', model: 'chosen-now' })
    })
    // The settings fetch resolves after the click. #592's rule, for this field.
    await act(async () => {
      expect(
        await result.current.hydrate({
          default_model: 'server-says-otherwise',
          default_model_provider: '',
        } as never),
      ).toBeNull()
    })
    expect(result.current.value).toEqual({ provider: '', model: 'chosen-now' })
  })

  it('the acknowledged pair is what a re-open shows, with no second write', async () => {
    const first = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      await first.result.current.choose({ provider: 'fast', model: 'gpt-5' })
    })
    first.unmount()

    const reopened = renderHook(() => useAgentModelDefault('worker'))
    await act(async () => {
      expect(await reopened.result.current.hydrate(settingsBody() as never)).toEqual({
        provider: 'fast',
        model: 'gpt-5',
      })
    })
    await waitFor(() => expect(patchCalls()).toHaveLength(1))
  })
})

describe('#1834 the provider / model / profile id mapping', () => {
  it('an omitted provider keeps the current one, so each select changes one half', () => {
    expect(pairForChoice({ model: 'next-model' }, { provider: 'fast', model: 'old' })).toEqual({
      provider: 'fast',
      model: 'next-model',
    })
  })

  it('clearing the model clears the provider too, because half a default is not a default', () => {
    // `validate_agent_default` rejects a provider with no model, so sending one
    // alone is a 400 and silently keeping it is a default nobody chose.
    expect(pairForChoice({ model: '' }, { provider: 'fast', model: 'old' })).toEqual({
      provider: '',
      model: '',
    })
    expect(pairForChoice(undefined, { provider: 'fast', model: 'old' })).toEqual({
      provider: '',
      model: '',
    })
  })

  it('an explicit empty provider is sent as empty rather than falling back', () => {
    expect(pairForChoice({ provider: '', model: 'next' }, { provider: 'fast', model: 'old' })).toEqual({
      provider: '',
      model: 'next',
    })
  })
})
