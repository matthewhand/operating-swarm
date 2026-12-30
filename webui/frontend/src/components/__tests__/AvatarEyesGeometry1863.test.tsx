/**
 * One arrangement, two renderings.
 *
 * The working/waiting indicator draws twice — as an HTML overlay on the faces
 * that are CSS gradients or platform glyphs, and as an SVG group inside the
 * blob face — and both read the single placement table in `lib/avatarTheme`.
 * Sharing the table is supposed to be the guarantee that they agree. It is
 * only half a guarantee, because the SVG rendering consumes the table as
 * `cx`/`cy` (the dot's own centre) while the HTML rendering consumes it as
 * `left`/`top` (the dot's top-left corner) and has to re-centre it in CSS.
 *
 * That re-centring is the seam, and it was declared in two places instead of
 * one: the keyframes that move a dot carried their own `translate(-50%, …)`,
 * and the base rule carried none. So a style whose motion lives on the
 * *container* rather than on the dot — the spiral — had nothing left to centre
 * it, and every spiral dot sat one radius down and to the right of where the
 * table says it should be. The SVG face got the ring; the HTML face got a
 * smaller, off-centre ring shifted into the corner, and under reduced motion
 * the two faces disagreed permanently.
 *
 * What is asserted is arithmetic on the numbers the component emits plus the
 * centring the stylesheet declares. jsdom runs no keyframes and computes no
 * layout, so this reads the one input that decides the answer - the base
 * rule's `transform` - and treats its absence as "no centring", which is what
 * a browser does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import { AgentAvatarEyes, AgentAvatarEyeGroup } from '../AgentAvatarEyes'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
  saveAvatarMotionPreference,
} from '../../lib/motionPreference'
import {
  EYE_ANIMATION_PLACEMENT,
  EYE_ANIMATION_STYLES,
  EYE_FACE_UNITS,
  type EyeAnimationStyle,
} from '../../lib/avatarTheme'

const CSS_PATH = path.resolve(__dirname, '../../index.css')
const CSS = fs.readFileSync(CSS_PATH, 'utf-8')

/** 100/40: a face-box coordinate expressed as a percentage of the box. */
const UNIT_PCT = 100 / EYE_FACE_UNITS
const FACE_CENTRE = EYE_FACE_UNITS / 2

/** The declarations of the first rule whose selector list contains `selector`. */
function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(selector)
  expect(at, `missing rule for ${selector}`).toBeGreaterThan(-1)
  const open = css.indexOf('{', at)
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

const BASE_DOT_SELECTOR = '.os-avatar-eyes--html > .os-avatar-eyes__dot'

/**
 * The centring the base dot rule declares, in percent of the dot's own size.
 *
 * A missing `transform` reads as `[0, 0]`, which is the point: that is what
 * the browser applies, and it is what made the spiral land off-centre.
 */
function baseCentringPercent(css: string): { x: number; y: number } {
  const body = ruleBody(css, BASE_DOT_SELECTOR)
  const match = body.match(/transform:\s*translate\(\s*(-?[\d.]+)%\s*,\s*(-?[\d.]+)%\s*\)/)
  if (!match) return { x: 0, y: 0 }
  return { x: Number(match[1]), y: Number(match[2]) }
}

/**
 * Where each HTML dot's centre lands, in the same face-box units the table
 * uses. `left`/`top` put the dot's top-left corner on the coordinate, so the
 * centre is half the dot's width further along each axis, and only equals the
 * coordinate once the base rule's centring translate pulls it back.
 */
function htmlDotCentres(css: string, container: HTMLElement): { x: number; y: number }[] {
  const centring = baseCentringPercent(css)
  return [...container.querySelectorAll<HTMLElement>(`.${'os-avatar-eyes--html'} > .os-avatar-eyes__dot`)].map(
    (dot) => {
      const left = Number.parseFloat(dot.style.getPropertyValue('--os-eye-x'))
      const top = Number.parseFloat(dot.style.getPropertyValue('--os-eye-y'))
      const size = Number.parseFloat(dot.style.getPropertyValue('--os-eye-size'))
      expect(Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(size)).toBe(true)
      return {
        x: (left + size / 2 + (centring.x / 100) * size) / UNIT_PCT,
        y: (top + size / 2 + (centring.y / 100) * size) / UNIT_PCT,
      }
    },
  )
}

/** Where the SVG rendering puts each dot's centre, in face-box units. */
function svgDotCentres(container: HTMLElement): { x: number; y: number }[] {
  return [...container.querySelectorAll('circle')].map((dot) => ({
    x: Number(dot.getAttribute('cx')),
    y: Number(dot.getAttribute('cy')),
  }))
}

function renderHtml(style: EyeAnimationStyle, agentId = 'codey') {
  return render(<AgentAvatarEyes style={style} agentId={agentId} />)
}

function renderSvg(style: EyeAnimationStyle, agentId = 'codey') {
  return render(
    <svg viewBox="0 0 40 40">
      <AgentAvatarEyeGroup style={style} agentId={agentId} />
    </svg>,
  )
}

function setReducedMotion(on: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: on && query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

const originalMatchMedia = window.matchMedia

afterEach(() => {
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('the base dot rule centres every dot on its own coordinate', () => {
  it('declares a translate that re-centres on both axes', () => {
    const centring = baseCentringPercent(CSS)
    expect(centring.x, 'the base rule must shift a dot left by half its width').toBe(-50)
    expect(centring.y, 'the base rule must shift a dot up by half its height').toBe(-50)
  })

  it.each(EYE_ANIMATION_STYLES)(
    'puts the %s dots on exactly the table coordinates in the HTML rendering',
    (style) => {
      const view = renderHtml(style as EyeAnimationStyle)
      const expected = EYE_ANIMATION_PLACEMENT[style as EyeAnimationStyle]
      const actual = htmlDotCentres(CSS, view.container)
      expect(actual).toHaveLength(expected.length)
      expected.forEach((dot, index) => {
        expect(actual[index].x, `${style} dot ${index} x`).toBeCloseTo(dot.cx, 5)
        expect(actual[index].y, `${style} dot ${index} y`).toBeCloseTo(dot.cy, 5)
      })
    },
  )
})

describe('the two renderings cannot drift apart', () => {
  it.each(EYE_ANIMATION_STYLES)(
    'gives the %s style the same centre in HTML and in SVG',
    (style) => {
      const html = renderHtml(style as EyeAnimationStyle)
      const svg = renderSvg(style as EyeAnimationStyle)
      const htmlCentres = htmlDotCentres(CSS, html.container)
      // The SVG rendering reads the table directly, so it is the reference.
      const svgCentres = svgDotCentres(svg.container)
      expect(htmlCentres).toHaveLength(svgCentres.length)
      htmlCentres.forEach((centre, index) => {
        expect(centre.x, `${style} dot ${index} x`).toBeCloseTo(svgCentres[index].x, 5)
        expect(centre.y, `${style} dot ${index} y`).toBeCloseTo(svgCentres[index].y, 5)
      })
    },
  )

  it('gives the same centre in both renderings when the motion is suppressed', () => {
    // Reduced motion is the static fallback, and it is the only state that is
    // on screen indefinitely - a face whose dots move to one place when the
    // operator asks for less motion is worse than one that never moved them.
    setReducedMotion(true)
    // The unset preference is always, which does not suppress motion. This
    // case is the explicit system choice, the static fallback the centres
    // below are measuring.
    saveAvatarMotionPreference('system')
    const html = renderHtml('spiral')
    const svg = renderSvg('spiral')
    expect(html.container.querySelector('[data-testid="avatar-waiting-dots"]')).toHaveAttribute(
      'data-eye-motion',
      'reduced',
    )
    expect(svg.container.querySelector('[data-testid="avatar-waiting-dots"]')).toHaveAttribute(
      'data-eye-motion',
      'reduced',
    )
    const htmlCentres = htmlDotCentres(CSS, html.container)
    const svgCentres = svgDotCentres(svg.container)
    expect(htmlCentres).toHaveLength(svgCentres.length)
    htmlCentres.forEach((centre, index) => {
      expect(centre.x, `spiral dot ${index} x under reduced motion`).toBeCloseTo(
        svgCentres[index].x,
        5,
      )
      expect(centre.y, `spiral dot ${index} y under reduced motion`).toBeCloseTo(
        svgCentres[index].y,
        5,
      )
    })
  })
})

describe('the spiral is a ring about the face centre in every rendering', () => {
  beforeEach(() => setReducedMotion(false))

  it.each([
    ['HTML', 'html'] as const,
    ['SVG', 'svg'] as const,
  ])('spaces the %s dots equidistant from the centre', (_name, rendering) => {
    const view = rendering === 'html' ? renderHtml('spiral') : renderSvg('spiral')
    const centres =
      rendering === 'html' ? htmlDotCentres(CSS, view.container) : svgDotCentres(view.container)
    const radii = centres.map(({ x, y }) => Math.hypot(x - FACE_CENTRE, y - FACE_CENTRE))
    expect(radii).toHaveLength(3)
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(0.01)
    // …and the ring is centred on the face, not merely equilateral. An off-centre
    // ring is still equilateral, which is why the equal-radii check alone is
    // not enough to catch this.
    const meanX = centres.reduce((sum, { x }) => sum + x, 0) / centres.length
    const meanY = centres.reduce((sum, { y }) => sum + y, 0) / centres.length
    expect(meanX).toBeCloseTo(FACE_CENTRE, 5)
    expect(meanY).toBeCloseTo(FACE_CENTRE, 5)
  })
})

describe('no animation style can quietly drop the centring', () => {
  it('keeps a -50% axis centring in every HTML dot keyframe that moves one', () => {
    // A keyframe that animates `transform` replaces the base rule's transform
    // wholesale, so every such keyframe has to carry the centring forward
    // itself. This is the assertion that keeps a fourth style from arriving
    // half-centred.
    const keyframes = [...CSS.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?)\n\}/g)].map(
      (match) => ({ name: match[1], body: match[2] }),
    )
    const dotKeyframes = keyframes.filter((frame) => frame.name.startsWith('os-avatar-eye-'))
    expect(dotKeyframes.length, 'the eye styles must declare their own keyframes').toBeGreaterThan(0)
    for (const { name, body } of dotKeyframes) {
      const transforms = [...body.matchAll(/transform:\s*([^;}]+)/g)].map(([, value]) => value)
      for (const value of transforms) {
        const htmlCentring = /translate\(\s*-50%\s*,\s*-?[\d.]+%\s*\)/.test(value)
        const svgOnly = value.startsWith('scale(') || value.startsWith('rotate(')
        expect(
          htmlCentring || svgOnly,
          `@keyframes ${name} sets transform: ${value} with no -50% axis centring, so an ` +
            'HTML dot would jump half its own size off its coordinate',
        ).toBe(true)
      }
    }
  })
})

describe('the dot ink is a token, not a literal doing the work', () => {
  it('declares --os-avatar-eye-ink in index.css', () => {
    const declared = /^\s*--os-avatar-eye-ink\s*:/m.test(CSS)
    expect(
      declared,
      '--os-avatar-eye-ink is only ever a var() fallback, so the literal is what renders',
    ).toBe(true)
  })
})
