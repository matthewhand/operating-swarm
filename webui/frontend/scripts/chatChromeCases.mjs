/**
 * The surfaces `measure-chat-chrome.mjs` measures, as data.
 *
 * Why this is a module and not a literal inside the harness
 * --------------------------------------------------------
 * `CASES` is the entire coverage claim of a measured-layout gate: which element,
 * at which widths, in which colour schemes, in which states. Inside the harness
 * it was unimportable — `measure-chat-chrome.mjs` runs its whole Chromium pass at
 * import time, so anything that reached for its constants would measure real
 * layout as a side effect of collecting assertions. That is the same wall
 * `chatChromeIconBox.mjs` documents, and the same fix.
 *
 * So the list is here, the harness imports it, and
 * `tests/unit/test_chat_chrome_code_actions_2221.py` drives it through Node. That
 * turns "both colour schemes are covered" from a thing a reader has to believe
 * into a thing a test fails on.
 *
 * What a case must declare
 * ------------------------
 * `surfaces` is not decoration. The probe page mounts BOTH the chat header's pill
 * and a fenced code block, so a case that did not say which element it is about
 * would be judged against whatever happened to be mounted — and the gate's own
 * `KNOWN_SURFACES` check turns an unknown name into a reported failure, so a typo
 * cannot skip a case's assertions and report PASS.
 */

/** The chat header's floating identity badge and its collapsed action cluster. */
export const PILL_CASES = [
  { label: 'role@rig + unset folder @1400', query: 'role=on', width: 1400, surfaces: ['pill'] },
  {
    label: 'single label (no role) + unset folder @1400',
    query: 'role=none',
    width: 1400,
    surfaces: ['pill'],
  },
  {
    label: 'single label + unset folder @375 (pencil hidden)',
    query: 'role=none',
    width: 375,
    surfaces: ['pill'],
  },
  {
    label: 'role@rig + bound folder @1400',
    query: 'role=on&folder=bound',
    width: 1400,
    surfaces: ['pill'],
  },
  {
    label: 'single label + bound folder @375',
    query: 'role=none&folder=bound',
    width: 375,
    surfaces: ['pill'],
  },
]

/**
 * #2221's fenced code block: the copy/expand pair, both colour schemes.
 *
 * #2221 made each control's fill opaque on the theme background and REMOVED the
 * blur rather than stacking opacity on top of it. Its own "Not claimed" section
 * said the gate was declaration-level only, so observing the real surface was
 * left open — this is that observation.
 *
 * The fill is `var(--color-base-100)`, a PER-SCHEME token, so a gate that measured
 * one scheme would report a contrast ratio for a colour nobody sees. Both schemes
 * are therefore separate cases rather than a loop over a scheme list: a failure
 * then names the scheme instead of an index into one.
 *
 * Width 900 is chosen because it is the smallest of the shipped breakpoints above
 * the 375px phone case and wide enough that the collapsed block's 12rem window
 * and both controls are laid out the way they are on a real transcript.
 */
export const CODE_ACTION_CASES = [
  {
    label: 'fenced code copy/expand pair @900 dark',
    query: 'role=none',
    width: 900,
    theme: 'dark',
    surfaces: ['code-actions'],
  },
  {
    label: 'fenced code copy/expand pair @900 light',
    query: 'role=none',
    width: 900,
    theme: 'light',
    surfaces: ['code-actions'],
  },
]

/** Every surface a case may declare. An unknown name is a reported failure. */
export const KNOWN_SURFACES = ['pill', 'code-actions']

export const CASES = [...PILL_CASES, ...CODE_ACTION_CASES]
