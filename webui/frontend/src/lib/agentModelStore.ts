/**
 * The one read path and the one write path for a per-agent default model.
 *
 * `agentModelDefault.ts` is the pure ladder; this is where it meets the three
 * stores it replaces. It is the only module that reads all of them, and the
 * only one that writes a per-agent model, so "which store won" has one answer
 * rather than four.
 *
 * **The server is the home.** `writeAgentModelDefault` PATCHes
 * `/v1/agents/<id>/settings/` and then fills the two local caches so the
 * surfaces that still read them keep answering — a one-way cache fill, not a
 * second source of truth.
 *
 * What is deliberately **not** mirrored, and why:
 *
 * * `agentEdits` (`llmOverride` / `profileOverride` / `inferenceList`) is left
 *   alone. `loadInferenceList` feeds `providerScopeForAgent`, which is the
 *   #1812 boundary: writing a single `llm:` seat into it would re-scope a seat
 *   that currently has no inference override, from the row's own declared kind
 *   to `api:api`. A model default is not a provider reassignment. Store 3 is
 *   read here as a legacy rung and never written.
 * * The `agent-store` mirror goes through `setAgentLlmProfile`, which rewrites
 *   the whole `agent_llm_profiles` record from in-memory state, so it runs only
 *   after the settings PATCH has resolved — a failed save must not leave a
 *   cache that disagrees with the server.
 *
 * **Reads never write.** `readAgentModelDefault` is safe to call from a render.
 */

import {
  loadAgentDropdownChoice,
  saveAgentSettings,
  saveLocalAgentDropdown,
  type AgentSettings,
} from './agentSettings'
import {
  resolveAgentModelDefault,
  type AgentModelDefault,
  type AgentModelDefaultRungs,
} from './agentModelDefault'
import { loadAgentEdit, loadInferenceList } from './agentEdits'
import { useAgentStore } from './agent-store'

/** The server home's rung, as read off a settings payload. */
function fromServer(
  settings: Partial<AgentSettings> | null | undefined,
): { provider: string; model: string } | null {
  const model = typeof settings?.default_model === 'string' ? settings.default_model.trim() : ''
  if (!model) return null
  const provider =
    typeof settings?.default_model_provider === 'string'
      ? settings.default_model_provider.trim()
      : ''
  return { provider, model }
}

/**
 * Every rung for one agent, in the order the ladder reads them.
 *
 * `server` is the settings payload when the caller already has one; pass
 * `undefined` when it does not and only the legacy stores are consulted — a
 * caller that has not loaded settings must not silently read a cache as if it
 * were the home.
 */
export function agentModelDefaultRungs(
  agentId: string,
  server: Partial<AgentSettings> | null | undefined,
  installationDefault?: string | null,
): AgentModelDefaultRungs {
  const id = (agentId || '').trim()
  const edit = loadAgentEdit(id) || {}
  return {
    agent: fromServer(server),
    dropdown: loadAgentDropdownChoice(id),
    store: useAgentStore.getState().llmProfileByAgent[id] ?? '',
    edits: {
      seats: loadInferenceList(id),
      profileOverride: edit.profileOverride ?? '',
      llmOverride: edit.llmOverride ?? '',
    },
    installationDefault: installationDefault ?? '',
  }
}

/** The one reader. `installationDefault` is the installation's floor. */
export function readAgentModelDefault(
  agentId: string,
  server?: Partial<AgentSettings> | null,
  installationDefault?: string | null,
): AgentModelDefault {
  return resolveAgentModelDefault(agentModelDefaultRungs(agentId, server, installationDefault))
}

/**
 * Migrate a legacy per-agent pick into the server home, once.
 *
 * One-way and idempotent, and it refuses to overwrite: an agent that already
 * has an explicit server default keeps it, because "the server has no opinion"
 * and "the server says something different" are different states, and only the
 * first is a migration. Returns the id that was written, or `null` when there
 * was nothing to migrate or the write failed.
 *
 * This is the legacy import path from `agentSettings.ts`
 * (`seedAgentDropdownsFromLegacyStore`) plus the two editor stores, in one
 * direction: browser → server. It is never run in reverse.
 */
export async function migrateLegacyAgentModelDefault(
  agentId: string,
  server?: Partial<AgentSettings> | null,
  installationDefault?: string | null,
): Promise<string | null> {
  if (fromServer(server)) return null
  const legacy = readAgentModelDefault(agentId, null, installationDefault)
  if (legacy.source !== 'dropdown' && legacy.source !== 'store' && legacy.source !== 'edits') {
    return null
  }
  try {
    const saved = await saveAgentSettings(agentId, {
      default_model_provider: legacy.provider,
      default_model: legacy.model,
    })
    return (saved.default_model || '').trim() || null
  } catch {
    return null
  }
}

/**
 * The one writer. PATCH the home, then fill the local caches.
 *
 * Throws when the server did not confirm the value. `saveAgentSettings` falls
 * back to a locally-assembled object on a transport failure, and reporting that
 * as `explicit: true` would tell the operator their default was stored when it
 * was not — the one answer this module exists to stop giving.
 */
export async function writeAgentModelDefault(
  agentId: string,
  value: { provider?: string | null; model?: string | null },
  options: { mirror?: boolean } = {},
): Promise<AgentModelDefault> {
  const provider = (value.provider ?? '').trim()
  const model = (value.model ?? '').trim()
  const saved = await saveAgentSettings(agentId, {
    default_model_provider: provider,
    default_model: model,
  })
  const confirmed = (saved.default_model ?? '').trim()
  if (model && confirmed !== model) {
    throw new Error(`Default model ${model} was not stored for ${agentId}.`)
  }
  if (options.mirror !== false) mirrorLegacyAgentModelDefault(agentId, saved)
  return {
    provider: (saved.default_model_provider ?? provider).trim(),
    model: confirmed,
    source: 'agent',
    explicit: true,
  }
}

/**
 * Fill the local caches from the server's answer.
 *
 * Reconciliation, not a write-back of intent: it only ever asserts what the home
 * already holds, and it never invents a default the server did not return.
 *
 * **An empty answer is mirrored too.** This used to return early when the server
 * named no model, on the reasoning that a reconciliation only adds. That made
 * *clearing* the one write it could not represent: the PATCH set the home to
 * `("" , "")`, the mirror skipped, and the legacy `agent_dropdowns.api` /
 * `agent_llm_profiles` entries kept the value the operator had just cleared — so
 * the ladder answered `source: "dropdown"` with a model nobody had chosen any
 * more. A cache that survives its own deletion is a second source of truth, which
 * is the thing #1834 exists to delete. Both writers already treat an empty value
 * as "remove this entry", so mirroring it is the honest direction.
 */
export function mirrorLegacyAgentModelDefault(
  agentId: string,
  settings: Partial<AgentSettings> | null | undefined,
): void {
  const model = (settings?.default_model ?? '').trim()
  const id = (agentId || '').trim()
  if (!id) return
  saveLocalAgentDropdown(id, { api: model })
  useAgentStore.getState().setAgentLlmProfile(id, model)
}
