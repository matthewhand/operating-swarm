import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// #1824 finding 4. The dialog used to re-declare the six ROUTINE_TRIGGER_*
// constants locally, duplicating lib/routines.ts:5-10 verbatim while importing
// only the *types* from it. A divergent copy of a rule is a defect in its own
// right, and #1824 says so: "independent of the product decision -- do it
// regardless of what is decided below".
//
// The duplication has since been removed from the dialog, so this file pins the
// invariant rather than reporting a fix: nothing else asserts it, and a
// one-line re-add would otherwise pass every suite in the repository.
//
// Source-level rather than behavioural on purpose. The failure this guards
// against is a *second copy* of a constant, which no runtime assertion can see --
// a duplicated literal is indistinguishable from a correct one until the two
// drift apart, and the drift is what this catches.

const HERE = dirname(fileURLToPath(import.meta.url))
const COMPONENTS = join(HERE, '..', '..', 'components')
const DIALOG = join(COMPONENTS, 'RoutineEditorDialog.tsx')
const CANONICAL = join(COMPONENTS, '..', 'lib', 'routines.ts')

// Every file under components/ that may reference the trigger vocabulary.
function componentSources(): { file: string; text: string }[] {
  // Deliberately explicit: a directory walk would make this test's coverage
  // depend on the filesystem, and the point is to name the owners.
  return [
    'RoutineEditorDialog.tsx',
    'ComputerRoutinesPane.tsx',
    'GithubTriggerComposer.tsx',
  ]
    .map((name) => {
      const file = join(COMPONENTS, name)
      return { file, text: readFileSync(file, 'utf8') }
    })
    .filter((entry) => entry.text.length > 0)
}

describe('#1824 the routine trigger registry has exactly one owner', () => {
  it('lib/routines.ts declares every ROUTINE_TRIGGER_* constant', () => {
    const canonical = readFileSync(CANONICAL, 'utf8')
    // Only string-valued trigger ids belong in this list. ROUTINE_TRIGGER_DELIVERY
    // shares the prefix but is a Record<kind, string> delivery map, not a
    // trigger -- the first version of this assertion listed six names and went
    // red on the seventh, which is the failure mode this file is meant to catch.
    const declared = [
      ...canonical.matchAll(/^export const (ROUTINE_TRIGGER_[A-Z_]+) = '([^']+)'/gm),
    ].map((m) => m[1])
    // Six triggers, as lib/routines.ts:5-10 lists them. If a trigger is added
    // this fails, which is the intent: a new trigger must be declared here and
    // consumed elsewhere, never re-invented at a call site.
    expect(declared.sort()).toEqual([
      'ROUTINE_TRIGGER_CRON',
      'ROUTINE_TRIGGER_GITHUB_EVENT',
      'ROUTINE_TRIGGER_GITHUB_PR_MERGED',
      'ROUTINE_TRIGGER_INTERVAL',
      'ROUTINE_TRIGGER_MAILBOX_MESSAGE',
      'ROUTINE_TRIGGER_ONE_SHOT',
    ])
  })

  it('no component re-declares a ROUTINE_TRIGGER_* constant locally', () => {
    const offenders: string[] = []
    for (const { file, text } of componentSources()) {
      // Matches a local `const ROUTINE_TRIGGER_X = ...` but not the canonical
      // `export const ...` in lib/routines.ts, which is not read here at all.
      if (/^\s*const ROUTINE_TRIGGER_[A-Z_]+\s*=/m.test(text)) {
        offenders.push(`${file} re-declares a ROUTINE_TRIGGER_* constant`)
      }
      if (/^\s*const ROUTINE_EVENT_MERGED\s*=/m.test(text)) {
        offenders.push(`${file} re-declares ROUTINE_EVENT_MERGED`)
      }
      if (/^\s*const ROUTINE_ACTOR_ANYONE\s*=/m.test(text)) {
        offenders.push(`${file} re-declares ROUTINE_ACTOR_ANYONE`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('RoutineEditorDialog consumes the constants from lib/routines, not from a local copy', () => {
    const dialog = readFileSync(DIALOG, 'utf8')
    // It imports from the canonical module ...
    expect(dialog).toMatch(/from '\.\.\/lib\/routines'/)
    // ... and it actually uses at least one constant through that import. A
    // module that imports the types but not the constants was the original bug,
    // so importing alone is not sufficient evidence.
    const usesAConstant = /ROUTINE_TRIGGER_[A-Z_]+/.test(
      dialog.replace(/^\s*import[\s\S]*?from '\.\.\/lib\/routines'\n/m, ''),
    )
    expect(usesAConstant).toBe(true)
  })

  it('the constants the dialog uses all exist in the canonical module', () => {
    const canonical = readFileSync(CANONICAL, 'utf8')
    const declared = new Set(
      [...canonical.matchAll(/^export const ([A-Z][A-Z0-9_]+)/gm)].map((m) => m[1]),
    )
    const dialog = readFileSync(DIALOG, 'utf8')
    // Only names that arrive via the import count; strip the import block first.
    const body = dialog.replace(/^\s*import[\s\S]*?from '\.\.\/lib\/routines'\n/m, '')
    const referenced = new Set([...body.matchAll(/\b(ROUTINE_[A-Z0-9_]+)\b/g)].map((m) => m[1]))
    const missing = [...referenced].filter((name) => !declared.has(name))
    expect(missing).toEqual([])
  })
})
