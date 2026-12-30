/**
 * Effort is a routing DIMENSION, and its UI home is agent config now that the
 * composer control is provider-only.
 *
 * Which efforts a seat can bind is therefore a shared fact rather than a
 * component's private guess: `effortBindingForSeat` derives it from the same
 * discovered model ids the routing chip reads, so the config control and the
 * chip cannot disagree about what exists.
 */
import { describe, expect, it } from 'vitest'
import { composeModelId, effortBindingForSeat, effortRouteChange } from '../routingPath'

describe('effortBindingForSeat (REQ-866)', () => {
  const MODELS = [
    'gemini-3.8-flash-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'claude-sonnet-4-6',
  ]

  it('offers the efforts discovered for the bound family, low → high', () => {
    const binding = effortBindingForSeat(MODELS, 'gemini-3.8-flash-medium')
    expect(binding).toEqual({
      modelBase: 'gemini-3.8-flash',
      effort: 'medium',
      variants: ['low', 'medium', 'high'],
    })
  })

  it('reads the effort off the bound model id', () => {
    expect(effortBindingForSeat(MODELS, 'gemini-3.8-flash-high')?.effort).toBe('high')
  })

  it('prefers the effort the operator already remembered', () => {
    // The remembered effort is what the routing chip re-feeds; it wins over the
    // id's own suffix so the config control and the chip report one answer.
    expect(effortBindingForSeat(MODELS, 'gemini-3.8-flash-medium', 'high')?.effort).toBe('high')
  })

  it('falls back to the family default when the remembered effort does not exist', () => {
    // `low` is not discovered on this seat, so it must not be offered.
    expect(effortBindingForSeat(['gemini-3.8-flash-medium', 'gemini-3.8-flash-high'], '', 'low')).toEqual(
      { modelBase: 'gemini-3.8-flash', effort: 'medium', variants: ['medium', 'high'] },
    )
  })

  it('binds the family the seat actually has, not the first one listed', () => {
    const binding = effortBindingForSeat(
      ['gemini-3.8-flash-low', 'claude-sonnet-4-6-high', 'claude-sonnet-4-6-medium'],
      'claude-sonnet-4-6-medium',
    )
    expect(binding).toEqual({
      modelBase: 'claude-sonnet-4-6',
      effort: 'medium',
      variants: ['medium', 'high'],
    })
  })

  it('has nothing to offer when no model carries an effort suffix', () => {
    expect(effortBindingForSeat(['claude-sonnet-4-6', 'grok-4.6'], 'claude-sonnet-4-6')).toBeNull()
  })

  it('has nothing to offer when the seat exposes no models at all', () => {
    expect(effortBindingForSeat([], 'gemini-3.8-flash-high')).toBeNull()
  })

  it('composes back to the sibling model id the binding persists', () => {
    // The round trip the binding depends on: base + effort is the id the seat
    // routes with, so an effort pick is a model pick on the same family.
    const binding = effortBindingForSeat(MODELS, 'gemini-3.8-flash-medium')
    expect(composeModelId(binding!.modelBase, 'high')).toBe('gemini-3.8-flash-high')
    expect(MODELS).toContain(composeModelId(binding!.modelBase, binding!.effort!))
  })
})

describe('effortRouteChange (REQ-866 — one binding path)', () => {
  const MODELS = ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high']

  it('is the same `changed: \'effort\'` change a routing variant pick emits', () => {
    // The config control must not invent a second change shape. If this drifts
    // from what the chip emits, the two surfaces stop writing one binding.
    const binding = effortBindingForSeat(MODELS, 'gemini-3.8-flash-medium')!
    expect(effortRouteChange({ agent: 'grok', binding, effort: 'high', boundModel: 'gemini-3.8-flash-medium' })).toEqual(
      {
        changed: 'effort',
        agent: 'grok',
        model: 'gemini-3.8-flash-high',
        modelBase: 'gemini-3.8-flash',
        effort: 'high',
        previous: {
          agent: 'grok',
          model: 'gemini-3.8-flash-medium',
          modelBase: 'gemini-3.8-flash',
          effort: 'medium',
        },
      },
    )
  })

  it('routes on a discovered variant, never an invented id', () => {
    const binding = effortBindingForSeat(MODELS, 'gemini-3.8-flash-medium')!
    const change = effortRouteChange({
      agent: 'grok',
      binding,
      effort: 'low',
      boundModel: 'gemini-3.8-flash-medium',
    })
    expect(MODELS).toContain(change.model)
  })

  it('reports the previous effort as the remembered one when no model is bound yet', () => {
    const binding = effortBindingForSeat(MODELS, '', 'medium')!
    const change = effortRouteChange({ agent: 'grok', binding, effort: 'high', boundModel: '' })
    expect(change.previous.effort).toBe('medium')
    expect(change.model).toBe('gemini-3.8-flash-high')
  })
})