/**
 * The composer chip's closed face, by viewport tier.
 *
 * This file used to pin a provider-FIRST face: mobile icon-only, desktop icon +
 * the provider's full name + the bound model. That premise is superseded. The
 * provider's job on the chip is to be recognisable, and the brand icon does that
 * on every tier; printing the name beside a model very often repeated the model
 * name verbatim (`grok` / `grok-4.6`) and read as two chips. So the name is
 * painted only where nothing else is named, and never lost otherwise — it rides
 * along as `providerName` for the accessible name and the tooltip.
 *
 * Narrow viewports keep the bound model. The chip opens model selection, so
 * hiding the model on a phone removed the only word that said what the control
 * does; the pill's flex budget and ellipsis are what keep it inside the
 * viewport, which is the mechanism every other chip label already uses.
 *
 * Pure module: the component passes the live tier, so these are the exact faces
 * the component renders.
 */
import { describe, expect, it } from 'vitest'
import {
  PROVIDER_CHIP_LABEL_TIERS,
  isMultiAgentSeat,
  providerChipFace,
  providerRowLabelForSeat,
} from '../providerChipFace'
import type { ComposerProviderOption } from '../composerPicker'
import { MOBILE_MAX_PX, TABLET_MAX_PX, viewportTierFromWidth } from '../responsivePrefs'

const TIERS = ['mobile', 'tablet', 'desktop'] as const

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
  { id: 'remote:herdr', label: 'Herdr', kind: 'remote' },
  { id: 'remote:hermes', label: 'Hermes', kind: 'remote', defaultOptionId: 'hermes' },
]

describe('the face, one row per tier', () => {
  it('mobile: the brand icon plus the bound model — the model stays readable', () => {
    // The narrowest row keeps the word that says what the control opens. The
    // face is NOT a second breakpoint here: the same computation runs at every
    // tier and the pill's own flex budget (`min-width: 0`, `max-width`, and the
    // secondary's ellipsis) is what keeps the label inside the viewport. That
    // budget is measured, not asserted in prose —
    // `scripts/measure-composer-dead-zone-1946.mjs` fails if the routing pill
    // paints past the composer's content edge or covers the send button at
    // 320px with 150% text, which is the case a dropped label used to hide
    // instead of fixing.
    const face = providerChipFace({
      tier: 'mobile',
      seatKind: 'cli',
      providerLabel: 'grok',
      agentLabel: 'grok',
      modelLabel: 'grok-4.6',
    })
    expect(face).toEqual({
      density: 'model',
      providerText: '',
      secondaryText: 'grok-4.6',
      secondaryKind: 'model',
      providerName: 'grok',
    })
  })

  it('mobile and tablet are the same face — the icon plus the bound model', () => {
    for (const tier of ['mobile', 'tablet'] as const) {
      const face = providerChipFace({
        tier,
        seatKind: 'cli',
        providerLabel: 'grok',
        agentLabel: 'grok',
        modelLabel: 'grok-4.6',
      })
      expect(face.density).toBe('model')
      expect(face.secondaryText).toBe('grok-4.6')
      expect(face.providerText).toBe('')
    }
  })

  it('tablet: the icon plus the bound model', () => {
    const face = providerChipFace({
      tier: 'tablet',
      seatKind: 'cli',
      providerLabel: 'grok',
      agentLabel: 'grok',
      modelLabel: 'grok-4.6',
    })
    expect(face).toEqual({
      density: 'model',
      providerText: '',
      secondaryText: 'grok-4.6',
      secondaryKind: 'model',
      providerName: 'grok',
    })
  })

  it('desktop: the brand icon and the model — never the redundant provider word', () => {
    // The change that supersedes the old desktop row: `grok` beside `grok-4.6`
    // said the same brand twice, and the icon had already said it.
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'cli',
      providerLabel: 'grok',
      agentLabel: 'grok',
      modelLabel: 'grok-4.6',
    })
    expect(face).toEqual({
      density: 'model',
      providerText: '',
      secondaryText: 'grok-4.6',
      secondaryKind: 'model',
      providerName: 'grok',
    })
  })

  it('no tier paints the provider word once anything is bound beside it', () => {
    // Stated per tier rather than once, because the tier is the whole question:
    // a rule that held only on desktop is what produced the redundancy.
    //
    // The narrow tier now paints nothing at all (see the measured case above),
    // so the invariant is split: never the provider word, and the bound entity
    // wherever the row has room for it. Mobile is in the loop precisely so a
    // future change cannot quietly re-introduce a narrow-only face — the label
    // is not what makes the narrow row fit, the pill's own budget is, and that
    // budget is measured by the dead-zone gate rather than asserted in prose.
    for (const tier of TIERS) {
      const face = providerChipFace({
        tier,
        seatKind: 'cli',
        providerLabel: 'grok',
        agentLabel: 'grok',
        modelLabel: 'grok-4.6',
      })
      expect(face.providerText).toBe('')
      expect(face.density).toBe('model')
      expect(face.secondaryText).toBe('grok-4.6')
      // …and the name is never lost, whatever the face.
      expect(face.providerName).toBe('grok')
    }
  })

  it('the provider word is still painted where there is nothing to collide with', () => {
    // Unbound desktop: no model, no agent, so the provider word is the only
    // thing that says which provider the seat is on. A bare glyph would have to
    // be interpreted.
    expect(
      providerChipFace({ tier: 'desktop', seatKind: 'cli', providerLabel: 'grok' }),
    ).toMatchObject({ density: 'label', providerText: 'grok' })
    // Narrow tiers have no room for it and nothing else to show either.
    for (const tier of ['mobile', 'tablet'] as const) {
      expect(
        providerChipFace({ tier, seatKind: 'cli', providerLabel: 'grok' }),
      ).toMatchObject({ density: 'icon', providerText: '' })
    }
  })

  it('only desktop paints the provider word in full, and only unbound', () => {
    expect(PROVIDER_CHIP_LABEL_TIERS).toEqual({ mobile: false, tablet: false, desktop: true })
  })

  it('the tiers line up with the #833 breakpoints the shell already stamps', () => {
    // The module must not invent its own breakpoints.
    expect(viewportTierFromWidth(MOBILE_MAX_PX)).toBe('mobile')
    expect(viewportTierFromWidth(MOBILE_MAX_PX + 1)).toBe('tablet')
    expect(viewportTierFromWidth(TABLET_MAX_PX)).toBe('tablet')
    expect(viewportTierFromWidth(TABLET_MAX_PX + 1)).toBe('desktop')
  })
})

describe('agent wins only on the two multi-agent seats', () => {
  it('a team roster shows its member as the agent', () => {
    for (const tier of ['tablet', 'desktop'] as const) {
      const face = providerChipFace({
        tier,
        seatKind: 'team',
        providerLabel: 'Demo Team',
        agentLabel: 'Codey',
      })
      expect(face.secondaryKind).toBe('agent')
      expect(face.secondaryText).toBe('Codey')
      expect(face.density).toBe('agent')
      expect(face.providerText).toBe('')
    }
    // Mobile is not an exception: the same rule paints the member's name beside
    // the icon, and the pill's own budget keeps it inside the narrow row. The
    // binding is still never lost — `providerName` carries the team's name.
    const narrow = providerChipFace({
      tier: 'mobile',
      seatKind: 'team',
      providerLabel: 'Demo Team',
      agentLabel: 'Codey',
    })
    expect(narrow).toEqual({
      density: 'agent',
      providerText: '',
      secondaryText: 'Codey',
      secondaryKind: 'agent',
      providerName: 'Demo Team',
    })
  })

  it('a remote with more than one nested agent shows that agent, not its own name', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'remote',
      providerLabel: 'OpenMousBot',
      agentLabel: 'OpenMousBot',
      modelLabel: 'Desk',
      remoteAgentCount: 2,
    })
    // The remote's binding IS its provider, so the nested agent is what rides
    // along — printing the remote name twice would read as two chips, and the
    // icon carries the remote's brand.
    expect(face).toEqual({
      density: 'agent',
      providerText: '',
      secondaryText: 'Desk',
      secondaryKind: 'agent',
      providerName: 'OpenMousBot',
    })
  })

  it('a single-agent remote falls back to its model dimension', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'remote',
      providerLabel: 'Herdr',
      agentLabel: 'Herdr',
      modelLabel: 'grok',
      remoteAgentCount: 1,
    })
    expect(face.secondaryKind).toBe('model')
    expect(face.secondaryText).toBe('grok')
  })

  it('isMultiAgentSeat names exactly the two seats the doctrine names', () => {
    expect(isMultiAgentSeat({ seatKind: 'team' })).toBe(true)
    expect(isMultiAgentSeat({ seatKind: 'remote', remoteAgentCount: 2 })).toBe(true)
    expect(isMultiAgentSeat({ seatKind: 'remote', remoteAgentCount: 1 })).toBe(false)
    expect(isMultiAgentSeat({ seatKind: 'remote', remoteAgentCount: 0 })).toBe(false)
    expect(isMultiAgentSeat({ seatKind: 'remote' })).toBe(false)
    expect(isMultiAgentSeat({ seatKind: 'cli', remoteAgentCount: 9 })).toBe(false)
    expect(isMultiAgentSeat({ seatKind: 'api', remoteAgentCount: 9 })).toBe(false)
  })
})

describe('nothing bound, nothing beside the icon', () => {
  it('an unbound seat shows the provider alone on desktop', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'cli',
      providerLabel: 'grok',
      agentLabel: 'grok',
      modelLabel: '',
    })
    expect(face).toEqual({
      density: 'label',
      providerText: 'grok',
      secondaryText: '',
      secondaryKind: null,
      providerName: 'grok',
    })
  })

  it('a remote with nothing bound shows the provider alone on desktop', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'remote',
      providerLabel: 'Herdr',
      agentLabel: 'Herdr',
      modelLabel: '—',
    })
    expect(face).toEqual({
      density: 'label',
      providerText: 'Herdr',
      secondaryText: '',
      secondaryKind: null,
      providerName: 'Herdr',
    })
  })

  it('group placeholders are never promoted to chip text', () => {
    // #757 already refused `—` / `Agents`; the chip must not show them either.
    for (const placeholder of ['—', '–', '-', 'Agents', 'Models', 'Team', 'Remote', 'CLI', 'n/a']) {
      const face = providerChipFace({
        tier: 'desktop',
        seatKind: 'remote',
        providerLabel: 'Herdr',
        agentLabel: 'Herdr',
        modelLabel: placeholder,
        remoteAgentCount: 3,
      })
      expect(face.secondaryText).toBe('')
      expect(face.secondaryKind).toBeNull()
    }
  })

  it('a provider label identical to the secondary is dropped, not printed twice', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'team',
      providerLabel: 'Codey',
      agentLabel: 'Codey',
    })
    expect(face.secondaryText).toBe('Codey')
    expect(face.providerText).toBe('')
    expect(face.density).toBe('agent')
  })
})

describe('an opaque run_* id is never primary chip text', () => {
  // The chip is fed GUARDED candidates: `remoteAgentLabels` owns what counts as
  // an opaque transport id (one source of truth) and the pill blanks it before
  // it reaches this module. So the contract pinned here is the one that matters:
  // an empty candidate never becomes a stray word, and whatever the row mapper
  // spelled out (`Agent 4f2a9c`) is what the chip paints.
  it('a blanked (opaque) model candidate leaves the secondary empty, not raw', () => {
    for (const tier of TIERS) {
      const face = providerChipFace({
        tier,
        seatKind: 'remote',
        providerLabel: 'Hermes',
        agentLabel: 'Hermes',
        modelLabel: '', // the pill blanked `run_4f2a9c`
        remoteAgentCount: 2,
      })
      expect(face.secondaryText).toBe('')
      expect(face.secondaryKind).toBeNull()
    }
  })

  it('the mapper’s spelled-out label is what the chip paints', () => {
    const face = providerChipFace({
      tier: 'desktop',
      seatKind: 'remote',
      providerLabel: 'Hermes',
      agentLabel: 'Hermes',
      modelLabel: 'Agent 4f2a9c',
      remoteAgentCount: 0,
    })
    expect(face).toEqual({
      density: 'model',
      providerText: '',
      secondaryText: 'Agent 4f2a9c',
      secondaryKind: 'model',
      providerName: 'Hermes',
    })
  })
})

describe('#1812: the chip names the provider row its own picker selects', () => {
  it('resolves the exact binding row for each seat kind', () => {
    expect(providerRowLabelForSeat(PROVIDERS, 'api', 'orchestration')).toBe('API gateway')
    expect(providerRowLabelForSeat(PROVIDERS, 'cli', 'grok')).toBe('grok')
    expect(providerRowLabelForSeat(PROVIDERS, 'remote', 'herdr')).toBe('Herdr')
  })

  it('never names another remote — the chip tracks the bound provider', () => {
    expect(providerRowLabelForSeat(PROVIDERS, 'remote', 'herdr')).not.toBe('Hermes')
  })

  it('never invents a provider label — a bare binding id is a machine handle', () => {
    // The caller composes the fallback chain (row → agent label → seat
    // placeholder); echoing the id here would put it straight back on the chip.
    expect(providerRowLabelForSeat(PROVIDERS, 'cli', 'pi')).toBe('')
    expect(providerRowLabelForSeat(PROVIDERS, 'remote', 'unknown-remote')).toBe('')
  })

  it('accepts a prefixed binding id and an empty provider list', () => {
    expect(providerRowLabelForSeat(PROVIDERS, 'cli', 'cli:grok')).toBe('grok')
    expect(providerRowLabelForSeat([], 'cli', 'grok')).toBe('')
    expect(providerRowLabelForSeat([], 'api', 'orchestration')).toBe('')
    expect(providerRowLabelForSeat([], 'team', 'codey')).toBe('')
  })
})
