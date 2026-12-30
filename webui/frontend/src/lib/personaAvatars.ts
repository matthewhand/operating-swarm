/**
 * #527 — per-persona avatar themes for openai-agents blueprint seats.
 *
 * A blueprint that declares multiple personas (REQ-81 static parse) may carry
 * one avatar theme per persona. Assignments live in localStorage under
 * `swarm_persona_avatar_themes` keyed `agentId → persona → theme`, mirroring
 * the `avatarThemeByAgent` per-agent pattern.
 *
 * Chat-row attribution (`personaForAgentMessage`) is deliberately honest:
 * the explicit `persona` field wins; otherwise `sender`/`agent` must exactly
 * match a *declared* persona name (case-insensitive); everything else belongs
 * to the agent itself, so nothing is ever invented.
 */
import type { AvatarTheme } from '../types/agent'
import type { ChatMessage } from '../types/agent'

export const PERSONA_AVATAR_THEMES_KEY = 'swarm_persona_avatar_themes'

/** agentId → persona name → avatar theme. */
export type PersonaAvatarThemeMap = Record<string, AvatarTheme>

export type PersonaAvatarThemeStore = Record<string, PersonaAvatarThemeMap>

export interface DeclaredPersona {
  name: string
}

function readStore(): PersonaAvatarThemeStore {
  try {
    const raw = localStorage.getItem(PERSONA_AVATAR_THEMES_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as PersonaAvatarThemeStore
  } catch {
    return {}
  }
}

function writeStore(store: PersonaAvatarThemeStore): void {
  try {
    localStorage.setItem(PERSONA_AVATAR_THEMES_KEY, JSON.stringify(store))
  } catch {
    /* persistence is best-effort */
  }
}

export function personaAvatarThemes(agentId: string | null | undefined): PersonaAvatarThemeMap {
  const key = String(agentId || '').trim()
  if (!key) return {}
  return readStore()[key] ?? {}
}

export function setPersonaAvatarTheme(
  agentId: string | null | undefined,
  persona: string,
  theme: AvatarTheme,
): void {
  const key = String(agentId || '').trim()
  if (!key || !persona) return
  const store = readStore()
  const next: PersonaAvatarThemeMap = { ...(store[key] ?? {}) }
  next[persona] = theme
  writeStore({ ...store, [key]: next })
}

export function clearPersonaAvatarTheme(
  agentId: string | null | undefined,
  persona: string,
): void {
  const key = String(agentId || '').trim()
  if (!key || !persona) return
  const store = readStore()
  const current = store[key]
  if (!current || !(persona in current)) return
  const next = { ...current }
  delete next[persona]
  writeStore({ ...store, [key]: next })
}

export const PERSONA_AVATAR_ACCESSORIES_KEY = 'swarm_persona_avatar_accessories'

export type PersonaHat = 'top_hat' | 'baseball_cap' | 'sunhat'
export type PersonaEyewear = 'glasses' | 'monocle'

export interface PersonaAccessories {
  hat?: PersonaHat | null
  glasses?: boolean | null
  monocle?: boolean | null
}

export type PersonaAccessoriesMap = Record<string, PersonaAccessories>
export type PersonaAccessoriesStore = Record<string, PersonaAccessoriesMap>

export const PERSONA_HAT_LABELS: Record<PersonaHat, string> = {
  top_hat: 'Top hat',
  baseball_cap: 'Baseball cap',
  sunhat: 'Ribbon sunhat',
}

export function normalizePersonaAccessories(raw: unknown): PersonaAccessories | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  if (Array.isArray(raw)) {
    let hat: PersonaHat | undefined
    let glasses: boolean | undefined
    let monocle: boolean | undefined
    for (const item of raw) {
      const s = String(item || '').trim().toLowerCase()
      if (s === 'top_hat' || s === 'top-hat' || s === 'tophat') hat = 'top_hat'
      else if (s === 'baseball_cap' || s === 'baseball-cap' || s === 'baseballcap' || s === 'cap') hat = 'baseball_cap'
      else if (s === 'sunhat' || s === 'ribbon_hat' || s === 'ribbon_sunhat' || s === 'ribbon-sunhat' || s === 'ribbon') hat = 'sunhat'
      else if (s === 'glasses') glasses = true
      else if (s === 'monocle') monocle = true
    }
    if (!hat && !glasses && !monocle) return undefined
    const res: PersonaAccessories = {}
    if (hat) res.hat = hat
    if (glasses) res.glasses = true
    if (monocle) res.monocle = true
    return res
  }
  const obj = raw as Record<string, unknown>
  let hat: PersonaHat | undefined
  const rawHat = String(obj.hat || '').trim().toLowerCase()
  if (rawHat === 'top_hat' || rawHat === 'top-hat' || rawHat === 'tophat') hat = 'top_hat'
  else if (rawHat === 'baseball_cap' || rawHat === 'baseball-cap' || rawHat === 'baseballcap' || rawHat === 'cap') hat = 'baseball_cap'
  else if (rawHat === 'sunhat' || rawHat === 'ribbon_hat' || rawHat === 'ribbon_sunhat' || rawHat === 'ribbon-sunhat' || rawHat === 'ribbon') hat = 'sunhat'

  const glasses = obj.glasses === true || obj.glasses === 'true' || obj.eyewear === 'glasses'
  const monocle = obj.monocle === true || obj.monocle === 'true' || obj.eyewear === 'monocle'

  if (!hat && !glasses && !monocle) return undefined
  const res: PersonaAccessories = {}
  if (hat) res.hat = hat
  if (glasses) res.glasses = true
  if (monocle) res.monocle = true
  return res
}

function readAccessoriesStore(): PersonaAccessoriesStore {
  try {
    const raw = localStorage.getItem(PERSONA_AVATAR_ACCESSORIES_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as PersonaAccessoriesStore
  } catch {
    return {}
  }
}

function writeAccessoriesStore(store: PersonaAccessoriesStore): void {
  try {
    localStorage.setItem(PERSONA_AVATAR_ACCESSORIES_KEY, JSON.stringify(store))
  } catch {
    /* persistence is best-effort */
  }
}

export function personaAvatarAccessories(agentId: string | null | undefined): PersonaAccessoriesMap {
  const key = String(agentId || '').trim()
  if (!key) return {}
  const store = readAccessoriesStore()
  return store[key] ?? {}
}

export function setPersonaAvatarAccessories(
  agentId: string | null | undefined,
  persona: string,
  accessories: PersonaAccessories,
): void {
  const key = String(agentId || '').trim()
  if (!key || !persona) return
  const store = readAccessoriesStore()
  const next: PersonaAccessoriesMap = { ...(store[key] ?? {}) }
  const normalized = normalizePersonaAccessories(accessories)
  if (!normalized) {
    delete next[persona]
  } else {
    next[persona] = normalized
  }
  writeAccessoriesStore({ ...store, [key]: next })
}

export function clearPersonaAvatarAccessories(
  agentId: string | null | undefined,
  persona: string,
): void {
  const key = String(agentId || '').trim()
  if (!key || !persona) return
  const store = readAccessoriesStore()
  const current = store[key]
  if (!current || !(persona in current)) return
  const next = { ...current }
  delete next[persona]
  writeAccessoriesStore({ ...store, [key]: next })
}

export function personaAccessoriesAriaLabel(
  personaName?: string | null,
  accessories?: PersonaAccessories | null,
): string {
  const norm = normalizePersonaAccessories(accessories)
  if (!norm) return personaName ? `${personaName} avatar` : 'Avatar'
  const parts: string[] = []
  if (norm.hat === 'top_hat') parts.push('top hat')
  else if (norm.hat === 'baseball_cap') parts.push('baseball cap')
  else if (norm.hat === 'sunhat') parts.push('sunhat with ribbon')
  else if (norm.hat) parts.push(String(norm.hat).toLowerCase())
  if (norm.glasses) parts.push('glasses')
  if (norm.monocle) parts.push('monocle')
  const wearing = parts.length > 0 ? `wearing ${parts.join(', ')}` : ''
  if (personaName) {
    return wearing ? `${personaName}, ${wearing}` : `${personaName} avatar`
  }
  return wearing ? `Avatar ${wearing}` : 'Avatar'
}

/**
 * Which declared persona produced a chat row, or `null` when the row belongs
 * to the agent itself (or the name matches nothing declared).
 */
export function personaForAgentMessage(
  message: Pick<ChatMessage, 'persona' | 'sender' | 'agent'>,
  personas: readonly DeclaredPersona[] | undefined,
): string | null {
  const declared = (personas ?? []).map((row) => row.name).filter(Boolean)
  // Single-persona (or absent) rosters never attribute — there is nothing to
  // switch between.
  if (declared.length < 2) return null
  const explicit = typeof message.persona === 'string' ? message.persona.trim() : ''
  if (explicit) {
    const match = declared.find((name) => name.toLowerCase() === explicit.toLowerCase())
    return match ?? null
  }
  const candidates = [message.sender, message.agent]
  for (const candidate of candidates) {
    const name = typeof candidate === 'string' ? candidate.trim() : ''
    if (!name) continue
    const match = declared.find(
      (declaredName) => declaredName.toLowerCase() === name.toLowerCase(),
    )
    if (match) return match
  }
  return null
}
