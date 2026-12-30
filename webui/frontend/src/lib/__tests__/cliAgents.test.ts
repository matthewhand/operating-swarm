import { describe, expect, it } from 'vitest'
import {
  KNOWN_CLI_NAMES,
  cliSelectPlaceholder,
  compactCliRows,
  configuredCliNames,
  discoveredCliNames,
  focusedCliName,
  splitCliString,
  suggestedCliEntries,
} from '../cliAgents'

describe('cli agents catalog (REQ-157)', () => {
  it('documents the known host CLIs', () => {
    expect(KNOWN_CLI_NAMES).toEqual([
      'agy',
      'claude',
      'codex',
      'gemini',
      'grok',
      'opencode',
      'pi',
    ])
  })

  it('treats a fresh payload as empty configured with PATH suggestions', () => {
    const empty = {
      clis: [...KNOWN_CLI_NAMES],
      configured: [],
      discovered: ['grok', 'agy'],
      installed: ['grok', 'agy'],
      suggestions: {
        grok: { cmd: ['grok', '-p', '{prompt}'] },
        agy: { cmd: ['agy', '-p={prompt}'] },
      },
      native_consensus: {},
      catalog: {},
    }
    expect(configuredCliNames(empty)).toEqual([])
    expect(discoveredCliNames(empty)).toEqual(['grok', 'agy'])
    expect(suggestedCliEntries(empty).map((row) => row.name)).toEqual(['agy', 'grok'])
    expect(cliSelectPlaceholder(0, '')).toBe('No CLI agents')
  })

  it('drops a configured name from suggestions and keeps PATH discovery', () => {
    const listed = {
      clis: [...KNOWN_CLI_NAMES],
      configured: ['grok'],
      discovered: ['grok', 'claude'],
      suggestions: {
        claude: { cmd: ['claude', '-p', '{prompt}'] },
      },
      native_consensus: {},
      catalog: {},
    }
    expect(configuredCliNames(listed)).toEqual(['grok'])
    expect(suggestedCliEntries(listed).map((row) => row.name)).toEqual(['claude'])
    // #1093 (5): 'default' beats imperative 'Pick a …'.
    expect(cliSelectPlaceholder(1, '')).toBe('default')
  })

  it('builds a compact list and hides unavailable until asked', () => {
    const listed = {
      clis: [...KNOWN_CLI_NAMES],
      known: [...KNOWN_CLI_NAMES],
      configured: ['grok'],
      discovered: ['grok', 'claude'],
      suggestions: {
        claude: { cmd: ['claude', '-p', '{prompt}'] },
      },
      native_consensus: {},
      catalog: { grok: { cmd: ['grok'] } },
    }
    const compact = compactCliRows(listed, { grok: { cmd: ['grok', '-p', '{prompt}'] } })
    expect(compact.map((row) => [row.name, row.status])).toEqual([
      ['grok', 'configured'],
      ['claude', 'detected'],
    ])
    const withUnavailable = compactCliRows(listed, { grok: { cmd: ['grok'] } }, { showUnavailable: true })
    expect(withUnavailable.some((row) => row.name === 'pi' && row.status === 'not-detected')).toBe(true)
    expect(focusedCliName('cli:grok')).toBe('grok')
    expect(focusedCliName('llm:local')).toBeNull()
  })

  it('copies ACP probe status onto compact rows', () => {
    const listed = {
      clis: [...KNOWN_CLI_NAMES],
      configured: ['grok', 'pi'],
      discovered: ['grok', 'pi'],
      native_consensus: {},
      catalog: {},
      acp: {
        grok: { status: 'acp' as const },
        pi: { status: 'adapter_missing' as const, warning: 'pi needs pi-acp' },
      },
    }
    const rows = compactCliRows(listed, {
      grok: { cmd: ['grok'], acp_mode: 'auto' },
      pi: { cmd: ['pi'], acp_mode: 'raw' },
    })
    const grok = rows.find((row) => row.name === 'grok')
    const pi = rows.find((row) => row.name === 'pi')
    expect(grok?.acpStatus).toBe('acp')
    expect(grok?.acpMode).toBe('auto')
    expect(pi?.acpStatus).toBe('adapter_missing')
    expect(pi?.acpWarning).toMatch(/pi-acp/)
    expect(pi?.acpMode).toBe('raw')
  })

  it('tokenizes CLI wrapper strings with quote grouping (splitCliString)', () => {
    expect(splitCliString('claude -p="hello world" --output-format json')).toEqual([
      'claude',
      '-p=hello world',
      '--output-format',
      'json',
    ])
    expect(splitCliString('ag "claude code" --test')).toEqual(['ag', 'claude code', '--test'])
    expect(splitCliString('')).toEqual([])
  })
})

