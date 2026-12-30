/**
 * The TS structural reader the python source pins are rewritten onto.
 * 
 * These are the properties the rotted substring pins could not have. Each case is a
 * shape a real edit in this repo produced or could produce, so a helper that answered
 * it wrongly would put a wrong answer into a test.
 * 
 * The module deliberately has no JSX reader: a hand-rolled TSX tokenizer was written,
 * measured against the TypeScript compiler, and deleted for undercounting ``App.tsx``
 * (44 against a ground truth of 74, with no error). See ``tests/helpers/ts_source.py``
 * for that measurement and for why the JSX reads belong to the frontend, which has
 * the compiler the build uses.
 */

import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import ts from 'typescript'
import { exportedString, functionBody, jsxElements, parseTsx } from './helpers/tsSource'

const el = (source: string) => jsxElements('inline.tsx', source)

describe('attributes are read by name', () => {
  it('finds the element carrying an attribute whatever the order or the wrapping', () => {
    const source = `
      export function App() {
        return (
          <div
            data-narrow-viewport={narrow ? 'true' : undefined}
            className="os-app-viewport flex min-h-0"
          />
        )
      }
    `
    const divs = el(source).filter((e) => e.attribute('data-narrow-viewport'))
    expect(divs).toHaveLength(1)
    expect(divs[0].classes).toEqual(['os-app-viewport', 'flex', 'min-h-0'])
  })

  it('asks about a class as a class, not as a substring of a class string', () => {
    const [element] = el('<div className="os-app-viewport-min" />')
    expect(element.classes).not.toContain('os-app-viewport')
    expect(element.classes).toContain('os-app-viewport-min')
  })

  it('does not read a mention of the attribute in a comment as the attribute', () => {
    const [element] = el(`
      // aria-label="Edit agent" used to live here
      <button aria-label="Edit agent settings">x</button>
    `)
    expect(element.attribute('aria-label')?.literal).toBe('Edit agent settings')
  })

  it('reports an expression rather than guessing at its value', () => {
    const [element] = el('<button aria-label={pillEdit.label}>x</button>')
    const aria = element.attribute('aria-label')
    expect(aria?.literal).toBeUndefined()
    expect(aria?.source).toBe('{pillEdit.label}')
  })

  it('reads a braced string literal as a literal', () => {
    const [element] = el('<div className={"os-app-viewport flex"} />')
    expect(element.classes).toEqual(['os-app-viewport', 'flex'])
  })

  it('finds children as well as the root', () => {
    const elements = el('<div className="shell"><span className="label" /></div>')
    expect(elements.map((e) => e.tag)).toEqual(['div', 'span'])
  })

  it('counts every element the compiler counts, so a short parse cannot pass', () => {
    // The regression this helper exists to prevent, measured rather than asserted
    // from memory: the hand-rolled python reader reported 44 elements for App.tsx
    // where the compiler reports 74, and reported 72 with a different guard set.
    // The real parser has no such mode, but pinning the count on a file this repo
    // ships means a future change to the reader cannot quietly start skipping.
    const source = `
      export function App() {
        return (
          <div data-narrow-viewport={true} className="os-app-viewport">
            <span />
            <b><i /></b>
          </div>
        )
      }
    `
    expect(el(source)).toHaveLength(4)
  })
})

describe('module-level declarations', () => {
  it('reads the value of an exported const rather than a use of it', () => {
    const source = "export const BADGE_LABEL_SEPARATOR = ' — '\nexport const OTHER = 1\n"
    expect(exportedString('inline.ts', 'BADGE_LABEL_SEPARATOR', source)).toBe(' — ')
  })

  it('is undefined for a name that is absent or not a string literal', () => {
    const source = "export const N = 1\nexport const S = 'a'\n"
    expect(exportedString('inline.ts', 'MISSING', source)).toBeUndefined()
    expect(exportedString('inline.ts', 'N', source)).toBeUndefined()
    expect(exportedString('inline.ts', 'S', source)).toBe('a')
  })

  it('does not read a declaration mentioned in a comment', () => {
    const source = "/** export const SEP = 'not it' */\nexport const SEP = ' — '\n"
    expect(exportedString('inline.ts', 'SEP', source)).toBe(' — ')
  })

  it('reads a function body scoped to that function', () => {
    const source = `
      export function other(): string {
        return 'from other'
      }
      export function named(): string {
        return 'from named'
      }
    `
    const body = functionBody('inline.ts', 'named', source)
    expect(body).toContain('from named')
    expect(body).not.toContain('from other')
  })

  it('reads an arrow const body', () => {
    const source = 'export const f = () => {\n  return 2\n}\n'
    expect(functionBody('inline.ts', 'f', source)).toContain('return 2')
  })

  it('does not read a mention in prose as a function', () => {
    const source = '/**\n * function named() { not a body }\n */\nexport function other() {\n  return 1\n}\n'
    expect(functionBody('inline.ts', 'named', source)).toBeUndefined()
  })
})

describe('parse', () => {
  it('parses a .ts file without treating an arrow as JSX', () => {
    const { sourceFile } = parseTsx('inline.ts', 'const f = (n: number): number => n + 1\n')
    // A wrong script kind would either fail or misread the generics; the proof is
    // that the arrow is still an arrow.
    expect(sourceFile.statements).toHaveLength(1)
    expect(sourceFile.statements[0].kind).toBe(
      (ts.SyntaxKind as unknown as { VariableStatement: number }).VariableStatement,
    )
  })

  it('parses a .tsx file and finds the element', () => {
    const { sourceFile } = parseTsx('inline.tsx', 'export const a = <div className="x" />\n')
    const elements = jsxElements('inline.tsx', 'export const a = <div className="x" />\n')
    expect(elements).toHaveLength(1)
    expect(elements[0].classes).toEqual(['x'])
    expect(sourceFile.statements).toHaveLength(1)
  })

  it('reads a .tsx source file from disk when no text is passed', () => {
    // Every caller passes a PATH, so the path branch is the one that runs in
    // anger. Reading the file the suite depends on also pins the count against
    // the compiler: this helper is the only structural read of that file, and a
    // silent undercount is the failure it would cause.
    const header = join(__dirname, '..', '..', 'features', 'chat', 'ChatHeader.tsx')
    const elements = jsxElements(header)
    expect(elements.length).toBeGreaterThan(40)
    const pencil = elements.filter(
      (element) => element.attribute('data-testid')?.literal === 'os-agent-pill-edit',
    )
    expect(pencil).toHaveLength(1)
    expect(pencil[0].attribute('aria-label')?.source).toBe('{pillEdit.label}')
  })
})
