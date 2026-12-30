import { useEffect, useState } from 'react'
import { AGENT_PROFILE_CHANGED_EVENT, peekAgentProfile } from '../agentProfile'
import {
  DEFAULT_AVATAR_BODY_SHAPE,
  isAvatarBodyShape,
  resolveBodyShape,
  type AvatarBodyShape,
} from './shapes'

export const AVATAR_BODY_LOOK_STORAGE_KEY = 'swarm_avatar_body_look'
export const AVATAR_BODY_LOOK_CHANGED_EVENT = 'swarm:avatar-body-look-changed'
export const AVATAR_BODY_SHAPE_MIGRATED_KEY = 'swarm_avatar_body_shape_migrated'

type ShapeMap = Record<string, AvatarBodyShape>

/** In-flight profile writes, shared so a second open joins the first. */
const migrating = new Map<string, Promise<boolean>>()

let memory: ShapeMap = {}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readLocal(): ShapeMap {
  try {
    const raw = window.localStorage.getItem(AVATAR_BODY_LOOK_STORAGE_KEY)
    if (!raw) return {}
    const rec = asRecord(JSON.parse(raw))
    if (!rec) return {}
    const out: ShapeMap = {}
    for (const [id, value] of Object.entries(rec)) {
      if (isAvatarBodyShape(value)) out[id] = value
    }
    return out
  } catch {
    return {}
  }
}

function writeLocal(map: ShapeMap): void {
  try {
    window.localStorage.setItem(AVATAR_BODY_LOOK_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* best-effort */
  }
}

function mergeFromDisk(): ShapeMap {
  return { ...readLocal(), ...memory }
}

function hydrate(): void {
  memory = mergeFromDisk()
}

if (typeof window !== 'undefined') {
  hydrate()
}

function emit(agentId?: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent(AVATAR_BODY_LOOK_CHANGED_EVENT, { detail: { agentId } }),
    )
  } catch {
    /* tests */
  }
}

function readMigrated(): Set<string> {
  try {
    const raw = window.localStorage.getItem(AVATAR_BODY_SHAPE_MIGRATED_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((id): id is string => typeof id === 'string' && Boolean(id)))
  } catch {
    return new Set()
  }
}

function writeMigrated(ids: Set<string>): void {
  try {
    window.localStorage.setItem(AVATAR_BODY_SHAPE_MIGRATED_KEY, JSON.stringify([...ids]))
  } catch {
    /* best-effort */
  }
}

export function markAvatarBodyShapeMigrated(agentId: string): void {
  if (!agentId) return
  const next = readMigrated()
  next.add(agentId)
  writeMigrated(next)
  saveAvatarBodyShape(agentId, null)
}

export function isAvatarBodyShapeMigrated(agentId: string): boolean {
  return Boolean(agentId) && readMigrated().has(agentId)
}

/**
 * Copy one leftover localStorage shape onto the profile, once.
 *
 * The latch is written only after `persist` resolves. A rejected write leaves
 * the local shape in place so the next open can try again. A shape already on
 * the profile wins: the leftover local copy is dropped and is not written
 * over the server. No leftover still latches, so a later local write cannot
 * resurrect itself.
 */
export async function migrateLocalBodyShapeToProfile(
  agentId: string,
  persist: (shape: AvatarBodyShape) => Promise<void> | void,
  profileShape?: unknown,
): Promise<boolean> {
  if (!agentId) return false
  const pending = migrating.get(agentId)
  if (pending) return pending
  if (isAvatarBodyShapeMigrated(agentId)) {
    saveAvatarBodyShape(agentId, null)
    return false
  }
  if (isAvatarBodyShape(profileShape)) {
    markAvatarBodyShapeMigrated(agentId)
    return false
  }
  const local = peekAvatarBodyShape(agentId)
  if (!local) {
    markAvatarBodyShapeMigrated(agentId)
    return false
  }
  const job = (async () => {
    await persist(local)
    markAvatarBodyShapeMigrated(agentId)
    return true
  })()
  migrating.set(agentId, job)
  try {
    return await job
  } finally {
    if (migrating.get(agentId) === job) migrating.delete(agentId)
  }
}

export function resetAvatarBodyLooks(): void {
  memory = {}
  migrating.clear()
  try {
    window.localStorage.removeItem(AVATAR_BODY_LOOK_STORAGE_KEY)
    window.localStorage.removeItem(AVATAR_BODY_SHAPE_MIGRATED_KEY)
  } catch {
    /* ignore */
  }
}

export function peekAvatarBodyShape(agentId: string): AvatarBodyShape | null {
  if (!agentId) return null
  hydrate()
  return memory[agentId] ?? null
}

export function saveAvatarBodyShape(agentId: string, shape: AvatarBodyShape | null): void {
  if (!agentId) return
  const next = mergeFromDisk()
  if (!shape) delete next[agentId]
  else next[agentId] = shape
  memory = next
  writeLocal(memory)
  emit(agentId)
}

export function resolveAgentBodyShape(agentId: string): AvatarBodyShape {
  const fromProfile = peekAgentProfile(agentId)?.avatar_body_shape
  if (isAvatarBodyShape(fromProfile)) return fromProfile
  return resolveBodyShape(agentId, peekAvatarBodyShape(agentId))
}

export function useAvatarBodyShape(agentId?: string | null): AvatarBodyShape {
  const id = agentId || ''
  const [shape, setShape] = useState<AvatarBodyShape>(() =>
    id ? resolveAgentBodyShape(id) : DEFAULT_AVATAR_BODY_SHAPE,
  )

  useEffect(() => {
    setShape(id ? resolveAgentBodyShape(id) : DEFAULT_AVATAR_BODY_SHAPE)
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ agentId?: string }>).detail
      if (!id || !detail?.agentId || detail.agentId === id) {
        setShape(id ? resolveAgentBodyShape(id) : DEFAULT_AVATAR_BODY_SHAPE)
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key && event.key !== AVATAR_BODY_LOOK_STORAGE_KEY) return
      memory = readLocal()
      setShape(id ? resolveAgentBodyShape(id) : DEFAULT_AVATAR_BODY_SHAPE)
    }
    window.addEventListener(AVATAR_BODY_LOOK_CHANGED_EVENT, onChange)
    window.addEventListener(AGENT_PROFILE_CHANGED_EVENT, onChange)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(AVATAR_BODY_LOOK_CHANGED_EVENT, onChange)
      window.removeEventListener(AGENT_PROFILE_CHANGED_EVENT, onChange)
      window.removeEventListener('storage', onStorage)
    }
  }, [id])

  return shape
}
