# ADR-019 — `Ctrl+U` ships with a caveat, because its status is unmeasured

**Status:** Accepted (documentation), pending measurement
**Date:** 2026-10-01
**Refs:** #1870, #1854 (closed, not measured), #1808 (open, `Ctrl+W`)

## Context

`webui/frontend/src/lib/emacsBindings.ts` ships three bindings behind an opt-in
pref. The module header applies careful, correct caveats to two of them:

- `Ctrl+W` (kill previous word) is **not** bound and cannot be. There is no
  Electron shell, so the browser owns the accelerator: it closes the tab in
  Chrome and Firefox on Windows and Linux, and no page can prevent that. It is
  called out in the Settings copy instead of shipping as a binding that silently
  does nothing.
- `Ctrl+E` works where the browser does not reserve it: preventable in Chrome,
  reserved as "focus search bar" in Firefox. The copy says so.

`Ctrl+U` (kill to start of line) shipped with no caveat, and its header did not
enumerate it among the browser-owned chords.

## The question

`Ctrl+U` is documented as **view-source** in Chrome and in Firefox, on Windows
and on Linux. That is the same class of reservation as `Ctrl+W`, and the
argument that makes `Ctrl+W` undeliverable reaches it.

## The measurement: there wasn't one

**No browser was attached to the session that reviewed this. It was not
measured. It is not measured now.**

The supporting evidence is documentary — vendor documentation of the default
key bindings — and documentary evidence is not observation. `Ctrl+W` was
documented the same way before anyone confirmed it, and it turned out to be
right; that does not make the next inference right by default. #1854 asked
exactly this question and was closed with the status recorded as **not
measured**, twice.

## Why a jsdom test cannot answer it

jsdom has no accelerator layer. The existing test
(`useComposerControls.emacsBindings.test.tsx`, *"C-u kills to the start of the
line and pushes the value through setInput"*) proves the handler mutates the
textarea and calls `preventDefault()`. It passes identically whether or not a
real browser also opens view-source.

**No test was added that appears to answer this question.** A green test here
would be worse than no test: it would convert an unmeasured status into an
apparent guarantee, which is the specific failure mode this repository has
repeatedly had to undo.

## Decision

1. **Ship the binding, with the uncertainty stated.** The module header and the
   Settings copy both now say that `Ctrl+U` is bound and that its status is
   unverified, name the reservation that makes it a real question, and give a
   route that needs no accelerator (`Home`, then `Shift+Home`, then
   `Backspace`).
2. **Do not remove it on an unmeasured premise.** Removing it would assert the
   opposite claim with the same absence of evidence, and would break a binding
   that may well work.
3. **Do not narrow the keymap gate on `shiftKey` either.** `emacsActionFor` is
   gated on `ctrlKey` only, so `Ctrl+Shift+U` reaches the same case. Whether the
   browser claims that chord is unmeasured too; narrowing the gate on a guess
   would silently drop a working binding.
4. **`kill-prev-word` is marked reserved.** `applyEmacsAction` implements it and
   `killPrevWordBoundary` is tested, but `emacsActionFor` has no `'w'` case, so
   nothing can produce it. It is kept (the readline boundary logic is correct and
   worth keeping tested) and explicitly marked so it does not read as a shipped
   binding. `ReservedEmacsAction` names the reservation in the type.
5. **The existing `C-u` test stays.** It accurately asserts what jsdom can
   assert. It is not evidence about real browsers and is not cited as such.

## Amendment — decision 4 is superseded: `kill-prev-word` ships on `Alt+W`

The reservation was about the *chord*, not the action. `Ctrl+W` stays
undeliverable for the reason above, but the action it stands for is now wired to
`Alt+W`, the one chord nobody claims, and only while the pref is on. Two things
were left deliberately narrow, because the failure mode here is a preference that
steals keys it was not asked for:

- The alt gate is `Alt+W` and not "alt". `Alt+Left` / `Alt+Right` is word
  navigation in Chrome and Firefox on Linux; a general alt gate would trade one
  undeliverable key for two working ones.
- `Ctrl+Alt+W` and `Alt+Cmd+W` are not claimed, so the ctrl gate and the macOS
  close-tab chord are untouched.

`ReservedEmacsAction` is gone: nothing is reserved any more, and leaving the type
behind would invite exactly the misreading it used to warn about. `Ctrl+W`
itself remains unclaimed, which is still the undeliverable half of the original
request.

## What would settle it

Open the app in real Chrome and real Firefox, enable the pref, put the caret
mid-line in a draft, press `Ctrl+U`, and record whether a view-source page
opens. Repeat for `Ctrl+Shift+U`.

- If it opens: delete the `'u'`/`'U'` case, delete the `C-u` jsdom test, drop the
  `Ctrl+U` reference from the `compositionRef` comment, and fold the exclusion
  into the `Ctrl+W` paragraph in the copy.
- If it does not: delete this ADR's caveat paragraph and record the measurement,
  so the next reader inherits a fact instead of an open question.

Either way #1808's criterion 2 should then be reworded to name the bindings that
actually ship.

## Consequence

The composer ships a binding that may or may not function, and says so in the
place a user would look before enabling the pref. That is strictly better than
the two alternatives this repo has tried: shipping it silently, or removing it
on an inference dressed up as a verdict.