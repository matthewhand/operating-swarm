import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_TOOL_NAMES,
  isMemoryTool,
  registerToolStatus,
  resetToolStatusRegistry,
  resolveToolStatus,
} from '../toolCallStatus'

describe('toolCallStatus abstraction', () => {
  beforeEach(() => {
    resetToolStatusRegistry()
  })

  afterEach(() => {
    resetToolStatusRegistry()
  })

  it('identifies default memory tools and prefixes', () => {
    for (const name of DEFAULT_MEMORY_TOOL_NAMES) {
      expect(isMemoryTool(name)).toBe(true)
    }
    expect(isMemoryTool('memory_custom')).toBe(true)
    expect(isMemoryTool('my_agent_memory')).toBe(true)
    expect(isMemoryTool('arbitrary_tool', 'memory')).toBe(true)

    expect(isMemoryTool('read_file')).toBe(false)
    expect(isMemoryTool('bash')).toBe(false)
    expect(isMemoryTool('')).toBe(false)
    expect(isMemoryTool(null)).toBe(false)
  })

  it('resolves memory tools to "Jotting it down" with purple pen icon and custom status', () => {
    const res1 = resolveToolStatus('memory')
    expect(res1.hasCustomStatus).toBe(true)
    expect(res1.label).toBe('Jotting it down')
    expect(res1.icon).toBe('pen')
    expect(res1.family).toBe('memory')
    expect(res1.badgeClass).toContain('os-tool-status--memory')

    const res2 = resolveToolStatus('save_memory')
    expect(res2.hasCustomStatus).toBe(true)
    expect(res2.label).toBe('Jotting it down')

    const res3 = resolveToolStatus('core_memory_append')
    expect(res3.hasCustomStatus).toBe(true)
    expect(res3.label).toBe('Jotting it down')

    const res4 = resolveToolStatus('custom_action', 'memory')
    expect(res4.hasCustomStatus).toBe(true)
    expect(res4.label).toBe('Jotting it down')
  })

  it('resolves search, shell, and file tools to custom family status', () => {
    const searchRes = resolveToolStatus('web_search')
    expect(searchRes.hasCustomStatus).toBe(true)
    expect(searchRes.family).toBe('search')
    expect(searchRes.label).toBe('Searching the web')
    expect(searchRes.icon).toBe('search')

    const shellRes = resolveToolStatus('run_command')
    expect(shellRes.hasCustomStatus).toBe(true)
    expect(shellRes.family).toBe('shell')
    expect(shellRes.label).toBe('Running command')
    expect(shellRes.icon).toBe('terminal')

    const fileRes = resolveToolStatus('fs_browse')
    expect(fileRes.hasCustomStatus).toBe(true)
    expect(fileRes.family).toBe('file')
    expect(fileRes.label).toBe('Accessing files')
    expect(fileRes.icon).toBe('file')

    // Tag / designation tests
    expect(resolveToolStatus('custom_lookup', 'search').label).toBe('Searching the web')
    expect(resolveToolStatus('custom_proc', 'shell').label).toBe('Running command')
    expect(resolveToolStatus('custom_io', 'file').label).toBe('Accessing files')
  })

  it('falls back safely to generic "Running · <tool>" for unregistered tools', () => {
    const res = resolveToolStatus('custom_calculation_op')
    expect(res.hasCustomStatus).toBe(false)
    expect(res.label).toBe('Running · custom_calculation_op')
    expect(res.family).toBe('generic')
    expect(res.badgeClass).toBe('badge-info')

    const res2 = resolveToolStatus('random_rpc')
    expect(res2.hasCustomStatus).toBe(false)
    expect(res2.label).toBe('Running · random_rpc')

    const resEmpty = resolveToolStatus(null)
    expect(resEmpty.hasCustomStatus).toBe(false)
    expect(resEmpty.label).toBe('Running')
  })

  it('allows registering custom tool status mappings and unregistering cleanly', () => {
    const unregister = registerToolStatus('custom_crawler', {
      family: 'crawler',
      label: 'Browsing the web',
      icon: 'search',
      badgeClass: 'badge-accent os-tool-status--search',
      spinnerVariant: 'spinner',
    })

    const res = resolveToolStatus('custom_crawler')
    expect(res.hasCustomStatus).toBe(true)
    expect(res.label).toBe('Browsing the web')
    expect(res.icon).toBe('search')
    expect(res.family).toBe('crawler')

    // Unregister and ensure it falls back to generic
    unregister()
    const resAfter = resolveToolStatus('custom_crawler')
    expect(resAfter.hasCustomStatus).toBe(false)
    expect(resAfter.label).toBe('Running · custom_crawler')
  })

  it('supports regex and predicate matchers in the registry', () => {
    registerToolStatus(/^browser_/, {
      family: 'browser',
      label: 'Navigating page',
      icon: 'search',
    })

    registerToolStatus((name) => name.endsWith('_query'), {
      family: 'db',
      label: 'Querying records',
      icon: 'terminal',
    })

    expect(resolveToolStatus('browser_click').label).toBe('Navigating page')
    expect(resolveToolStatus('sql_query').label).toBe('Querying records')
  })
})
