/**
 * #1829 — the provider pane's information architecture, as pure derivations.
 *
 * These are the two decisions the pane cannot be allowed to make for itself:
 *
 * 1. **Which group does a row belong to?** The old list was flat, so twenty
 *    connections to six vendors read as twenty unrelated things. The group is
 *    taken from the **profile's own `provider`** (`LlmProfile.owned_by` is the
 *    declared provider on a `config` row — `config_catalog_entries` publishes
 *    `profile["provider"] or infer_vendor(...)`), and only from the **shared
 *    registry** in `providerVendors`, so a label or a brand can never come from
 *    a second list in this file.
 *
 * 2. **What may this record say, and what is merely worth knowing?** The server
 *    refuses a *catalog id* collision (409 `model_id_collision`), a malformed
 *    credential env name (400 `bad_credential_env`) and an illegal model id
 *    prefix (400 `bad_prefix`). It **accepts** two connections sharing one base
 *    URL, because one gateway routinely fronts several credentials, models or
 *    policies. So a shared endpoint is a nonblocking advisory and connection
 *    identity is the catalog id — URL equality is not identity.
 *
 * The grouping cases include the one the flat list got wrong: a vLLM-served
 * `llama-3.1-70b` on a connection configured as `mistral` must group under
 * Mistral, never under a vendor inferred from the model-id text.
 */
import { describe, expect, it } from 'vitest'

import {
  buildLlmProfileUpsert,
  checkBaseUrl,
  checkCredentialEnvName,
  checkModelIdPrefix,
  classifySaveRefusal,
  groupLlmProfilesByVendor,
  missingEndpointNotice,
  profileVendorKey,
  providerRowSearchText,
  qualifiedCatalogId,
  sharedEndpointNotice,
} from '../llmProfiles'
import type { LlmProfile } from '../api'
import { VENDOR_CATALOG_FIXTURE } from '../__tests__/fixtures/vendorCatalog'

function row(overrides: Partial<LlmProfile> & { id: string }): LlmProfile {
  return {
    object: 'llm_profile',
    source: 'config',
    namespace: 'api',
    // `owned_by` is required on the wire row, so it is stated here rather than
    // left to the override — a test helper that can omit a required field is a
    // helper whose fixtures drift from the contract.
    owned_by: 'openai',
    model_type: 'chat',
    ...overrides,
  }
}

describe('#1829 vendor grouping', () => {
  it('groups a row by its declared provider, never by its model id text', () => {
    // The regression the ticket names: `llama-3.1-70b` served by a connection
    // configured as mistral. Prefix inference would say Ollama; the profile's own
    // provider is the fact.
    const rows = [
      row({ id: 'llama-3.1-70b', owned_by: 'mistral', model: 'llama-3.1-70b' }),
      row({ id: 'local-llama', owned_by: 'ollama', model: 'llama-3.1-8b' }),
    ]
    const groups = groupLlmProfilesByVendor(rows, VENDOR_CATALOG_FIXTURE)
    const mistral = groups.find((group) => group.vendorKey === 'mistral')
    expect(mistral?.rows.map((r) => r.id)).toEqual(['llama-3.1-70b'])
    const ollama = groups.find((group) => group.vendorKey === 'ollama')
    expect(ollama?.rows.map((r) => r.id)).toEqual(['local-llama'])
  })

  it('labels a group from the shared registry, never from the slug', () => {
    const groups = groupLlmProfilesByVendor(
      [row({ id: 'a', owned_by: 'mistral' })],
      VENDOR_CATALOG_FIXTURE,
    )
    expect(groups[0].label).toBe('Mistral')
    // The raw slug is still reachable for diagnostics, but it is not the label.
    expect(groups[0].label).not.toBe('mistral')
    expect(groups[0].iconKey).toBe('mistral')
  })

  it('reports one count per group and never double-counts a row', () => {
    const rows = [
      row({ id: 'a', owned_by: 'mistral' }),
      row({ id: 'b', owned_by: 'mistral' }),
      row({ id: 'c', owned_by: 'openai' }),
    ]
    const groups = groupLlmProfilesByVendor(rows, VENDOR_CATALOG_FIXTURE)
    expect(groups.map((g) => [g.vendorKey, g.rows.length])).toEqual([
      ['openai', 1],
      ['mistral', 2],
    ])
    expect(groups.flatMap((g) => g.rows.map((r) => r.id)).sort()).toEqual(['a', 'b', 'c'])
  })

  it('puts a CLI-namespace row under CLI runtimes and a remote row under remote agents', () => {
    const rows = [
      row({ id: 'api-1', owned_by: 'openai' }),
      row({ id: 'claude-sonnet', source: 'cli', namespace: 'cli', owned_by: 'anthropic' }),
      row({ id: 'herdr-1', source: 'remote', namespace: 'remote', owned_by: 'herdr' }),
    ]
    const groups = groupLlmProfilesByVendor(rows, VENDOR_CATALOG_FIXTURE)
    expect(groups.find((g) => g.kind === 'cli')?.label).toBe('CLI runtimes')
    expect(groups.find((g) => g.kind === 'remote')?.label).toBe('Remote agents')
    // A CLI row must not be filed under the Anthropic vendor group: that is the
    // namespace firewall rendered as a heading.
    expect(groups.find((g) => g.vendorKey === 'anthropic')).toBeUndefined()
  })

  it('files a row whose provider nobody declares under its own slug, not a guess', () => {
    const groups = groupLlmProfilesByVendor(
      [row({ id: 'mystery', owned_by: 'not-a-vendor' })],
      VENDOR_CATALOG_FIXTURE,
    )
    // The slug is kept — the operator configured it — but there is no registry
    // label, so the heading says the slug and the pane does not pretend a vendor
    // publishes it.
    const vendor = groups.find((group) => group.vendorKey === 'not-a-vendor')
    expect(vendor?.label).toBe('not-a-vendor')
    expect(vendor?.kind).toBe('vendor')
    // A row with no declared provider at all is the undeclared bucket.
    const none = groupLlmProfilesByVendor(
      [row({ id: 'bare', owned_by: '' })],
      VENDOR_CATALOG_FIXTURE,
    )
    expect(none.find((group) => group.kind === 'other')?.rows.map((r) => r.id)).toEqual(['bare'])
  })

  it('does not re-parent a row when the catalogue arrives', () => {
    // The bug this pins is invisible in a snapshot: keying a group on the
    // catalogue's *canonical* key changes a row's group identity the moment the
    // async vendor fetch resolves, so React unmounts the row's DOM node and
    // mounts a new one in its place. The symptoms are a row that cannot be
    // clicked and a captured reference frozen at its pre-fetch values.
    //
    // So with no catalogue, and then with the real one, every row must land in
    // the same group. Only the label is allowed to change.
    const rows = [row({ id: 'a', owned_by: 'openai' }), row({ id: 'b', owned_by: 'gpt' })]
    const before = groupLlmProfilesByVendor(rows, null).map((g) => g.vendorKey).sort()
    const after = groupLlmProfilesByVendor(rows, VENDOR_CATALOG_FIXTURE)
      .map((g) => g.vendorKey)
      .sort()
    expect(after).toEqual(before)
    // `gpt` is an alias of `openai` in the registry, and it keeps its own group
    // rather than merging — merging is exactly the re-parenting being avoided.
    expect(after).toContain('gpt')
    // The label does improve, in place.
    expect(
      groupLlmProfilesByVendor(rows, VENDOR_CATALOG_FIXTURE).find(
        (g) => g.vendorKey === 'openai',
      )?.label,
    ).toBe('OpenAI')
    expect(
      groupLlmProfilesByVendor(rows, null).find((g) => g.vendorKey === 'openai')?.label,
    ).toBe('openai')
  })

  it('returns no groups for an empty list, and groups with no catalogue at all', () => {
    expect(groupLlmProfilesByVendor([], VENDOR_CATALOG_FIXTURE)).toEqual([])
    // No catalogue still groups — from the rows themselves — and invents no
    // label beyond the slug the operator configured.
    expect(
      groupLlmProfilesByVendor([row({ id: 'a', owned_by: 'openai' })], null).map((g) => [
        g.vendorKey,
        g.label,
      ]),
    ).toEqual([['openai', 'openai']])
  })

  it('exposes the vendor slug of one row for the row-level brand mark', () => {
    expect(profileVendorKey(row({ id: 'a', owned_by: 'anthropic' }), VENDOR_CATALOG_FIXTURE)).toBe(
      'anthropic',
    )
    expect(profileVendorKey(row({ id: 'a', owned_by: '' }), VENDOR_CATALOG_FIXTURE)).toBe('')
  })
})

describe('#1829 base URL validation', () => {
  it('accepts an https endpoint with a host and an optional path', () => {
    expect(checkBaseUrl('https://api.openai.com/v1')).toEqual({ ok: true, normalized: 'https://api.openai.com/v1' })
    expect(checkBaseUrl('http://localhost:11434/v1').ok).toBe(true)
  })

  it('accepts an environment-variable placeholder, which is not a URL', () => {
    // The System1 categorizer path stores `${SYSTEM1_BASE_URL}`; refusing it
    // would make the gate unconfigurable through its own form.
    const verdict = checkBaseUrl('${SYSTEM1_BASE_URL}')
    expect(verdict.ok).toBe(true)
  })

  it('rejects a scheme it cannot reach, and says which', () => {
    const verdict = checkBaseUrl('ftp://example.com/v1')
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toMatch(/http/i)
    expect(checkBaseUrl('api.openai.com').ok).toBe(false)
    expect(checkBaseUrl('https://').ok).toBe(false)
    expect(checkBaseUrl('https://exa mple.com').ok).toBe(false)
  })

  it('treats an empty base URL as absent, not as an error', () => {
    expect(checkBaseUrl('')).toEqual({ ok: true, normalized: '' })
    expect(checkBaseUrl('   ')).toEqual({ ok: true, normalized: '' })
  })
})

describe('#1829 credential env name validation', () => {
  it('names the rule instead of only refusing it', () => {
    expect(checkCredentialEnvName('OPENAI_API_KEY').ok).toBe(true)
    // The server's own `credential_env_name` refuses a lower-case bare name, so
    // the form must too rather than offering a save it knows will 400.
    const bad = checkCredentialEnvName('openai api key')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.reason).toMatch(/uppercase/i)
    expect(checkCredentialEnvName('acme_api_key').ok).toBe(false)
    // `${NAME}` and `${NAME:-fallback}` are the stored forms the server accepts.
    expect(checkCredentialEnvName('${ACME_API_KEY}').ok).toBe(true)
    expect(checkCredentialEnvName('${ACME_API_KEY:-fallback}').ok).toBe(true)
    expect(checkCredentialEnvName('')).toEqual({ ok: true })
  })

  it('refuses a value, not just a name', () => {
    // A pasted secret is the failure this whole field exists to catch, and the
    // server refuses it too (`bad_credential_env`).
    expect(checkCredentialEnvName('sk-proj-abc123').ok).toBe(false)
  })
})

describe('#1817/#1829 a shared endpoint is not a duplicate connection', () => {
  const stored = [
    row({ id: 'openai-main', connection_id: 'openai-main', base_url: 'https://api.openai.com/v1' }),
    row({ id: 'openai-main:gpt-4o', connection_id: 'openai-main', base_url: 'https://api.openai.com/v1' }),
  ]

  it('reports the sibling connections instead of refusing the save', () => {
    const notice = sharedEndpointNotice('https://api.openai.com/v1/', stored, '')
    expect(notice?.connectionIds).toEqual(['openai-main'])
    expect(notice?.blocking).toBe(false)
    // The copy has to state the way out, or the warning is only noise.
    expect(notice?.message).toMatch(/prefix/i)
  })

  it('ignores trailing slashes and host case rather than pretending they differ', () => {
    expect(sharedEndpointNotice('HTTPS://API.OpenAI.com/v1', stored, '')?.connectionIds).toEqual([
      'openai-main',
    ])
  })

  it('does not report a connection as sharing an endpoint with itself when editing', () => {
    expect(sharedEndpointNotice('https://api.openai.com/v1', stored, 'openai-main')).toBeNull()
  })

  it('names the connection, never one of its model rows', () => {
    // `openai-main:gpt-4o` is a *model row* of one connection, not a second
    // connection. Naming it would send the operator to rename an id they cannot
    // change.
    expect(sharedEndpointNotice('https://api.openai.com/v1', stored, '')?.connectionIds).toEqual([
      'openai-main',
    ])
  })

  it('warns about every sibling on the endpoint, not just the first', () => {
    const many = [
      row({ id: 'eu', connection_id: 'eu', base_url: 'https://gw.example/v1' }),
      row({ id: 'us', connection_id: 'us', base_url: 'https://gw.example/v1/' }),
      row({ id: 'ap', connection_id: 'ap', base_url: 'https://gw.example/v1' }),
    ]
    expect(sharedEndpointNotice('https://gw.example/v1', many, '')?.connectionIds).toEqual([
      'eu',
      'us',
      'ap',
    ])
  })

  it('is silent for an endpoint no other connection uses, and for an empty one', () => {
    expect(sharedEndpointNotice('https://api.mistral.ai/v1', stored, '')).toBeNull()
    expect(sharedEndpointNotice('', stored, '')).toBeNull()
  })

  it('lets two distinct connections share one gateway when their ids do not collide', () => {
    // The case the previous refusal got wrong, stated as its own test: one
    // gateway, two connections, distinct prefixes. `llm_connection_policy`
    // publishes `<prefix><model>` as the catalog id and refuses only a
    // *collision*, so this is a valid pair. The advisory fires; nothing is
    // refused, because the two identities here differ.
    const gateway = [
      row({
        id: 'acme-eu',
        connection_id: 'acme-eu',
        base_url: 'https://gw.example/v1',
        prefix: 'acme-eu/',
      }),
    ]
    const candidate = buildLlmProfileUpsert({
      name: 'acme-us',
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://gw.example/v1',
      prefixId: 'acme-us',
    })
    expect(candidate.base_url).toBe('https://gw.example/v1')
    expect(candidate.prefix_id).toBe('acme-us')
    const notice = sharedEndpointNotice(candidate.base_url, gateway, '')
    expect(notice?.connectionIds).toEqual(['acme-eu'])
    expect(notice?.blocking).toBe(false)
    // The property that makes the pair legal: different catalog ids, not
    // different endpoints.
    expect(qualifiedCatalogId('acme-eu', 'gpt-4o')).toBe('acme-eu/gpt-4o')
    expect(qualifiedCatalogId('acme-us', 'gpt-4o')).toBe('acme-us/gpt-4o')
  })
})

describe('#1817 a server refusal is routed to the field that fixes it', () => {
  it('separates the one 409 identity collision from the field refusals', () => {
    // The server owns both, and they recover differently: a field refusal is
    // fixed on that field, and a collision is fixed by changing the namespace,
    // which lives in a disclosure the caller has to open.
    const collision = classifySaveRefusal({
      status: 409,
      message: "'gpt-4o' is already claimed by profile 'other'.",
      body: { code: 'model_id_collision' },
    })
    expect(collision.kind).toBe('collision')

    for (const code of ['bad_credential_env', 'bad_prefix', 'model_not_allowed'] as const) {
      const refusal = classifySaveRefusal({
        status: 400,
        message: `refused: ${code}`,
        body: { code },
      })
      expect(refusal.kind).toBe('field')
      if (refusal.kind === 'field') expect(refusal.code).toBe(code)
    }
  })

  it('keeps the server sentence and does not invent one', () => {
    const refusal = classifySaveRefusal({
      status: 409,
      message: "'gpt-4o' is already claimed by profile 'other'.",
      body: { code: 'model_id_collision' },
    })
    expect(refusal.message).toMatch(/already claimed by profile 'other'/)
    // An unrecognised failure still reaches the operator with its status, so a
    // transport problem is not dressed up as a record problem.
    const other = classifySaveRefusal({ status: 503, message: 'Service unavailable' })
    expect(other.kind).toBe('other')
    if (other.kind === 'other') expect(other.status).toBe(503)
    expect(other.message).toMatch(/Service unavailable/)
  })
})

describe('#1818 an empty endpoint only inherits one that exists', () => {
  it('is silent when the catalogue publishes an endpoint for the vendor', () => {
    // OpenAI declares `default_base_url`, so leaving the field empty really does
    // inherit something and there is nothing to warn about.
    expect(missingEndpointNotice('openai', VENDOR_CATALOG_FIXTURE, '')).toBeNull()
    expect(missingEndpointNotice('mistral', VENDOR_CATALOG_FIXTURE, '')).toBeNull()
  })

  it('is silent once an endpoint is typed, or stored as an env placeholder', () => {
    expect(missingEndpointNotice('nowhere', VENDOR_CATALOG_FIXTURE, 'https://x.example/v1')).toBeNull()
    // The System1 gate stores its endpoint this way; it is not empty.
    expect(missingEndpointNotice('system1', VENDOR_CATALOG_FIXTURE, '${SYSTEM1_BASE_URL}')).toBeNull()
  })

  it('says so, by vendor name, when the catalogue publishes none', () => {
    // The gap: the old hint claimed a documented endpoint unconditionally. A
    // vendor the catalogue does not publish one for has none to inherit, and
    // `resolve` then publishes the record with `base_url: None`.
    const notice = missingEndpointNotice('nowhere', VENDOR_CATALOG_FIXTURE, '')
    expect(notice).toMatch(/does not publish one/)
    expect(notice).toMatch(/https:\/\//)
    // It states the uncertainty instead of asserting the record cannot work.
    expect(notice).toMatch(/client library supplies its own default/)
  })

  it('says the same about a vendor the catalogue publishes without an endpoint', () => {
    const catalog = {
      ...VENDOR_CATALOG_FIXTURE,
      vendors: VENDOR_CATALOG_FIXTURE.vendors.map((vendor) =>
        vendor.key === 'openai' ? { ...vendor, default_base_url: '' } : vendor,
      ),
    }
    expect(missingEndpointNotice('openai', catalog, '')).toMatch(/OpenAI does not publish one/)
  })

  it('stays silent when there is no catalogue answer at all', () => {
    // `VendorCatalogProvider` hands out an empty catalogue while the query is in
    // flight and when the read failed. "No vendors" and "no answer yet" are the
    // same value, so claiming a vendor publishes no endpoint from it would warn
    // on the first paint of every form.
    expect(missingEndpointNotice('openai', null, '')).toBeNull()
    expect(missingEndpointNotice('openai', undefined, '')).toBeNull()
    expect(
      missingEndpointNotice('openai', { ...VENDOR_CATALOG_FIXTURE, vendors: [] }, ''),
    ).toBeNull()
  })
})

describe('#1817 model-id prefix rules, mirrored from the server owner', () => {
  it('accepts a literal label', () => {
    expect(checkModelIdPrefix('acme')).toEqual({ ok: true })
    expect(checkModelIdPrefix('staging-eu')).toEqual({ ok: true })
    expect(checkModelIdPrefix('')).toEqual({ ok: true })
  })

  it('strips the slashes the server strips, so it never refuses a save the server accepts', () => {
    // `llm_connection_policy.normalize_prefix` does
    // `raw.strip().strip("/").strip()` and only then applies its character rule,
    // so a pasted `/acme/` is the label `acme`. Refusing it here would be the
    // same class of bug as refusing a shared gateway: a client-side rule
    // stricter than the owner's.
    expect(checkModelIdPrefix('/acme')).toEqual({ ok: true })
    expect(checkModelIdPrefix('acme/')).toEqual({ ok: true })
    // A space *inside* a label is legal on the server, so it is legal here.
    expect(checkModelIdPrefix('acme me').ok).toBe(true)
  })

  it('refuses an environment template, because a label is not a value', () => {
    // The server refuses `${...}` with `bad_prefix`; the form must not offer a
    // save it knows will 400.
    const verdict = checkModelIdPrefix('${ACME_PREFIX}')
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toMatch(/environment variable/i)
  })

  it('refuses a prefix that would merge into the model id, or carry a character the id cannot', () => {
    // The first character must be alphanumeric, so `-acme` would render as
    // `-acme/gpt-4o` and read as part of the model id.
    expect(checkModelIdPrefix('-acme').ok).toBe(false)
    expect(checkModelIdPrefix('acme#one').ok).toBe(false)
  })

  it('refuses a prefix longer than the server allows, and names the number', () => {
    const verdict = checkModelIdPrefix('a'.repeat(65))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toMatch(/64/)
    expect(checkModelIdPrefix('a'.repeat(64))).toEqual({ ok: true })
  })
})

describe('#1829 content search over the profile list', () => {
  const rows = [
    row({ id: 'openai-main', owned_by: 'openai', model: 'gpt-4o', base_url: 'https://api.openai.com/v1' }),
    row({ id: 'mistral-large', owned_by: 'mistral', model: 'mistral-large-latest' }),
  ]

  it('matches the id, the model id, the base URL and the vendor label', () => {
    expect(providerRowSearchText(rows[0], VENDOR_CATALOG_FIXTURE)).toMatch(/mistral|openai/i)
    expect(rows.filter((r) => providerRowSearchText(r, VENDOR_CATALOG_FIXTURE).includes('gpt-4o'))).toEqual([
      rows[0],
    ])
    expect(
      rows.filter((r) => providerRowSearchText(r, VENDOR_CATALOG_FIXTURE).includes('api.openai.com')),
    ).toEqual([rows[0]])
  })

  it('lowercases so matching is case-insensitive, and adds nothing of its own', () => {
    expect(providerRowSearchText(rows[1], VENDOR_CATALOG_FIXTURE)).toMatch(/mistral/)
    expect(providerRowSearchText(rows[1], VENDOR_CATALOG_FIXTURE)).not.toMatch(/zzz/)
    // The vendor label is searchable in its own capitalisation, which is what
    // makes typing "Mistral" find the row.
    expect(rows.filter((r) => providerRowSearchText(r, VENDOR_CATALOG_FIXTURE).includes('mistral'))).toEqual([
      rows[1],
    ])
  })
})