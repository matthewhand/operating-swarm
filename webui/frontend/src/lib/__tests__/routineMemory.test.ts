/**
 * The Memories document's pure helpers.
 *
 * The filename rule is the load-bearing part: a blank or traversing name is the
 * common typo, and coercing it silently would make the run read a different
 * file than the editor showed.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_FILENAME,
  attachmentForSave,
  emptyMemoryAttachment,
  hasMemoriesTool,
  memoryFromRoutine,
  memorySummary,
  normalizeMemoryFilename,
  toggleMemoriesTool,
} from '../routineMemory'
import { TOOL_MEMORIES } from '../routines'

describe('hasMemoriesTool', () => {
  it('is true only when the tool is attached', () => {
    expect(hasMemoriesTool([TOOL_MEMORIES])).toBe(true)
    expect(hasMemoriesTool(['open_pull_request'])).toBe(false)
    expect(hasMemoriesTool([])).toBe(false)
    expect(hasMemoriesTool(undefined)).toBe(false)
    expect(hasMemoriesTool(null)).toBe(false)
  })
})

describe('toggleMemoriesTool', () => {
  it('adds the tool without disturbing the others', () => {
    expect(toggleMemoriesTool(['open_pull_request'], true)).toEqual([
      'open_pull_request',
      TOOL_MEMORIES,
    ])
  })

  it('removes the tool and leaves the rest alone', () => {
    expect(toggleMemoriesTool(['open_pull_request', TOOL_MEMORIES], false)).toEqual([
      'open_pull_request',
    ])
  })

  it('is idempotent when added twice', () => {
    const once = toggleMemoriesTool([], true)
    expect(toggleMemoriesTool(once, true)).toEqual(once)
  })
})

describe('memoryFromRoutine', () => {
  it('reads the stored attachment', () => {
    const read = memoryFromRoutine({
      memories: { filename: 'REVIEW.md', content: 'body' },
    })
    expect(read.filename).toBe('REVIEW.md')
    expect(read.content).toBe('body')
  })

  it('falls back to an empty editor state when nothing is stored', () => {
    expect(memoryFromRoutine({ memories: null })).toEqual(emptyMemoryAttachment())
    expect(memoryFromRoutine({})).toEqual(emptyMemoryAttachment())
    expect(memoryFromRoutine(null)).toEqual(emptyMemoryAttachment())
  })

  it('supplies a filename when the server sent content but no name', () => {
    const read = memoryFromRoutine({ memories: { filename: '', content: 'body' } })
    expect(read.filename).toBe(DEFAULT_MEMORY_FILENAME)
    expect(read.content).toBe('body')
  })

  it('treats an empty stored document as an empty editor state', () => {
    const read = memoryFromRoutine({ memories: { filename: '', content: '' } })
    expect(read.filename).toBe(DEFAULT_MEMORY_FILENAME)
  })
})

describe('normalizeMemoryFilename', () => {
  it('accepts a simple name', () => {
    expect(normalizeMemoryFilename('MEMORIES.md')).toBe('MEMORIES.md')
    expect(normalizeMemoryFilename('  notes-2_v1.md  ')).toBe('notes-2_v1.md')
  })

  it('defaults a blank name rather than refusing it', () => {
    expect(normalizeMemoryFilename('')).toBe(DEFAULT_MEMORY_FILENAME)
    expect(normalizeMemoryFilename('   ')).toBe(DEFAULT_MEMORY_FILENAME)
  })

  it.each([
    ['a parent path', '../secrets.md'],
    ['a nested path', 'notes/today.md'],
    ['a windows path', 'notes\\today.md'],
    ['an absolute path', '/etc/passwd'],
    ['a home path', '~/.ssh/id_rsa'],
    ['a leading dot', '.env'],
    ['a name with a space', 'my notes.md'],
    ['an empty-ish dot', '.'],
  ])('refuses %s', (_label, value) => {
    expect(() => normalizeMemoryFilename(value)).toThrow(/simple name/i)
  })

  it('refuses a name past the length ceiling', () => {
    expect(() => normalizeMemoryFilename(`${'a'.repeat(200)}.md`)).toThrow(/simple name/i)
  })
})

describe('attachmentForSave', () => {
  it('returns exactly the two fields the PATCH carries', () => {
    expect(attachmentForSave('MEMORIES.md', 'body')).toEqual({
      filename: 'MEMORIES.md',
      content: 'body',
    })
  })

  it('refuses rather than sending a bad filename', () => {
    expect(() => attachmentForSave('../x.md', 'body')).toThrow(/simple name/i)
  })
})

describe('memorySummary', () => {
  it('names the file and counts the content', () => {
    expect(memorySummary({ filename: 'MEMORIES.md', content: 'abcde' })).toBe(
      'MEMORIES.md — 5 characters.',
    )
  })

  it('uses the singular for one character', () => {
    expect(memorySummary({ filename: 'M.md', content: 'x' })).toBe('M.md — 1 character.')
  })

  it('says so when the document is empty', () => {
    expect(memorySummary({ filename: 'M.md', content: '   ' })).toBe('M.md is empty.')
  })

  it('says so when there is no document', () => {
    expect(memorySummary(null)).toBe('No document yet.')
  })
})
