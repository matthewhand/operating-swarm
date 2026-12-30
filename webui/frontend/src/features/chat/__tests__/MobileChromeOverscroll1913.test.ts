/**
 * The transcript must not hand its overscroll to the document.
 *
 * WHAT THE PLATFORM ACTUALLY DOES, because this is the half a scroll handler
 * cannot reach. Chrome's URL bar is a scroll-linked affordance of the DOCUMENT:
 * it reveals when the document scrolls up and collapses when the document
 * scrolls down. Our shell is exactly the visual viewport (`--os-viewport-h`,
 * #1957), so the document does not scroll and the bar has nothing to track —
 * EXCEPT when a gesture that starts inside the transcript runs off its end.
 * That is scroll CHAINING, and the default `overscroll-behavior: auto` permits
 * it: pull the transcript to its top and keep pulling, the overscroll goes to
 * the document, the document scrolls, and Chrome re-expands its own chrome over
 * the top of the thread. The app cannot suppress that from JavaScript, and it
 * cannot from the app root either — the chain is a property of the scroller that
 * is actually at its edge, which is the transcript.
 *
 * `overscroll-behavior: contain` on the transcript is therefore the ONE
 * declaration that stops the platform reveal the app is not asking for, and it
 * is also why the reveal is worth gating by position at all: the more the
 * transcript keeps the gesture, the more of the reveal decision belongs to the
 * band rather than to the browser.
 *
 * READ OFF THE PARSED STYLESHEET, not off a substring. `index.css` is ~8,300
 * lines and `overscroll-behavior` was already declared four times in it before
 * this one, so a needle could be satisfied by `.os-add-bot-menu__scroll`, by
 * `.os-capped-list`, or by the toast region's — none of which is the transcript.
 * `declarationIn` also
 * answers the question the substring cannot: it is not enough for the rule to
 * exist, it has to exist on THIS selector, and the per-axis question matters
 * because `contain` on the block axis is the chain that reaches the document.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declaration,
  declarationIn,
  declarations,
  readCssSource,
  ruleBodies,
} from '../../../lib/__tests__/helpers/cssRules'

const css = readCssSource()

describe('the transcript keeps its own overscroll', () => {
  it('contains overscroll on the transcript itself, not on a rule that merely mentions it', () => {
    const value = declaration(css, '.os-chat-transcript', 'overscroll-behavior')
    expect(
      value,
      '.os-chat-transcript carries no overscroll-behavior, so an overscroll past its top chains to the document and Chrome re-expands its own chrome over the thread',
    ).toBe('contain')
  })

  it('pins the block axis, which is the axis that reaches the document', () => {
    // The shorthand above is the shipped declaration; this is the property that
    // decides the chain. Both are asserted because a future edit may replace the
    // shorthand with the longhands, and a test that only knew the shorthand
    // would then read `undefined` and pass vacuously.
    const y = declaration(css, '.os-chat-transcript', 'overscroll-behavior-y')
    const declaredY = y ?? declaration(css, '.os-chat-transcript', 'overscroll-behavior')
    expect(
      declaredY,
      'the block axis is the one that chains to the document; it must be contained',
    ).toContain('contain')
  })

  it('is not satisfied by a nested or media-scoped copy of the selector', () => {
    // `declaration` reads the FIRST body for the selector. A media-scoped
    // override that re-opened the chain (for a pull-to-refresh affordance, say)
    // would be a later rule and would silently beat this one, so the sheet-wide
    // sweep below is what actually closes the door.
    const everyTranscriptRule = ruleBodies(css, '.os-chat-transcript')
    expect(everyTranscriptRule.length).toBeGreaterThan(0)
    const reopened = everyTranscriptRule
      .map((body) => declarations(body)['overscroll-behavior'])
      .filter((value): value is string => value !== undefined)
      .filter((value) => !value.includes('contain'))
    expect(reopened, `a .os-chat-transcript rule re-opens overscroll chaining: ${reopened.join(' | ')}`).toEqual([])
  })

  it('keeps the transcript rule free of the viewport-height regression', () => {
    // The chain fix must not become a way to reintroduce `100vh` on the pane:
    // the shell is sized against the visible viewport, and a `vh` here would put
    // the transcript's own bottom under Chrome's chrome again, which is the
    // #1957 defect one layer down.
    for (const body of ruleBodies(css, '.os-chat-transcript')) {
      for (const [prop, value] of Object.entries(declarations(body))) {
        if (prop !== 'height' && prop !== 'min-height' && prop !== 'max-height') continue
        expect(
          value,
          `.os-chat-transcript declares ${prop}: ${value} — the pane is sized by its flex parent, not against a viewport unit`,
        ).not.toMatch(/(^|\s)\d*\.?\d+(vh|dvh|svh|lvh)\b/)
      }
    }
  })

  it('declares no `scroll-behavior: smooth` on the transcript, which would fight the band', () => {
    // A smooth scroll on the pane makes every reveal a race between the
    // animation and the band test: intermediate scroll positions fire scroll
    // events, and a position gate evaluated mid-animation flickers. The band
    // logic assumes the position it is handed is the resting one.
    const smooth = declaration(css, '.os-chat-transcript', 'scroll-behavior')
    expect(smooth === undefined || smooth !== 'smooth').toBe(true)
  })

  it('leaves no mobile-scoped copy of the selector free to re-open the chain', () => {
    // Belt on the sweep above, and the half that matters most for THIS issue: a
    // `max-width` block that re-opened overscroll on the transcript would leave
    // the band working on desktop and silently not working on the phone the
    // operator reported it on. So the sweep is over MEDIA BLOCKS, not over the
    // selector text: the source of every `.os-chat-transcript` rule is located
    // by its offset, and each is attributed to the at-rule that encloses it.
    // `indexOf('@media (max-width: 639px)')`-then-slice, the locator this
    // replaces, silently resolves to a NEIGHBOURING band when a band is
    // re-tuned — which is the failure `atRuleBlocks` exists for.
    const blocks = atRuleBlocks(css, '@media')
    const mobileBands = blocks.filter((block) => /max-width\s*:\s*(639px|39\.99rem|48rem)/.test(block.prelude))
    for (const band of mobileBands) {
      const scoped = declarationIn(css, '.os-chat-transcript', 'overscroll-behavior', band.prelude)
      if (scoped === undefined) continue
      expect(
        scoped,
        `a mobile-scoped .os-chat-transcript rule re-opens overscroll chaining exactly where the issue is about (${band.prelude})`,
      ).toContain('contain')
    }
  })
})