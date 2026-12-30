/**
 * Tool-call status abstraction.
 *
 * Provides an extensible registry mapping tool names or family designations
 * (e.g. 'memory', 'search', 'shell') to custom status labels, icons, and styling:
 *   - Memory tools (exact name, prefix, or designation 'memory') map to
 *     "Jotting it down" with a purple pen icon and chromatic styling.
 *   - Other tools keep standard fallback ("Running · <tool>" or "Running")
 *     until registered.
 *   - One registration path covers many tools.
 */

export type ToolStatusIcon = 'pen' | 'search' | 'terminal' | 'file' | 'spinner'

export interface ToolStatusDescriptor {
  /** Family / designation identifier (e.g. 'memory', 'generic') */
  family: string
  /** Human-readable status copy while in-flight (e.g. 'Jotting it down') */
  label: string
  /** Optional icon identifier */
  icon?: ToolStatusIcon
  /** CSS class applied to the badge pill or container */
  badgeClass?: string
  /** Spinner variant */
  spinnerVariant?: 'spinner' | 'dots'
  /** Whether this tool has a registered custom status rather than generic fallback */
  hasCustomStatus: boolean
}

export type ToolStatusConfig = Omit<ToolStatusDescriptor, 'hasCustomStatus'>

export type ToolStatusMatcher =
  | string // exact tool name or designation
  | RegExp // regular expression
  | ((toolName: string, designation?: string | null) => boolean)

export interface RegisteredToolStatus {
  matcher: ToolStatusMatcher
  config: ToolStatusConfig
}

/** Built-in memory tool names */
export const DEFAULT_MEMORY_TOOL_NAMES = new Set([
  'memory',
  'save_memory',
  'store_memory',
  'recall_memory',
  'update_memory',
  'search_memory',
  'delete_memory',
  'read_memory',
  'write_memory',
  'core_memory_append',
  'core_memory_replace',
])

/** Built-in default memory status configuration */
export const MEMORY_TOOL_STATUS: ToolStatusConfig = {
  family: 'memory',
  label: 'Jotting it down',
  icon: 'pen',
  badgeClass: 'badge-secondary os-tool-status--memory',
  spinnerVariant: 'spinner',
}

/** Built-in search tool names */
export const DEFAULT_SEARCH_TOOL_NAMES = new Set([
  'web_search',
  'search',
  'google_search',
  'brave_search',
  'duckduckgo_search',
  'fetch_web_page',
  'browse_web',
  'search_web',
])

/** Built-in default search status configuration */
export const SEARCH_TOOL_STATUS: ToolStatusConfig = {
  family: 'search',
  label: 'Searching the web',
  icon: 'search',
  badgeClass: 'badge-info os-tool-status--search',
  spinnerVariant: 'spinner',
}

/** Built-in shell tool names */
export const DEFAULT_SHELL_TOOL_NAMES = new Set([
  'run_command',
  'terminal_exec',
  'terminal',
])

/** Built-in default shell status configuration */
export const SHELL_TOOL_STATUS: ToolStatusConfig = {
  family: 'shell',
  label: 'Running command',
  icon: 'terminal',
  badgeClass: 'badge-warning os-tool-status--terminal',
  spinnerVariant: 'spinner',
}

/** Built-in file tool names */
export const DEFAULT_FILE_TOOL_NAMES = new Set([
  'fs_browse',
  'file_manager',
])

/** Built-in default file status configuration */
export const FILE_TOOL_STATUS: ToolStatusConfig = {
  family: 'file',
  label: 'Accessing files',
  icon: 'file',
  badgeClass: 'badge-accent os-tool-status--file',
  spinnerVariant: 'spinner',
}

/** Check if a tool matches the memory family */
export function isMemoryTool(toolName?: string | null, designation?: string | null): boolean {
  if (designation === 'memory') return true
  if (!toolName) return false
  const lower = toolName.toLowerCase().trim()
  if (DEFAULT_MEMORY_TOOL_NAMES.has(lower)) return true
  if (lower.startsWith('memory_') || lower.startsWith('memory.')) return true
  if (lower.endsWith('_memory')) return true
  return false
}

/** Check if a tool matches the search family */
export function isSearchTool(toolName?: string | null, designation?: string | null): boolean {
  if (designation === 'search') return true
  if (!toolName) return false
  const lower = toolName.toLowerCase().trim()
  if (DEFAULT_SEARCH_TOOL_NAMES.has(lower)) return true
  if (lower.startsWith('search_') || lower.startsWith('web_search')) return true
  return false
}

/** Check if a tool matches the shell family */
export function isShellTool(toolName?: string | null, designation?: string | null): boolean {
  if (designation === 'shell' || designation === 'terminal') return true
  if (!toolName) return false
  const lower = toolName.toLowerCase().trim()
  if (DEFAULT_SHELL_TOOL_NAMES.has(lower)) return true
  if (lower.startsWith('terminal_')) return true
  return false
}

/** Check if a tool matches the file family */
export function isFileTool(toolName?: string | null, designation?: string | null): boolean {
  if (designation === 'file') return true
  if (!toolName) return false
  const lower = toolName.toLowerCase().trim()
  if (DEFAULT_FILE_TOOL_NAMES.has(lower)) return true
  if (lower.startsWith('fs_')) return true
  return false
}

// Global registry of custom tool statuses
const dynamicRegistrations: RegisteredToolStatus[] = []

/**
 * Register a custom tool status configuration.
 * Returns an unregister function.
 */
export function registerToolStatus(
  matcher: ToolStatusMatcher,
  config: ToolStatusConfig,
): () => void {
  const reg: RegisteredToolStatus = { matcher, config }
  dynamicRegistrations.push(reg)
  return () => {
    const idx = dynamicRegistrations.indexOf(reg)
    if (idx !== -1) {
      dynamicRegistrations.splice(idx, 1)
    }
  }
}

/**
 * Clear all dynamic registrations (useful for test resets).
 */
export function resetToolStatusRegistry(): void {
  dynamicRegistrations.length = 0
}

/**
 * Returns current custom registrations for inspection/inventory.
 */
export function getRegisteredToolStatuses(): readonly RegisteredToolStatus[] {
  return [...dynamicRegistrations]
}

/**
 * Resolves the ToolStatusDescriptor for a given tool name and optional designation.
 */
export function resolveToolStatus(
  toolName?: string | null,
  designation?: string | null,
): ToolStatusDescriptor {
  const normalizedName = (toolName || '').trim()
  const normalizedDesignation = (designation || '').trim()

  // 1. Check dynamic registrations in reverse order (most recently registered wins)
  for (let i = dynamicRegistrations.length - 1; i >= 0; i--) {
    const { matcher, config } = dynamicRegistrations[i]!
    let matched = false

    if (typeof matcher === 'function') {
      matched = matcher(normalizedName, normalizedDesignation)
    } else if (matcher instanceof RegExp) {
      matched = matcher.test(normalizedName)
    } else if (typeof matcher === 'string') {
      matched =
        matcher.toLowerCase() === normalizedName.toLowerCase() ||
        matcher.toLowerCase() === normalizedDesignation.toLowerCase()
    }

    if (matched) {
      return {
        ...config,
        hasCustomStatus: true,
      }
    }
  }

  // 2. Check built-in tool families
  if (isMemoryTool(normalizedName, normalizedDesignation)) {
    return {
      ...MEMORY_TOOL_STATUS,
      hasCustomStatus: true,
    }
  }

  if (isSearchTool(normalizedName, normalizedDesignation)) {
    return {
      ...SEARCH_TOOL_STATUS,
      hasCustomStatus: true,
    }
  }

  if (isShellTool(normalizedName, normalizedDesignation)) {
    return {
      ...SHELL_TOOL_STATUS,
      hasCustomStatus: true,
    }
  }

  if (isFileTool(normalizedName, normalizedDesignation)) {
    return {
      ...FILE_TOOL_STATUS,
      hasCustomStatus: true,
    }
  }

  // 3. Fallback: generic running status
  const fallbackLabel = normalizedName ? `Running · ${normalizedName}` : 'Running'
  return {
    family: 'generic',
    label: fallbackLabel,
    icon: 'spinner',
    badgeClass: 'badge-info',
    spinnerVariant: 'spinner',
    hasCustomStatus: false,
  }
}
