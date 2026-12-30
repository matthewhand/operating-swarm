/**
 * As-tool delegated action data model and parser (REQ-156 & Persona Avatar Accessories).
 *
 * An `as_tool` subtask runs a specialist/worker persona to produce a delegated result.
 * It is rendered as a distinct delegated action card showing worker persona, accessories,
 * input/result/status without becoming a user-facing assistant reply.
 */
import {
  normalizePersonaAccessories,
  type PersonaAccessories,
} from './personaAvatars'

export const DELEGATED_ACTION_TYPE = 'as_tool' as const

export interface DelegatedActionData {
  type: typeof DELEGATED_ACTION_TYPE
  id?: string
  workerPersona: string
  workerAgentId?: string
  toolName?: string
  status?: 'running' | 'done' | 'error' | string
  input?: string
  result?: string
  accessories?: PersonaAccessories
}

function stringifyValue(val: unknown): string | undefined {
  if (val == null) return undefined
  if (typeof val === 'string') return val.trim() || undefined
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

export function parseDelegatedAction(value: unknown): DelegatedActionData | null {
  if (!value) return null
  let raw: unknown = value

  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text.startsWith('{')) return null
    try {
      raw = JSON.parse(text)
    } catch {
      return null
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const type = String(obj.type || obj.kind || '').trim().toLowerCase()
  const isAsTool =
    type === 'as_tool' ||
    type === 'as-tool' ||
    type === 'delegated_action' ||
    Boolean(obj.is_as_tool || obj.isAsTool || obj.as_tool || obj.asTool)

  if (!isAsTool) return null

  const workerPersona =
    String(
      obj.worker_persona ||
        obj.workerPersona ||
        obj.persona ||
        obj.worker ||
        obj.target_agent ||
        obj.to_agent ||
        obj.agent ||
        '',
    ).trim() || 'Worker'

  const workerAgentId = String(obj.worker_agent_id || obj.workerAgentId || obj.agent_id || '').trim() || undefined
  const toolName = String(obj.tool_name || obj.toolName || obj.tool || obj.name || '').trim() || undefined
  const status = String(obj.status || 'done').trim().toLowerCase()
  const id = String(obj.id || obj.tool_call_id || '').trim() || undefined

  const input = stringifyValue(obj.input || obj.arguments || obj.args || obj.prompt)
  const result = stringifyValue(obj.result || obj.output || obj.response)

  const accessories = normalizePersonaAccessories(obj.accessories || obj.persona_accessories)

  return {
    type: DELEGATED_ACTION_TYPE,
    id,
    workerPersona,
    workerAgentId,
    toolName,
    status,
    input,
    result,
    accessories,
  }
}
