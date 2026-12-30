import { describe, expect, it, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import PersonaAvatarAccessories from './PersonaAvatarAccessories'
import PersonaAvatarThemePicker from './PersonaAvatarThemePicker'
import DelegatedActionCard from './DelegatedActionCard'
import {
  PERSONA_AVATAR_ACCESSORIES_KEY,
  personaAccessoriesAriaLabel,
} from '../lib/personaAvatars'
import type { DelegatedActionData } from '../lib/delegatedAction'

/** Numeric pairs out of an SVG path `d`, in author units. */
function extractPathPoints(d: string | null): Array<[number, number]> {
  if (!d) return []
  return d
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((token) => Number.parseFloat(token))
    .filter((n) => Number.isFinite(n))
    .reduce<Array<[number, number]>>((acc, _n, i, all) => {
      if (i % 2 === 1) acc.push([all[i - 1], all[i]])
      return acc
    }, [])
}

/** The authored coordinates of a primitive shape. */
function shapePoints(shape: Element): Array<[number, number]> {
  const read = (name: string) => Number.parseFloat(shape.getAttribute(name) ?? 'NaN')
  if (shape.tagName === 'circle') {
    const [cx, cy, r] = [read('cx'), read('cy'), read('r')]
    if (![cx, cy, r].every(Number.isFinite)) return []
    return [
      [cx - r, cy],
      [cx + r, cy],
      [cx, cy - r],
      [cx, cy + r],
    ]
  }
  if (shape.tagName === 'ellipse') {
    const [cx, cy, rx, ry] = [read('cx'), read('cy'), read('rx'), read('ry')]
    if (![cx, cy, rx, ry].every(Number.isFinite)) return []
    return [
      [cx - rx, cy - ry],
      [cx + rx, cy + ry],
    ]
  }
  if (shape.tagName === 'rect') {
    const [x, y, w, h] = [read('x'), read('y'), read('width'), read('height')]
    if (![x, y, w, h].every(Number.isFinite)) return []
    return [
      [x, y],
      [x + w, y + h],
    ]
  }
  return []
}

describe('PersonaAvatarAccessories SVG Component', () => {
  it('renders top hat vector within 40x40 viewBox', () => {
    const { container } = render(
      <PersonaAvatarAccessories accessories={{ hat: 'top_hat' }} personaName="Manager" />,
    )
    const hat = screen.getByTestId('accessory-top_hat')
    expect(hat).toBeInTheDocument()
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('viewBox', '0 0 40 40')
    expect(svg).toHaveAttribute('aria-label', 'Manager, wearing top hat')
  })

  it('renders baseball cap vector', () => {
    render(<PersonaAvatarAccessories accessories={{ hat: 'baseball_cap' }} personaName="Engineer" />)
    expect(screen.getByTestId('accessory-baseball_cap')).toBeInTheDocument()
  })

  it('renders ribbon sunhat vector', () => {
    render(<PersonaAvatarAccessories accessories={{ hat: 'sunhat' }} personaName="Reviewer" />)
    expect(screen.getByTestId('accessory-sunhat')).toBeInTheDocument()
  })

  it('renders glasses independently', () => {
    render(<PersonaAvatarAccessories accessories={{ glasses: true }} personaName="Analyst" />)
    expect(screen.getByTestId('accessory-glasses')).toBeInTheDocument()
    expect(screen.queryByTestId(/accessory-(top_hat|baseball_cap|sunhat)/)).not.toBeInTheDocument()
  })

  it('renders monocle independently', () => {
    render(<PersonaAvatarAccessories accessories={{ monocle: true }} personaName="Inspector" />)
    expect(screen.getByTestId('accessory-monocle')).toBeInTheDocument()
    expect(screen.queryByTestId('accessory-glasses')).not.toBeInTheDocument()
  })

  it('renders combined accessories (top hat + monocle)', () => {
    render(
      <PersonaAvatarAccessories
        accessories={{ hat: 'top_hat', monocle: true }}
        personaName="Chief of Staff"
      />,
    )
    expect(screen.getByTestId('accessory-top_hat')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-monocle')).toBeInTheDocument()
  })

  it('renders combined accessories (sunhat + glasses)', () => {
    render(
      <PersonaAvatarAccessories
        accessories={{ hat: 'sunhat', glasses: true }}
        personaName="Skeptic"
      />,
    )
    expect(screen.getByTestId('accessory-sunhat')).toBeInTheDocument()
    expect(screen.getByTestId('accessory-glasses')).toBeInTheDocument()
  })

  it('produces accessible labels via personaAccessoriesAriaLabel', () => {
    expect(
      personaAccessoriesAriaLabel('Manager', { hat: 'top_hat', monocle: true }),
    ).toBe('Manager, wearing top hat, monocle')
    expect(
      personaAccessoriesAriaLabel('Reviewer', { hat: 'sunhat', glasses: true }),
    ).toBe('Reviewer, wearing sunhat with ribbon, glasses')
    expect(personaAccessoriesAriaLabel('Plain', null)).toBe('Plain avatar')
  })
})

describe('PersonaAvatarThemePicker Component', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('renders live preview and persists hat selection to localStorage', () => {
    render(<PersonaAvatarThemePicker agentId="bp-software" persona="Engineer" />)
    expect(screen.getByTestId('persona-avatar-picker-Engineer')).toBeInTheDocument()

    // Select baseball cap
    const capBtn = screen.getByTestId('hat-option-baseball_cap')
    fireEvent.click(capBtn)

    const stored = JSON.parse(
      localStorage.getItem(PERSONA_AVATAR_ACCESSORIES_KEY) ?? '{}',
    )
    expect(stored['bp-software']?.Engineer?.hat).toBe('baseball_cap')
  })

  it('toggles glasses independently and persists to localStorage', () => {
    render(<PersonaAvatarThemePicker agentId="bp-software" persona="Skeptic" />)
    const glassesInput = screen.getByLabelText('Glasses for Skeptic')
    fireEvent.click(glassesInput)

    let stored = JSON.parse(
      localStorage.getItem(PERSONA_AVATAR_ACCESSORIES_KEY) ?? '{}',
    )
    expect(stored['bp-software']?.Skeptic?.glasses).toBe(true)

    // Toggle off
    fireEvent.click(glassesInput)
    stored = JSON.parse(
      localStorage.getItem(PERSONA_AVATAR_ACCESSORIES_KEY) ?? '{}',
    )
    expect(stored['bp-software']?.Skeptic?.glasses).toBeUndefined()
  })

  it('toggles monocle independently alongside hat', () => {
    render(<PersonaAvatarThemePicker agentId="bp-software" persona="Chief of Staff" />)

    // Select top hat
    fireEvent.click(screen.getByTestId('hat-option-top_hat'))
    // Toggle monocle
    fireEvent.click(screen.getByLabelText('Monocle for Chief of Staff'))

    const stored = JSON.parse(
      localStorage.getItem(PERSONA_AVATAR_ACCESSORIES_KEY) ?? '{}',
    )
    expect(stored['bp-software']?.['Chief of Staff']).toEqual({
      hat: 'top_hat',
      monocle: true,
    })
  })
})

describe('DelegatedActionCard Component', () => {
  const sampleAction: DelegatedActionData = {
    type: 'as_tool',
    id: 'call_123',
    workerPersona: 'Reviewer',
    workerAgentId: 'software_dev',
    status: 'done',
    input: 'Audit vector coordinate bounds and accessibility tokens.',
    result: 'Audit passed cleanly: 0 errors.',
    accessories: {
      hat: 'sunhat',
      glasses: true,
    },
  }

  it('renders worker persona, as_tool badge, and status', () => {
    render(<DelegatedActionCard action={sampleAction} seatId="software_dev" />)
    expect(screen.getByTestId('as-tool-card')).toBeInTheDocument()
    expect(screen.getByTestId('as-tool-worker-name')).toHaveTextContent('Reviewer')
    expect(screen.getByTestId('as-tool-channel-badge')).toHaveTextContent('as_tool')
    expect(screen.getByTestId('as-tool-status')).toHaveTextContent('done')
  })

  it('renders worker avatar with accessories in the group card header', () => {
    render(<DelegatedActionCard showAvatar action={sampleAction} seatId="software_dev" />)
    const hat = screen.getByTestId('accessory-sunhat')
    const glasses = screen.getByTestId('accessory-glasses')
    expect(hat).toBeInTheDocument()
    expect(glasses).toBeInTheDocument()
  })

  it('renders input task and worker result sections', () => {
    render(<DelegatedActionCard action={sampleAction} seatId="software_dev" />)
    expect(screen.getByTestId('as-tool-input')).toHaveTextContent(
      'Audit vector coordinate bounds and accessibility tokens.',
    )
    expect(screen.getByTestId('as-tool-result')).toHaveTextContent(
      'Audit passed cleanly: 0 errors.',
    )
  })
})

describe('Persona Avatar Accessories edge cases, bounds, and unmount behavior', () => {
  it('falls back cleanly on malformed or unsupported metadata', () => {
    // Unsupported hat name
    const { container: c1 } = render(
      <PersonaAvatarAccessories accessories={{ hat: 'cowboy_hat' as any }} personaName="Rancher" />,
    )
    expect(c1.querySelector('svg')).toBeNull()

    // Malformed object with unknown fields
    const { container: c2 } = render(
      <PersonaAvatarAccessories accessories={{ unknown: 123 } as any} personaName="Unknown" />,
    )
    expect(c2.querySelector('svg')).toBeNull()
  })

  it('keeps every authored accessory coordinate inside the 40x40 viewBox, with stroke allowance', () => {
    // jsdom has no layout engine and no `getBBox`, so this cannot answer "does
    // the hat paint outside the avatar box" — that is the browser harness's job
    // (scripts/capture-persona-accessories.mjs). What it CAN answer here is the
    // authored geometry: an accessory whose coordinates leave the viewBox is
    // wrong at every size, and it is wrong before a pixel is painted.
    //
    // The previous revision of this test asserted `viewBox` and an
    // `overflow-visible` class name, which stayed green when the baseball-cap
    // visor was moved to x=47. A class-name assertion passes on a div with no
    // styles, and this one passed on geometry that leaves the box.
    const { container } = render(
      <div>
        <PersonaAvatarAccessories accessories={{ hat: 'top_hat', monocle: true }} />
        <PersonaAvatarAccessories accessories={{ hat: 'baseball_cap', glasses: true }} />
        <PersonaAvatarAccessories accessories={{ hat: 'sunhat', monocle: true }} />
        <PersonaAvatarAccessories accessories={{ glasses: true, monocle: true }} />
      </div>,
    )

    const STROKE_ALLOWANCE = 2
    let shapeCount = 0

    container.querySelectorAll('[data-testid="persona-avatar-accessories"]').forEach((group) => {
      group.querySelectorAll('path, circle, rect, ellipse').forEach((shape) => {
        shapeCount += 1
        const points = [
          ...extractPathPoints(shape.getAttribute('d')),
          ...shapePoints(shape),
        ]
        expect(points.length).toBeGreaterThan(0)
        for (const [x, y] of points) {
          expect(
            x >= -STROKE_ALLOWANCE && x <= 40 + STROKE_ALLOWANCE,
            `x=${x} leaves the 40x40 viewBox`,
          ).toBe(true)
          expect(
            y >= -STROKE_ALLOWANCE && y <= 40 + STROKE_ALLOWANCE,
            `y=${y} leaves the 40x40 viewBox`,
          ).toBe(true)
        }
      })
    })

    // A guard on the guard: an empty query would satisfy every assertion above.
    expect(shapeCount).toBeGreaterThan(20)
  })

  it('unmounts without leaving nodes behind or emitting console errors', () => {
    const errors: unknown[][] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args)
    })
    try {
      const first = render(
        <PersonaAvatarThemePicker agentId="software_dev" persona="Engineer" />,
      )
      first.unmount()
      const card = render(
        <DelegatedActionCard
          action={{
            type: 'as_tool',
            workerPersona: 'Skeptic',
            status: 'done',
          }}
          seatId="software_dev"
        />,
      )
      card.unmount()
      const acc = render(
        <PersonaAvatarAccessories accessories={{ hat: 'top_hat', monocle: true }} />,
      )
      acc.unmount()

      expect(document.querySelectorAll('[data-testid="persona-avatar-accessories"]')).toHaveLength(0)
      expect(document.querySelectorAll('[data-testid="as-tool-card"]')).toHaveLength(0)
      expect(errors).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})

