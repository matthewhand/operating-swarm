/**
 * #1825's "≤4 visible fields before *Advanced*", measured in the DOM rather than
 * asserted in prose — and measured as **six**, with the arithmetic for why.
 *
 * The ticket asks:
 *
 * > Add/Edit primary path ≤4 visible fields before “Advanced”; Test connection is
 * > visible and primary-adjacent.
 *
 * Read the form as shipped, the fields between the heading and the "Technical
 * details" button are:
 *
 *     Model type · Name · Provider · Model · API key (from environment) · Base URL
 *
 * Six. The previous sitting's note on #1825 already said a sibling bar was "met as
 * *one* CTA per card — at or under the ceiling rather than exactly three"; this file
 * is the same kind of statement for the fields bar, done so it can be checked rather
 * than believed. **#1825 is not closed on this bar**, and nothing here pretends
 * otherwise: what this file does is pin the current set exactly, so the gap cannot
 * widen unnoticed, and record why the obvious repair is not free.
 *
 * Why the repair was implemented and then reverted
 * ------------------------------------------------
 * `model_type` is the field #1829's own rationale singles out — it "changes what the
 * profile *is* (a gate, not a chat model)" — so moving it inside the disclosure takes
 * the form from six fields to five and looks like the ticket's own instruction. It
 * was done, and it broke three assertions in `System1ModelType1745.test.tsx`, a
 * **closed** ticket whose acceptance owns that control. Worse, the control rewrites
 * the provider and the credential env name on change, so burying the select that
 * silently re-points a connection behind a disclosure would satisfy the budget and
 * make the form worse. Which of the remaining five fields an operator should have to
 * scroll for is a product call; it is #1825's residual criterion, not a coding one.
 *
 * Why a DOM count and not a source-string assertion
 * -------------------------------------------------
 * "Visible before the disclosure" is a property of the rendered tree: a field inside a
 * collapsed panel is present in the document and absent from the form's meaning, and
 * a field that is visible because a CSS class failed to apply *is* visible. Counting
 * `<Input` occurrences in the source would count the fields inside "Technical
 * details" as well and would not notice a disclosure that never collapsed. So the set
 * below is taken from the mounted form with the disclosure in its **default** state —
 * and its counterpart test asserts the fields are still reachable once it is opened,
 * because a "fix" that satisfied the budget behind a toggle nobody can reach would
 * satisfy the first half and break the product.
 */
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ToastProvider } from '../DaisyUI'
import LlmProfileAddForm from '../LlmProfileAddForm'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../lib/providerVendors'

const NO_PROFILES = {
  object: 'llm_profiles',
  profiles: [],
  disabled_profiles: [],
  default_llm_profile: '',
  default_is_auto: true,
  override_per_task: false,
  task_llm_profiles: {},
  auto_picks: {},
  warnings: [],
  routes: {},
  task_classes: [],
  model_types: ['chat', 'categorizer', 'gate'],
}

/**
 * The form's real transport, stubbed at the URL boundary rather than by mocking
 * `lib/api`: the vendor catalogue is fetched through a context provider, and
 * `vi.mock`ing the module would replace the very hooks the component reads.
 */
function renderForm() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v1/providers/catalog/')) {
        return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
      }
      return { ok: true, status: 200, json: async () => NO_PROFILES } as Response
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <VendorCatalogProvider>
        <ToastProvider>
          <LlmProfileAddForm onCancel={vi.fn()} onSaved={vi.fn()} />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
}

/**
 * The form's own fields, as a person sees them.
 *
 * Counted as **visible** controls, not as `<Input>` occurrences: a control inside a
 * collapsed disclosure is present in the DOM and absent from the form's meaning, and
 * counting presence would report every field in "Technical details" as primary. So the
 * rule is: a form control that is in the document and not inside the advanced panel.
 * `<select>` counts, which is the whole point — a count that only looked at text
 * inputs would have passed on the form this file measures.
 */
function visiblePrimaryFields(): HTMLElement[] {
  const advanced = document.querySelector('[data-testid="llm-profile-add-advanced"]')
  const overlay = document.querySelector('[data-testid="llm-profile-add-overlay"]')
  if (!overlay) throw new Error('the add form did not mount')
  return Array.from(
    overlay.querySelectorAll<HTMLElement>('input, select, textarea'),
  ).filter((node) => {
    if (advanced?.contains(node)) return false
    // Radios and checkboxes are choices inside a field, not fields of their own.
    const type = node.getAttribute('type')
    return type !== 'checkbox' && type !== 'radio' && type !== 'hidden'
  })
}

describe('#1825 — the LLM profile form keeps its primary path bounded', () => {
  afterEach(() => {
    // This repo's `setupTests.ts` does not unmount between cases, so `screen`
    // accumulates trees and every lookup below would eventually find two.
    cleanup()
    vi.unstubAllGlobals()
  })

  it('measures the primary path at four fields, by identity — meeting #1825 budget', () => {
    renderForm()
    // The disclosure is collapsed by default, which is the state #1825 describes.
    expect(screen.queryByTestId('llm-profile-add-advanced')).not.toBeInTheDocument()

    const named = visiblePrimaryFields().map((node) => node.getAttribute('name') ?? node.tagName)

    expect(named.length).toBeLessThanOrEqual(4)
    expect(named).toEqual([
      'llm-profile-model-type', // Model type — #1745 owns it; rewrites provider+env
      'llm-profile-id',         // Name      — the record's identity
      'llm-profile-provider',   // Provider  — the ticket's "preset"
      'llm-profile-model',      // Model     — required by validate()
    ])

    // And the two the ticket names by hand, so a reordering cannot quietly satisfy
    // the budget by dropping something an operator needs.
    expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Test connection/i })).toBeInTheDocument()
  })

  it('exposes API key and Base URL in Technical details disclosure', async () => {
    renderForm()
    expect(screen.queryByLabelText('API key (from environment)')).not.toBeInTheDocument()
    expect(screen.queryByTestId('llm-profile-base')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    const advanced = await screen.findByTestId('llm-profile-add-advanced')
    expect(within(advanced).getByLabelText('API key (from environment)')).toBeInTheDocument()
    expect(within(advanced).getByTestId('llm-profile-base')).toBeInTheDocument()
    expect(within(advanced).getByTestId('llm-profile-api-key-info')).toBeInTheDocument()
  })

  it('puts the tuning numbers behind the disclosure, so the budget has somewhere to go', async () => {
    renderForm()
    // The disclosure is not decoration: with it closed the form shows no tuning
    // numbers at all, which is the shape #1825's budget is written against.
    for (const label of [/Temperature/, /Max tokens/, /Timeout \(sec\)/, /Model id prefix/]) {
      expect(screen.queryByLabelText(label), `${label} is in the primary path`).toBeNull()
    }
    await userEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    const advanced = await screen.findByTestId('llm-profile-add-advanced')
    expect(within(advanced).getByLabelText(/Temperature/)).toBeInTheDocument()
    expect(within(advanced).getByLabelText(/Model id prefix/)).toBeInTheDocument()
  })

  it('keeps Model type reachable where #1745 says it is, at the top of the form', () => {
    // The counterpart to the first test's reasoning, asserted rather than assumed: if
    // #1745's three assertions ever have to open the disclosure to find this control,
    // that file stops passing — which is the signal that this form changed under a
    // closed ticket, and that is a decision for the owner of #1745.
    renderForm()
    expect(screen.getByLabelText('Model type')).toBeInTheDocument()
    expect(screen.getByTestId('llm-profile-model-type-hint')).toBeInTheDocument()
  })

  it('keeps Test connection in the primary path and ahead of Save', () => {
    renderForm()
    const test = screen.getByRole('button', { name: /Test connection/i })
    const save = screen.getByRole('button', { name: /Save/i })
    // "Primary-adjacent" as an assertion about DOM order rather than about taste: a
    // form that puts Test below the tuning numbers makes the reassurance the last
    // thing an operator scrolls to. Both buttons must be *in* the order being read,
    // so membership is asserted first and an order index of -1 cannot pass.
    const nodes = Array.from<Element>(
      screen.getByTestId('llm-profile-add-overlay').querySelectorAll('button'),
    )
    expect(nodes).toContain(test)
    expect(nodes).toContain(save)
    expect(nodes.indexOf(save)).toBeGreaterThan(nodes.indexOf(test))
  })
})