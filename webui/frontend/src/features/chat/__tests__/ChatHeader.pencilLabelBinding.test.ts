/**
 * The navbar pencil's accessible name is DERIVED, and this is where it is bound.
 *
 * The python twin of this claim, `tests/unit/test_req140_navbar_edit_hover.py`,
 * used to be three substring needles over a concatenated chat surface, one of them
 * `assert 'aria-label="Edit agent"' in tsx`. It went red on #1961 and was called
 * "pre-existing" for hours, because the needle could not follow the name when the
 * name moved out of the TSX: it became `aria-label={pillEdit.label}`, resolved by
 * `agentPillChrome`. The string survived; it moved to the module that owns it.
 *
 * So this file reads the TSX with the compiler rather than a regex, and asks two
 * questions that a substring cannot:
 *
 *   1. does the element that OWNS the pencil bind its aria-label to the chrome
 *      module's label? Located by the pencil's own test id, so a second control
 *      with the same name elsewhere cannot answer for it, and reported as a
 *      binding rather than a literal -- the name must have exactly one spelling.
 *   2. does the chrome module spell the agent seat's label "Edit agent"?
 *
 * The third question -- whether a screen reader actually hears "Edit agent", and
 * whether the dials open the same editor -- is behavioural and is asserted by
 * rendering in `ChatHeader.pillChrome.test.tsx` and
 * `ChatHeader.navbarDeclutter1942.test.tsx`. Nine render-level assertions across
 * the suite already pin the rendered name; this file adds the structural fact
 * underneath them, which is that there is only one spelling of it to be wrong.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { functionBody, jsxElements } from '../../../lib/__tests__/helpers/tsSource'

const FEATURES = join(__dirname, '..')
const CHAT_HEADER = join(FEATURES, 'ChatHeader.tsx')
const PILL_CHROME = join(FEATURES, 'agentPillChrome.ts')

const PENCIL_TESTID = 'os-agent-pill-edit'
const PENCIL_CLASS = 'os-navbar-edit-btn'
const LABEL_BINDING = '{pillEdit.label}'
const AGENT_LABEL = 'Edit agent'

describe('the navbar pencil takes its accessible name from the chrome module', () => {
  it('the pencil element binds aria-label to the resolved label, not a literal', () => {
    const elements = jsxElements(CHAT_HEADER)
    const pencils = elements.filter((element) => {
      const testid = element.attribute('data-testid')
      return testid?.literal === PENCIL_TESTID
    })
    // Exactly one: a duplicate test id would make "the pencil" ambiguous, and an
    // assertion that tolerates two answers is not asserting.
    expect(pencils.map((element) => element.tag)).toEqual(['button'])

    const pencil = pencils[0]
    // The reveal hook must be on the element that owns the test id, or the CSS
    // above is styling something other than the control under test.
    expect(pencil.classes).toContain(PENCIL_CLASS)

    const aria = pencil.attribute('aria-label')
    expect(aria, 'the pencil has no aria-label, so it has no accessible name').toBeDefined()
    // An expression is the expected shape. A hardcoded literal here would be the
    // second spelling this file exists to rule out.
    expect(aria?.source).toBe(LABEL_BINDING)
    expect(aria?.literal, 'the pencil must not restate the label as a literal').toBeUndefined()
  })

  it('the chrome module spells the agent seat label "Edit agent"', () => {
    const resolver = functionBody(PILL_CHROME, 'resolveAgentPillChrome')
    expect(resolver, 'resolveAgentPillChrome is not a function in agentPillChrome.ts').toBeDefined()
    expect(resolver).toContain(`label: '${AGENT_LABEL}'`)
  })

  it('the label is resolved once, so there is no second spelling to drift', () => {
    const source = readFileSync(CHAT_HEADER, 'utf8')
    // A literal "Edit agent" back in the header would reintroduce the exact
    // condition this replaced: two spellings, one of which is the one the
    // operator sees and the other of which is the one that goes stale.
    expect(source).not.toContain(`aria-label="${AGENT_LABEL}"`)
  })
})