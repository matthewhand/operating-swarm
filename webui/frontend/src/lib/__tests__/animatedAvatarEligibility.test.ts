import { describe, expect, it } from 'vitest'
import { shouldHandlePoke, shouldRenderAnimatedSphere } from '../animatedAvatar/eligibility'

describe('shouldRenderAnimatedSphere', () => {
  it('keeps the sphere available for its own and legacy themes', () => {
    expect(shouldRenderAnimatedSphere({ mode: 'on' })).toBe(true)
    expect(shouldRenderAnimatedSphere({ mode: 'calm' })).toBe(true)
    expect(shouldRenderAnimatedSphere({ mode: 'on', custom: false })).toBe(true)
    expect(shouldRenderAnimatedSphere({ mode: 'on', theme: 'animated' })).toBe(true)
    expect(shouldRenderAnimatedSphere({ mode: 'calm', theme: 'bee' })).toBe(true)
  })

  it('respects Organic/Blobs under default on and calm modes', () => {
    expect(shouldRenderAnimatedSphere({ mode: 'on', theme: 'blobs' })).toBe(false)
    expect(shouldRenderAnimatedSphere({ mode: 'calm', theme: 'blobs' })).toBe(false)
    expect(shouldRenderAnimatedSphere({ mode: 'off', theme: 'blobs' })).toBe(false)
  })

  it('stays off for a custom upload', () => {
    expect(shouldRenderAnimatedSphere({ mode: 'on', custom: true })).toBe(false)
  })

  it('stays off when the control is off', () => {
    expect(shouldRenderAnimatedSphere({ mode: 'off' })).toBe(false)
  })
})

describe('shouldHandlePoke', () => {
  it('takes a standalone host and leaves one nested in a button or rail row', () => {
    const standalone = document.createElement('div')
    expect(shouldHandlePoke(standalone)).toBe(true)

    const button = document.createElement('button')
    const nested = document.createElement('div')
    button.append(nested)
    expect(shouldHandlePoke(nested)).toBe(false)
    expect(shouldHandlePoke(button)).toBe(true)

    const row = document.createElement('a')
    row.className = 'os-agent-row'
    row.href = '/chat?blueprint=codey'
    const face = document.createElement('div')
    row.append(face)
    expect(shouldHandlePoke(face)).toBe(false)
  })
})
