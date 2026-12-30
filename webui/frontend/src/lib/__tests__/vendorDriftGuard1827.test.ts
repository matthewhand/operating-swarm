/**
 * #1827 — the drift guard: no module grows a vendor list of its own.
 *
 * Five hand-maintained vendor lists existed and all five drifted, because
 * nothing objected when one was added and the others were not. A behavioural
 * test cannot catch that: a second list changes no single call site's
 * behaviour. So this walks the real TypeScript AST — via the compiler the build
 * already uses, not a regex — and fails on any module-level binding that
 * enumerates vendors.
 *
 * The three clauses below are the three shapes a registry actually took:
 *
 *   1. a list / set / tuple of vendor slugs — ``OPENAI_CHAT_PROVIDERS``,
 *      ``LLM_PROFILE_PROVIDERS``;
 *   2. a slug → slug map — ``PROVIDER_KEYS``, ``PROVIDER_BRANDS``;
 *   3. a list of vendor *records* — ``PROVIDER_PRESETS``, ``PROVIDER_PREFIXES``:
 *      every element is an object naming a vendor under an identity property.
 *
 * What is deliberately **not** a registry, and why the guard says so by shape
 * rather than by module name:
 *
 *   - `lib/providerIcons.tsx`'s `SEAT_GLYPHS` — remote *harness* kinds (`herdr`,
 *     `n8n`, `trueforge`) plus `team`/`cli`/`api`. A harness is not someone who
 *     serves a model, and one of those words (`openwebui`) is also an inference
 *     vendor slug, so only the shape can tell them apart.
 *   - a glyph map (``GLYPHS``, ``BRAND_ICONS``) — an icon key to a *component*.
 *     The values are identifiers, not slugs, and it cannot answer "which vendors
 *     exist" no matter how it is edited.
 *   - `PRESET_DEFAULT_MODELS` — the model each pill pre-fills. Onboarding copy.
 *   - a sentence mentioning two vendors.
 *
 * `ALLOW` is empty by design. A named allowlist is how a drift guard stops
 * being one.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

import { VENDOR_CATALOG_FIXTURE } from './fixtures/vendorCatalog'

const SRC_ROOT = join(import.meta.dirname, '..', '..')

/**
 * Every string the backend catalogue declares: keys, routing aliases, brand
 * aliases and model prefixes. This is the vocabulary a hand-kept list is built
 * from.
 */
const DECLARED = new Set<string>(
  VENDOR_CATALOG_FIXTURE.vendors.flatMap((v) => [v.key, ...v.aliases, ...v.model_prefixes]),
)

/** Below this many members a collection is prose. Three is the smallest hand-kept list. */
const MIN_MEMBERS = 3

/** Property names under which a record states which vendor it is about. */
const IDENTITY_PROPERTIES = new Set(['key', 'id', 'slug', 'vendor', 'provider', 'group'])

export interface Offender {
  file: string
  binding: string
  reason: string
}

function isStringExpression(node: ts.Node): boolean {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

function textOf(node: ts.Node): string {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text
  if (ts.isNumericLiteral(node)) return node.text
  if (ts.isIdentifier(node)) return node.text
  return ''
}

/** String literal leaves, with template-head text. Block body on purpose:
 *  `ts.forEachChild` stops descending once the callback returns truthy. */
function stringLeaves(node: ts.Node, out: Set<string>): Set<string> {
  if (isStringExpression(node)) {
    out.add((node as ts.StringLiteral).text)
    return out
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text) out.add(node.head.text)
    for (const span of node.templateSpans) {
      if (span.literal.text) out.add(span.literal.text)
    }
    return out
  }
  ts.forEachChild(node, (child) => {
    stringLeaves(child, out)
  })
  return out
}

/** Peel `as const`, `satisfies`, parentheses and `<T>x` to the literal itself. */
function unwrap(node: ts.Expression): ts.Expression {
  let current = node
  for (;;) {
    if (
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression
      continue
    }
    return current
  }
}

/** Clause 1: a list / set / tuple whose members are all vendor slugs. */
function isSlugList(raw: ts.Expression): string[] | null {
  const init = unwrap(raw)
  const isSet = (ts as unknown as { isSetExpression?: (n: ts.Node) => boolean }).isSetExpression?.(
    init,
  )
  if (!ts.isArrayLiteralExpression(init) && !isSet) return null
  const elements = ts.isArrayLiteralExpression(init) ? init.elements : []
  if (elements.length < MIN_MEMBERS) return null
  const members = stringLeaves(init, new Set())
  if (members.size < MIN_MEMBERS) return null
  const every = [...members].every((m) => DECLARED.has(m))
  return every ? [...members].sort() : null
}

/** Clause 2: a slug → slug map. A map to *anything else* is not a registry —
 *  an icon-key → component map has identifiers for values and cannot answer
 *  "which vendors exist" however it is edited. */
function isSlugMap(raw: ts.Expression): string[] | null {
  const init = unwrap(raw)
  if (!ts.isObjectLiteralExpression(init)) return null
  const entries: Array<[string, ts.Expression]> = []
  for (const prop of init.properties) {
    if (!ts.isPropertyAssignment(prop)) return null
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? textOf(prop.name) : ''
    if (!key) return null
    // Every value must itself be a slug. A component reference, a number, or a
    // call means this maps something to something that is not a vendor.
    if (!isStringExpression(unwrap(prop.initializer))) return null
    entries.push([key, prop.initializer])
  }
  if (entries.length < MIN_MEMBERS) return null
  const members = new Set<string>(entries.map(([key]) => key))
  for (const [, value] of entries) stringLeaves(value, members)
  const every = [...members].every((m) => DECLARED.has(m))
  return every ? [...members].sort() : null
}

/** Clause 3: a list of vendor *records*. */
function isSlugRecordList(raw: ts.Expression): string[] | null {
  const init = unwrap(raw)
  if (!ts.isArrayLiteralExpression(init)) return null
  const records = init.elements.filter(ts.isObjectLiteralExpression)
  if (records.length < MIN_MEMBERS || records.length !== init.elements.length) return null
  const members = new Set<string>()
  for (const record of records) {
    const named = record.properties.some((prop) => {
      if (!ts.isPropertyAssignment(prop)) return false
      const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? textOf(prop.name) : ''
      if (!IDENTITY_PROPERTIES.has(name)) return false
      const value = textOf(prop.initializer)
      if (!DECLARED.has(value)) return false
      members.add(value)
      return true
    })
    if (!named) return null
  }
  return members.size >= MIN_MEMBERS ? [...members].sort() : null
}

function offenderFor(init: ts.Expression): Offender['reason'] | null {
  const list = isSlugList(init)
  if (list) return `vendor list ${list}`
  const map = isSlugMap(init)
  if (map) return `vendor map ${map}`
  const records = isSlugRecordList(init)
  if (records) return `vendor records ${records}`
  return null
}

function tsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__snapshots__') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...tsFiles(full))
    else if (/\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function offendersInFile(file: string): Offender[] {
  const rel = relative(SRC_ROOT, file).split('\\').join('/')
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.ESNext,
    true,
  )
  const found: Offender[] = []
  for (const statement of source.statements) {
    // Module level only. A registry is a module-level binding; a class field or a
    // function-local dict is a different thing, and scoping the walk that way is
    // also what makes "add a vendor there" a statement about one file.
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      const init = decl.initializer
      if (!init) continue
      const reason = offenderFor(init)
      if (reason) {
        found.push({ file: rel, binding: (decl.name as ts.Identifier).text, reason })
      }
    }
  }
  return found
}

/** Run the three clauses over a source snippet. Exported for the positive control. */
export function offendersInSource(text: string): string[] {
  const source = ts.createSourceFile('probe.ts', text, ts.ScriptTarget.ESNext, true)
  const names: string[] = []
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      const init = decl.initializer
      if (init && offenderFor(init)) names.push((decl.name as ts.Identifier).text)
    }
  }
  return names
}

describe('#1827 vendor drift guard', () => {
  it('no module under src/ declares a second vendor list', () => {
    const offenders = tsFiles(SRC_ROOT).flatMap(offendersInFile)
    expect(offenders).toEqual([])
  })

  it('detects all five shapes the ticket removed', () => {
    // A guard that cannot go red is not a guard. These are the five originals in
    // the shape each one had on origin/main.
    expect(
      offendersInSource("export const OPENAI_CHAT_PROVIDERS = ['openai', 'azure', 'groq', 'ollama']"),
    ).toEqual(['OPENAI_CHAT_PROVIDERS'])
    expect(
      offendersInSource(
        "export const LLM_PROFILE_PROVIDERS = ['openai', 'azure', 'anthropic', 'groq'] as const",
      ),
    ).toEqual(['LLM_PROFILE_PROVIDERS'])
    expect(
      offendersInSource(
        "export const PROVIDER_PRESETS = [{ id: 'openai', label: 'OpenAI' }, { id: 'anthropic' }, { id: 'groq' }]",
      ),
    ).toEqual(['PROVIDER_PRESETS'])
    expect(
      offendersInSource(
        "const PROVIDER_KEYS = { gpt: 'openai', claude: 'anthropic', grok: 'xai' }",
      ),
    ).toEqual(['PROVIDER_KEYS'])
    expect(
      offendersInSource(
        "const PROVIDER_PREFIXES = [{ prefix: 'gpt-', group: 'openai' }, { prefix: 'claude-', group: 'anthropic' }, { prefix: 'grok', group: 'xai' }]",
      ),
    ).toEqual(['PROVIDER_PREFIXES'])
  })

  it('leaves the non-vendor vocabularies and the renderer maps alone', () => {
    // Each of these shares spellings with the vendor catalogue and none is a
    // vendor registry. If the guard flagged them by name instead of by shape, a
    // fourth would slip past, and adding this file to an allowlist would be the
    // only way to keep it quiet.
    const clean = [
      // Remote harness kinds. `openwebui` is both a harness impl and an inference
      // vendor slug, and only the shape separates them.
      "const SEAT_CHROME_KEYS = { hermes: 'hermes', openwebui: 'openwebui', n8n: 'n8n', herdr: 'herdr', trueforge: 'trueforge' }",
      // A glyph map: values are components, so it cannot answer "which vendors".
      "const GLYPHS = { openai: OpenAIIcon, anthropic: AnthropicIcon, groq: GroqIcon }",
      "const BRAND_ICONS = { openai: OpenAIIcon, anthropic: AnthropicIcon, groq: GroqIcon }",
      // Onboarding copy, not vendor identity.
      "const PRESET_DEFAULT_MODELS = { openai: 'gpt-4o', anthropic: 'claude-3-5-sonnet', groq: 'llama-3.3-70b' }",
      // The model-type axis, which shares the `system1` spelling.
      "const TYPE_ALIASES = { system1: 'chat', 'system-1': 'categorizer', llm: 'chat' }",
      // A sentence.
      "const NOTE = 'openai and anthropic are both vendors'",
      // Two members: prose, not a registry.
      "const PAIR = ['openai', 'anthropic']",
    ]
    for (const snippet of clean) {
      expect(offendersInSource(snippet), snippet).toEqual([])
    }
  })
})