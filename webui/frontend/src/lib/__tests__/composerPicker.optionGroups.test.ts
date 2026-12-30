/**
 * A nested option list is not one kind of thing, and must not read as one.
 *
 * A CLI seat offers resumable conversations AND probed models; the API gateway
 * offers named profiles; a custom blueprint offers blueprints and rigs. Painted
 * as a single flat run, a resume row, a brand row and a profile row are
 * indistinguishable at the moment the operator is choosing — which is exactly
 * the "nested lists mashing CLI/remotes/profiles with API models" complaint.
 *
 * The `tag` is the discriminator, not an id-shape guess: a session is not a
 * model however much its id looks like one, and it is already the axis the pick
 * routes on. The untagged bucket is named per provider kind, so the heading
 * never asserts something false about what the operator is looking at.
 */
import { describe, expect, it } from 'vitest'
import {
  composerOptionGroup,
  type ComposerProviderKind,
} from '../composerPicker'
import type { ModelSearchOption } from '../modelSearch'

const opt = (id: string, tag?: string): ModelSearchOption => ({
  id,
  label: id,
  ...(tag ? { tag } : {}),
})

describe('nested rows are grouped by what they actually are', () => {
  it('a resume is never filed under Models, however much its id looks like one', () => {
    // `o3-mini` reads exactly like an API model id and is not one.
    expect(composerOptionGroup(opt('codex:main', 'session'), 'cli')).toBe('Sessions')
    expect(composerOptionGroup(opt('o3-mini', 'model'), 'cli')).toBe('Models')
  })

  it('the API gateway names its untagged rows Profiles', () => {
    expect(composerOptionGroup(opt('orchestration'), 'api')).toBe('Profiles')
  })

  it('blueprints and rigs are named for what they are', () => {
    expect(composerOptionGroup({ id: 'codey', label: 'Codey', tag: 'blueprint' }, 'blueprint')).toBe(
      'Blueprints',
    )
    expect(composerOptionGroup({ id: 'demo', label: 'demo', tag: 'team' }, 'blueprint')).toBe('Teams')
  })

  it('a remote does not call its agents Profiles', () => {
    // A heading that lies is worse than no heading.
    expect(composerOptionGroup(opt('omb:planner'), 'remote')).toBe('Options')
    expect(composerOptionGroup(opt('worker1'), 'team')).toBe('Options')
  })

  it('the CLI kind never falls through to Profiles — a session is tagged', () => {
    expect(composerOptionGroup(opt('bare'), 'cli')).toBe('Options')
  })

  it('a browser-only WebGPU model is a model like any other', () => {
    expect(composerOptionGroup(opt('webgpu-model', 'model'), 'webgpu')).toBe('Models')
  })

  it('the same option is filed by its tag, not by its id shape', () => {
    // Two rows, opposite buckets, and nothing in either id decides it.
    const asModel: ComposerProviderKind = 'api'
    const asSession: ComposerProviderKind = 'api'
    expect(composerOptionGroup(opt('gpt-4o', 'model'), asModel)).toBe('Models')
    expect(composerOptionGroup(opt('gpt-4o', 'session'), asSession)).toBe('Sessions')
    expect(composerOptionGroup(opt('gpt-4o'), asModel)).toBe('Profiles')
  })
})