/*
 * #1882 — `blueprint`, the fourth classified pane, and the first one where the
 * section row is right about the pane and wrong about what is mounted inside it.
 *
 * Why this file is not a copy of the `rail` one
 * ----------------------------------------------
 * `general` and `rail` both disagreed about a **preference** — a theme toggle, a
 * threshold, the demo profile. This one disagrees about a **write**.
 * `docs/project/settings-audience-inventory.md` §2 files `blueprint` every-user,
 * and that is right: `BlueprintsListPane` is a catalog of recipes to pick from, and
 * it is one of the four rows `measure:settings-navigation` S1 measures in the simple
 * rail. But the pane mounts `BlueprintEditorPane` under that catalog, and when
 * `/v1/blueprints/<id>/source` reports `editable` that editor renders a `Textarea`
 * and a **Save** button wired to `updateBlueprintSource` — a `PUT` that persists
 * the seat's Python/API recipe (tools, prompts, code) to the box.
 *
 * So the direction of the error is the `rail` one: an operator control, sitting one
 * click under a catalog row, in the surface whose entire purpose is preferences.
 *
 * What the fix withholds, and what it deliberately does not
 * ---------------------------------------------------------
 * The whole editor is NOT unmounted, because the pane's own instruction is "Select
 * one to inspect its Python" — dropping the editor drops the thing the pane is for
 * and leaves a non-technical user who selected a recipe staring at a heading. The
 * read-only `<pre>` branch this pane already renders for a bundled or marketplace
 * recipe becomes the simple surface's view, which is why the fix needs no new UI.
 *
 * The load-bearing consequence of that choice is the sentence above the source. It
 * distinguishes "Editing" from "Viewing" off `editable`, so a gate applied only to
 * the textarea would leave a simple surface calling a read-only view "This editor
 * updates the Python/API recipe" — with no editor on the page. That is asserted
 * below as a behavioural fact, not as a source string, because it is the failure a
 * person would actually read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BlueprintEditorPane } from '../BlueprintEditorPane'
import {
  BLUEPRINT_CONTROL_AUDIENCE,
  BLUEPRINT_CONTROL_GROUPS,
  settingControlGroupRendered,
  settingsControlGroups,
} from '../../controlAudience1882'
import { settingsSectionOfferedInSurface } from '../../kernel'

const SECTION = 'blueprint'

/** What the server says about this blueprint. Mutable so one render can change it. */
const source = vi.hoisted(() => ({
  payload: {
    editable: true,
    content: "def handler(ask):\n    return ask\n",
    files: [{ name: 'agent.py' }],
    primary: 'agent.py',
    selected: 'agent.py',
  } as Record<string, unknown>,
}))

const put = vi.hoisted(() => vi.fn(async () => source.payload))

// Four `..`, not three: this file is one level deeper than the pane, and a
// `vi.mock` path that resolves to nothing is silently registered against a path no
// module uses — the pane then reaches the real client and every assertion below
// passes or fails against a network call rather than against this mock.
vi.mock('../../../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/api')>()
  return {
    ...actual,
    fetchBlueprintSource: vi.fn(async () => source.payload),
    updateBlueprintSource: put,
  }
})

function renderPane(surface?: 'simple' | 'operator') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <BlueprintEditorPane
        blueprintId="reviewer"
        {...(surface ? { surface } : {})}
      />
    </QueryClientProvider>,
  )
}

/** The editable branch, or nothing. A `<textarea>` is only ever one of these. */
function editor() {
  return screen.queryByRole('textbox')
}

function saveButton() {
  return screen.queryByRole('button', { name: 'Save' })
}

/**
 * Wait until the source has actually arrived, then hand back the container.
 *
 * Written this way because the obvious wait is a trap: the sentence above the source
 * distinguishes "Editing" from "Viewing" off the *rendered* gate, so it reads "This
 * view displays" while the query is still pending and the branch below it is a
 * "Loading blueprint source…" paragraph. Asserting the sentence therefore proves
 * nothing on its own, and three of the tests below caught themselves doing it.
 */
async function loaded(surface?: 'simple' | 'operator') {
  const view = renderPane(surface)
  await waitFor(() =>
    expect(view.container.querySelector('textarea, pre'), 'source never arrived').not.toBeNull(),
  )
  return view
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('#1882 — the blueprint editor stops offering the recipe writer in simple mode', () => {
  it('drops the authoring control in a simple surface', async () => {
    // The defect, stated as the behaviour that prevents it. `blueprint` is a
    // simple-surface row, so with the group ungated the Save button was reachable
    // there and one click from a catalog a non-technical user is meant to browse.
    await loaded('simple')
    expect(saveButton()).toBeNull()
  })

  it('UNMOUNTS the editor rather than hiding it', async () => {
    // A `hidden` attribute, or `disabled`, satisfies a visibility check and still
    // leaves a recipe writer in the accessibility tree of a preferences-only
    // surface. So the textarea itself has to be gone, not merely inert.
    await loaded('simple')
    expect(editor()).toBeNull()
  })

  it('keeps the read-only source — the pane must still be worth offering', async () => {
    // This is the half that makes the fix a split rather than a deletion. The
    // `<pre><code class="language-python">` branch is the one this pane has always
    // rendered for a bundled or marketplace recipe, so a simple surface still gets
    // the recipe it selected.
    const { container } = await loaded('simple')
    expect(container.querySelector('pre code.language-python')).not.toBeNull()
    expect(container.textContent).toContain('handler')
  })

  it('leaves the read-only view with no control at all on it', async () => {
    // Not "the Save button is absent" but "this surface has no button to press".
    // A control hidden by CSS, or one the save path reached some other way, would
    // leave the PUT reachable and the narrower assertion would still pass.
    const { container } = await loaded('simple')
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()
  })

  it('does not describe a read-only view as an editor', async () => {
    // The sentence is the part a person reads. Gating only the textarea would leave
    // "This editor updates the Python/API recipe" above a page with no editor on it.
    await loaded('simple')
    expect(screen.getByText(/This view displays/)).toBeTruthy()
    expect(screen.queryByText(/This editor updates/)).toBeNull()
  })

  it('restores the editor and Save in operator mode', async () => {
    await loaded('operator')
    expect(saveButton()).not.toBeNull()
    expect(editor()).not.toBeNull()
    expect(screen.getByText(/This editor updates/)).toBeTruthy()
  })

  it('defaults to operator when no surface is passed', async () => {
    // Callers outside this lane's ownership must not silently lose the writer.
    await loaded()
    expect(saveButton()).not.toBeNull()
  })

  it('still saves the recipe in operator mode', async () => {
    // The operator workflow the brief asks for, exercised rather than asserted
    // structurally: edit, press Save, the PUT carries the new source.
    await loaded('operator')
    fireEvent.change(editor() as Element, { target: { value: 'VALUE = 2\n' } })
    fireEvent.click(saveButton() as Element)
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]).toEqual(['reviewer', { content: 'VALUE = 2\n', file: 'agent.py' }])
  })

  it('drops the editor when the surface flips under a mounted pane', async () => {
    // #2194's unmount path, reached from this pane's side: the sheet keeps the pane
    // mounted while the toggle changes, so the gate has to hold on a re-render and
    // not only on first mount.
    const view = await loaded('operator')
    view.rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <BlueprintEditorPane blueprintId="reviewer" surface="simple" />
      </QueryClientProvider>,
    )
    expect(saveButton()).toBeNull()
    expect(editor()).toBeNull()
    expect(view.container.querySelector('pre code.language-python')).not.toBeNull()
    expect(put).not.toHaveBeenCalled()
  })

  it('still honours the server when it says the recipe is not editable', async () => {
    // The pre-existing read-only path, so the new gate is not what makes a
    // non-editable recipe read-only. Operator surface, `editable: false`.
    const previous = source.payload
    source.payload = { ...previous, editable: false }
    try {
      await loaded('operator')
      expect(editor()).toBeNull()
      expect(saveButton()).toBeNull()
    } finally {
      source.payload = previous
    }
  })

  it('agrees with the predicate, group for group, in both surfaces', () => {
    for (const surface of ['simple', 'operator'] as const) {
      for (const group of BLUEPRINT_CONTROL_GROUPS) {
        expect(
          settingControlGroupRendered(SECTION, group, surface),
          `${group} in ${surface}`,
        ).toBe(surface === 'operator')
      }
      cleanup()
    }
  })
})

describe('the blueprint table disagrees with its own section, which is the point', () => {
  it('classifies every declared group and nothing else', () => {
    for (const group of BLUEPRINT_CONTROL_GROUPS) {
      expect(BLUEPRINT_CONTROL_AUDIENCE[group], `${group} has no declared audience`).toBeDefined()
    }
    for (const key of Object.keys(BLUEPRINT_CONTROL_AUDIENCE)) {
      expect(BLUEPRINT_CONTROL_GROUPS as readonly string[]).toContain(key)
    }
  })

  it('files the writer operator, using only the two buckets', () => {
    expect(BLUEPRINT_CONTROL_AUDIENCE.authoring).toBe('operator')
    for (const audience of Object.values(BLUEPRINT_CONTROL_AUDIENCE)) {
      expect(['every-user', 'operator'], `a third bucket: ${audience}`).toContain(audience)
    }
  })

  it('is the row §5 asks for: a unit whose answer differs from its section', () => {
    // §5's criterion, read off the two predicates rather than off prose. The section
    // is offered in a simple surface; this control is not. A single-group table is
    // not an incomplete split — one disagreeing unit is the whole disagreement.
    expect(settingsSectionOfferedInSurface(SECTION, 'simple')).toBe(true)
    expect(settingControlGroupRendered(SECTION, 'authoring', 'simple')).toBe(false)
    expect(settingControlGroupRendered(SECTION, 'authoring', 'operator')).toBe(true)
  })

  it('names its own groups, not another section’s', () => {
    // `settingsControlGroups` used to be a two-case ternary that answered every
    // section but `rail` with `general`'s list. A third scoped section is what makes
    // that reachable, so the per-section lookup is asserted from three sides.
    expect([...settingsControlGroups(SECTION)]).toEqual([...BLUEPRINT_CONTROL_GROUPS])
    expect([...settingsControlGroups('general')].sort()).not.toEqual(
      [...BLUEPRINT_CONTROL_GROUPS].sort(),
    )
    expect([...settingsControlGroups('rail')].sort()).not.toEqual(
      [...BLUEPRINT_CONTROL_GROUPS].sort(),
    )
  })

  it('reports no groups for a section with no per-control rows', () => {
    expect(settingsControlGroups('providers')).toEqual([])
  })
})
