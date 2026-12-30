/** #856 slice B — settings kernel (moved verbatim from SettingsSheet.tsx). */
import type { DefinitionKind } from '../../lib/definitionExplain'
import type { SettingsSurface } from './surfaceMode'

export const OPEN_SETTINGS_EVENT = 'swarm:open-settings'

/**
 * #1832 — the settings nav is a registry, not 350 lines of hand-written JSX.
 *
 * There were four places a settings section's name and its searchable words
 * lived, and they had already drifted apart before this file was rewritten:
 *
 *   1. the `matchSearch('id', 'Label', [...])` calls in `SettingsSheet.tsx`
 *      (24 rows, each restating its own keyword array inline);
 *   2. `SETTINGS_SEARCH_CONTENT` in this file, a second copy of the same words;
 *   3. `SETTINGS_SECTION_NAMES` in `SearchPalette.tsx`, a third copy of the
 *      labels — which had *already* forked from the nav, calling the profiles
 *      row "LLM profiles" where the nav said "Show LLM profiles" and "Image gen"
 *      where the nav said "Image generation";
 *   4. the `SettingsSection` union, hand-maintained alongside
 *      `SETTINGS_SECTIONS`, which is hand-maintained alongside all of it.
 *
 * So `SETTINGS_NAV` below is now the only place a section is declared, and
 * `SettingsSection` is *derived* from it. Adding a section is one edit: a new
 * row here, plus the pane it selects, which `SettingsSheet.tsx` binds through a
 * `Record<SettingsSection, …>` so `tsc` refuses a nav row with no pane.
 *
 * Two things this file deliberately does NOT decide, because they are not the
 * registry's business:
 *
 *   - **Labels.** The registry *holds* the label but does not *choose* it; #1829
 *     renamed three rows ("Connection overview", "Model providers", "Remote
 *     agents") and, because the label and the `SettingsSection` union are derived
 *     from this one list, each of those was a one-line change here rather than a
 *     four-file edit. The section **ids** were deliberately left alone, which is
 *     what keeps every existing `?settings=<id>` deep link resolving.
 *   - **Audience.** Now decided, and it lives here. #1882 asked for every setting
 *     marked every-user or operator so a "simple" view could filter on it, and it
 *     said the classification "is a property of the setting, declared where it is
 *     defined, so it cannot drift between surfaces". The marker is the
 *     {@link SettingAudience} on each row below, it is **required** rather than
 *     optional, so `tsc` refuses a nav row that has not been classified, and the
 *     inventory that produced the split is
 *     `docs/project/settings-audience-inventory.md` — one row per section, with
 *     the question from #1882 that decided it, so the operator bucket is reviewable
 *     rather than asserted.
 *
 *     What is deliberately NOT here yet is the toggle. #1882's own words: the
 *     filter "must not be per-browser-only, or the inspection is meaningless the
 *     moment you switch machines", and the one owner that can hold it is the shared
 *     Django `UserPreference` record behind `lib/userPrefs.ts` — a file another lane
 *     is editing for an unrelated preference. Shipping a second store to avoid
 *     waiting for it would be the exact fork #1882 rules out ("a fork means two
 *     code paths that drift"). So the taxonomy lands first and the view consumes
 *     it when it lands.
 */

/**
 * Which audience a settings section belongs to. Two buckets, not three.
 *
 * #1882: "Classify every setting as **every-user** or **operator** (admin). Two
 * buckets, and only two — a three-way split ('basic / advanced / expert') is how
 * settings pages become unnavigable." The questions, in the order the ticket puts
 * them:
 *
 *  1. Can this break the product for someone else on the box? Seat wiring,
 *     provider credentials, rate limits, the exposed hostname → `operator`.
 *  2. Does it change what the product does for everyone? Model routing, system
 *     behaviour, memory retention → `operator`.
 *  3. Is it about how *this person* likes their own experience? Theme, density,
 *     composer/rail layout, their own notes → `every-user`.
 *
 * #1882 also warned that this "must never be described as permissions". It is a
 * view filter: it hides rows from a simple-mode screen and stops nobody who knows
 * a URL.
 */
export type SettingAudience = 'every-user' | 'operator'

/** The audience a simple-mode screen would offer, and what everything else hides. */
export const SETTING_AUDIENCE_VALUES: readonly SettingAudience[] = ['every-user', 'operator']

/**
 * The nav's four top-level groups, in the order an operator configures a system.
 *
 * #1820 replaced the previous six with these four. Nothing about the mechanism
 * moved: group membership was already the `category` field on a nav row, and
 * `SETTINGS_NAV_GROUPS` already derived the rail from it, so this is a change to
 * a declaration rather than to a system. The old shape had two defects the
 * declaration itself made visible, and both are now unrepresentable:
 *
 *   - `backend-audit` and `operator-activity` sat under "Models & Runtimes".
 *     Both are diagnostic feeds — one reads server backend records, the other
 *     lists operator activity and toggles its visibility —
 *     and neither configures a model. The heading was rendered above the pane as
 *     well as in the rail (`SettingsSheet.tsx` prints `category.title` in the
 *     pane header), so the claim reached the operator from two directions.
 *   - `experimental` was BOTH a category id and a section id, over exactly one
 *     section: a heading wearing one row's clothes, in a namespace where the two
 *     meanings of the same string were kept apart only by everyone remembering.
 *     Advanced now holds the experiment flags beside the audits, which is where
 *     an operator looks for "not on by default".
 *
 * A category id and a section id are separate namespaces, so nothing reads a
 * category where a section is meant — a property this list no longer happens to
 * need, and which the regression test pins rather than the comment.
 */
export const SETTINGS_NAV_CATEGORIES = [
  { id: 'operator', title: 'Operator', caption: 'Personalize the workspace and appearance.' },
  { id: 'seats', title: 'Models & seats', caption: 'Connect providers, agents and runtimes.' },
  { id: 'host', title: 'Host & tools', caption: 'Set up tools, automation and storage.' },
  { id: 'advanced', title: 'Advanced', caption: 'Inspect activity and experimental controls.' },
] as const

export type SettingsNavCategoryId = (typeof SETTINGS_NAV_CATEGORIES)[number]['id']

/**
 * The upper bound on one section's keyword list.
 *
 * Keyword arrays are the obvious place for a settings search to rot into a
 * dumping ground: adding a word can only ever make search find more, so nothing
 * pushes back. The reference implementation this registry replaces carried 63
 * hand-curated keywords on a single tab. A curated set plus the section id, the
 * legacy ids and the obvious synonyms finds everything real; past this many the
 * list is noise and the fix is a better keyword, not a longer list.
 */
export const MAX_KEYWORDS_PER_SECTION = 32

/**
 * One settings section, as the nav knows it.
 *
 * `Id` is a type parameter so `SettingsSection` can be derived from the literal
 * below while this interface is what that literal is checked against — the
 * registry type-checks against its own definition without a hand-written union
 * to drift from it.
 */
export interface SettingsNavItem<Id extends string = string> {
  readonly id: Id
  /** What an operator would say out loud. Never the id. */
  readonly label: string
  readonly category: SettingsNavCategoryId
  /**
   * #1882 — every-user or operator, decided in the inventory that
   * `docs/project/settings-audience-inventory.md` records. Required, not optional:
   * a nav row added without one is a `tsc` error rather than a section that
   * silently inherits a default and therefore drifts from the reviewed split.
   */
  readonly audience: SettingAudience
  readonly description?: string
  /**
   * The visible names of the controls this section renders, plus synonyms and
   * the id the code calls it. Search covers the *nav* and nothing else: it
   * filters which sections are offered, it is not a full-text search of pane
   * contents.
   */
  readonly keywords: readonly string[]
}

/**
 * The one declaration of every settings section, in nav order.
 *
 * The keywords are the union of what the old `SETTINGS_SEARCH_CONTENT` index
 * and the old inline nav arrays each searched, so the searchable corpus is
 * preserved exactly rather than narrowed by a refactor. (It was already
 * redundant: the inline arrays were a subset of the content index in 23 of 24
 * sections, and the only three words the content index was missing belonged to
 * `experimental`.)
 */
const SETTINGS_NAV_SPEC = [
  {
    id: 'workspace',
    audience: 'every-user',
    label: 'Workspace controls',
    category: 'operator',
    description: 'Plugins, routines, groups and connections.',
    keywords: ['workspace', 'plugins', 'routines', 'calendar', 'groups', 'hostname', 'endpoint', 'remote'],
  },
  {
    id: 'general',
    audience: 'operator',
    label: 'General',
    description: 'Theme, streaming and notifications.',
    category: 'operator',
    keywords: [
      'theme', 'dark', 'light', 'streaming', 'notifications', 'toast', 'auto-expire', 'expire',
      'Show theme control in top bar'
    ],
  },
  {
    id: 'aesthetics',
    audience: 'every-user',
    label: 'Aesthetics',
    description: 'Bubble, rail and composer appearance.',
    category: 'operator',
    keywords: [
      'bubble', 'theme', 'bubbles', 'labels', 'buttons', 'visuals', 'style', 'appearance',
      'Bubble theme', 'Action-row button labels', 'mobile', 'tablet', 'desktop', 'viewport',
      'responsive'
    ],
  },
  {
    id: 'about-me',
    audience: 'every-user',
    label: 'About me',
    description: 'Your name, timezone and agent notes.',
    category: 'operator',
    keywords: [
      'about me', 'about', 'operator', 'profile', 'name', 'timezone', 'notes',
      'What should agents know about you', 'Display name', 'Timezone'
    ],
  },
  {
    id: 'rail',
    audience: 'every-user',
    label: 'Rail',
    description: 'Avatar order and completion behavior.',
    category: 'operator',
    keywords: [
      'avatar', 'order', 'bump', 'Bump completed agents to top', 'Bump scope'
    ],
  },
  {
    id: 'hostname',
    audience: 'operator',
    label: 'Hostname',
    description: 'Override the host displayed by this browser.',
    category: 'operator',
    keywords: [
      'network', 'ip', 'domain', 'host', 'override', 'Location', 'Use system'
    ],
  },
  // #1820 — the OWUI staging split: connection and endpoint configuration
  //      first, because a model is not pickable until something can reach one.
  // #1829 — renamed "Providers" → "Connection overview". Two adjacent rows in this
  //      group were both "providers" in substance: this hub, which *counts* every
  //      configured backend, and `llm-profiles`, which is the API provider CRUD
  //      list. "Providers" on both is the label collision the ticket names; the
  //      hub's job is an index, so that is what it now says.
  {
    id: 'providers',
    audience: 'operator',
    label: 'Connection overview',
    description: 'See API, CLI and remote backend status.',
    category: 'seats',
    keywords: [
      'providers', 'provider', 'overview', 'backend', 'api profiles', 'cli runtimes', 'system1',
      'categorizer', 'gate', 'filter-in', 'filter-out', 'connection overview',
      'Connect a model provider', 'Add a gate model', 'Add a CLI agent',
      'Link a remote agent', 'Define a blueprint'
    ],
  },
  // #1830 — the per-row Remove and its confirmation. A control that is not
  //      in the index cannot be found by searching for its own label.
  // #1745 — System1 is a model type in this pane, not a hidden custom URL.
  // #1829 — renamed "Show LLM profiles" → "Model providers". "Show" is an
  //      instruction about the nav rather than a name for the destination, and
  //      "LLM profiles" is the internal noun: the pane's rows are grouped by
  //      *vendor* now, and what it configures is a connection to a provider.
  //      **The section id is unchanged**, so `?settings=llm-profiles` and every
  //      other deep link still resolve to this pane — a label rename cannot
  //      orphan a stored `SettingsSection` value. The previous labels are kept as
  //      keywords below so search still finds them from muscle memory.
  {
    id: 'llm-profiles',
    audience: 'every-user',
    label: 'Model providers',
    description: 'Manage model connections, browse catalogues and set task defaults.',
    category: 'seats',
    keywords: [
      'llm', 'models', 'litellm', 'profiles', 'default', 'task', 'Override per task',
      'Task class map', 'orchestration', 'auxiliary', 'delegation', 'Add LLM profile',
      'Model defaults', 'Search connections', 'Technical details', 'Rate limits',
      'Remove provider', 'Test connection', 'Credential set',
      'system1', 'model type', 'categorizer', 'chat llm', 'gate',
      'System1 categorizers', 'SYSTEM1_BASE_URL', 'SYSTEM1_API_KEY',
      // #1829 the pre-rename labels, kept searchable on purpose: an operator who
      // knows this pane as "LLM profiles" must still land on it. These cost three
      // of the 32 keywords this registry allows (`MAX_KEYWORDS_PER_SECTION`), and
      // they are the three that keep a remembered name working.
      'Show LLM profiles', 'LLM profiles'
    ],
  },
  {
    id: 'cli-agents',
    audience: 'operator',
    label: 'CLI agents',
    description: 'Local runtimes and native commands.',
    category: 'seats',
    keywords: [
      'cli', 'claude', 'grok', 'gemini', 'codex', 'agy', 'custom', 'wrapper',
      'Command (space or quotes separated)', 'Hop context mode', 'native agent'
    ],
  },
  // #1276 — the remote form is here, so its own control labels are too.
  // #1829 — renamed "Remotes" → "Remote agents". A bare plural named the storage
  //      section; this pane configures seats whose work runs in another harness,
  //      and "Remote agents" says which kind of thing it is, sitting next to
  //      "CLI agents" and "Model providers". The id is unchanged, so
  //      `?settings=remotes` and every other deep link still resolve here.
  {
    id: 'remotes',
    audience: 'operator',
    label: 'Remote agents',
    description: 'Configure endpoints and check reachability.',
    category: 'seats',
    keywords: [
      'remote', 'hermes', 'omb', 'rakazo', 'herdr', 'trueforge', 'ssh', 'Add a remote',
      'Add remote', 'available remote kinds', 'Remote ID', 'Herdr location', 'SSH host', 'SSH user',
      'SSH identity env', 'Use SSH agent', 'API key env', 'Test connection', 'Remove',
      'nested open-swarm', 'Remotes', 'Remote agents'
    ],
  },
  {
    id: 'sandboxes',
    audience: 'operator',
    label: 'Sandboxes',
    description: 'Choose where agent tools execute.',
    category: 'seats',
    keywords: [
      'sandbox', 'docker', 'bare metal', 'Sandbox provider'
    ],
  },
  // #1820 — diagnosis sits with the seats it diagnoses, not with the audits:
  //      this one has a remediation, and it is remediation of these rows.
  {
    id: 'usage-quotas',
    audience: 'operator',
    label: 'Usage & Quotas',
    description: 'Track usage and set soft warnings or hard stops per provider and session.',
    category: 'seats',
    keywords: ['usage', 'quota', 'quotas', 'limit', 'limits', 'tokens', 'spend', 'usd', 'hard stop', 'soft warning', 'fanout'],
  },
  {
    id: 'desktop-pool',
    audience: 'operator',
    label: 'Desktop pool',
    description: 'Set the desktop pool hub URL and bearer token.',
    category: 'seats',
    keywords: [
      'desktop pool', 'desktop-pool', 'hub', 'hub url', 'bearer token', 'token',
      'auth', 'Test connection', 'DESKTOP_POOL_URL', 'DESKTOP_POOL_TOKEN', 'VNC', 'RDP'
    ],
  },
  {
    id: 'seat-doctor',
    audience: 'operator',
    label: 'Seat doctor',
    description: 'Diagnose seats and their connections.',
    category: 'seats',
    keywords: [
      'doctor', 'seat doctor', 'diagnose', 'diagnosis', 'broken', 'unverified', 'ok', 'quota',
      'credit', 'auth', 'api key', 'not installed', 'not configured', 'remediation', 'fix',
      'Run diagnosis', 'deep', 'bucket', 'audit seats'
    ],
  },
  // #1143 — the grouping vocabulary is the taxonomy in core/grouping.py. These
  // #      are the words an operator would use, not the relation names. It was
  // #      filed under appearance, where "how my seats are arranged" read as a
  // #      theme control; sections and team rosters are the two rig families, so
  // #      this is a rig pane.
  {
    id: 'grouping',
    audience: 'operator',
    label: 'Grouping',
    description: 'Organize seats into groups and rosters.',
    category: 'seats',
    keywords: [
      'grouping', 'group', 'groups', 'section', 'sections', 'roster', 'rosters', 'concurrent',
      'simultaneity', 'sequential', 'handoff', 'as tool', 'as_tool', 'chain', 'order', 'direction',
      'transcript', 'members', 'delegates to', 'collaborates with', 'not configured'
    ],
  },
  {
    id: 'mcp',
    audience: 'operator',
    label: 'MCP servers',
    description: 'Configure tool server connections.',
    category: 'host',
    keywords: [
      'mcp', 'mcpServers', 'tools', 'modelcontextprotocol', 'Configured MCP servers', 'Command',
      'Args (comma-separated)', 'Secret env name (optional)'
    ],
  },
  {
    id: 'plugins',
    audience: 'operator',
    label: 'Plugins',
    description: 'Manage plugin servers and catalogs.',
    category: 'host',
    keywords: [
      'plugins', 'openapi', 'marketplace', 'tools', 'connectors', 'pack', 'import', 'plugin ids'
    ],
  },
  {
    id: 'roles',
    audience: 'operator',
    label: 'Roles',
    description: 'Configure reusable agent roles.',
    category: 'host',
    keywords: [
      'roles', 'safety', 'router', 'gate', 'skeptic', 'Delete custom role'
    ],
  },
  {
    id: 'blueprint',
    audience: 'every-user',
    label: 'Blueprints',
    description: 'Browse and configure agent recipes.',
    category: 'host',
    keywords: [
      'blueprints', 'recipes', 'python', 'custom'
    ],
  },
  {
    id: 'definition',
    audience: 'operator',
    label: 'Definition',
    description: 'Inspect the selected definition.',
    category: 'host',
    keywords: [
      'definition', 'explain', 'instructions', 'prompt'
    ],
  },
  // #1820 — image generation and speech were a two-row category called Media &
  // #      Voice. They are provider-backed capabilities, so they belong with the
  // #      other things the host reaches rather than in a heading of their own.
  {
    id: 'image-gen',
    audience: 'operator',
    label: 'Image generation',
    description: 'Configure image tools and providers.',
    category: 'host',
    keywords: [
      'image', 'images', 'generation', 'diffusion'
    ],
  },
  {
    id: 'speech',
    audience: 'operator',
    label: 'Speech',
    description: 'Voice and speech settings.',
    category: 'host',
    keywords: [
      'speech', 'tts', 'stt', 'audio', 'voice', 'read-aloud', 'read aloud'
    ],
  },
  {
    id: 'retention',
    audience: 'operator',
    label: 'Retention',
    description: 'Manage content retention.',
    category: 'advanced',
    keywords: [
      'retention', 'chat', 'trash', 'persistence', 'archive', 'Active Chats', 'Active threads',
      'Conversations', 'Messages', 'In Trash', 'Disk Used', 'Auto-compress at', 'Compress',
      'Cull fraction', 'Cull trigger', 'Strategy'
    ],
  },
  {
    id: 'system',
    audience: 'operator',
    label: 'System',
    description: 'Inspect and manage this installation.',
    category: 'advanced',
    keywords: [
      'system', 'sqlite', 'database', 'facts', 'config', 'Config coverage', 'env-only', 'secrets',
      'About & diagnostics', 'generations', 'diagnostics', 'raw model context', 'tool calls'
    ],
  },
  // #1820 — the two read-only audits. Neither configures a model, a seat or a
  // #      tool, and both used to sit under Models & Runtimes, so the pane header
  //      claimed a model catalogue above a log. Advanced is where an operator
  //      goes to look rather than to set up.
  {
    id: 'backend-audit',
    audience: 'operator',
    label: 'Backend audit',
    description: 'Review recorded backend events.',
    category: 'advanced',
    keywords: [
      'audit', 'backend', 'activity', 'log', 'diagnostics', 'Backend audit',
      'provider', 'model', 'server records', 'failed'
    ],
  },
  {
    id: 'operator-activity',
    audience: 'operator',
    label: 'Operator activity',
    description: 'Review recent operator actions.',
    category: 'advanced',
    keywords: [
      'activity', 'audit', 'operator', 'visibility', 'log', 'Operator activity', 'Operators only',
      'Activity log is off'
    ],
  },
  // #1827 moved the vendor axis to the backend catalogue, so these are the
  //      experiment names rather than a second vendor list. #1820 stopped this
  //      being a category too: `experimental` was both a category id and a
  //      section id, over one row.
  {
    id: 'experimental',
    audience: 'operator',
    label: 'Experimental',
    description: 'Manage optional previews and experiments.',
    category: 'advanced',
    keywords: [
      'experimental', 'flags', 'toggles', 'mvp', 'bleeding edge', 'OpenAI Agents SDK',
      'openai-agents', 'OpenMousBot', '3D robot canvas', 'robot3d',
      'Computer control', 'computer_routines', 'AI prompt rewrite', 'prompt_rewrite',
      'Command palette', 'openmousbot', 'command_palette', 'Group chats in the sidebar'
    ],
  },
] as const

/**
 * Every section id, derived from the registry above.
 *
 * This is the load-bearing line of #1832. It used to be a hand-written union
 * sitting next to a hand-written `SETTINGS_SECTIONS` array sitting next to the
 * keyword index — three lists that had to agree and had no way to be made to.
 * Now the union is whatever the registry says it is, so "added to the union but
 * forgotten in the runtime list" is not a state this file can reach.
 */
export type SettingsSection = (typeof SETTINGS_NAV_SPEC)[number]['id']

/** @see SETTINGS_NAV_SPEC — the registry, typed. */
export const SETTINGS_NAV: readonly SettingsNavItem<SettingsSection>[] = SETTINGS_NAV_SPEC

/**
 * Every section, in nav order.
 *
 * Derived, so it can no longer be a list that disagrees with the union or with
 * the nav. Order changed when this became derived: the old hand-written array
 * was in a third order (neither the union's nor the nav's), and only the nav's
 * order means anything to a reader.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = SETTINGS_NAV.map((item) => item.id)

/**
 * `Record<SettingsSection, string[]>` preserved, because three callers depend
 * on exactly that shape: `SearchPalette` enumerates the keys to offer every
 * section, and two tests assert over the keys. It is now a *projection* of the
 * registry rather than a parallel list — keywords only, no label and no id — so
 * the command palette's matching behaviour is unchanged.
 */
export const SETTINGS_SEARCH_CONTENT: Record<SettingsSection, string[]> = Object.fromEntries(
  SETTINGS_NAV.map((item) => [item.id, [...item.keywords]]),
) as Record<SettingsSection, string[]>

/**
 * Section id → the one label for it.
 *
 * This replaces `SearchPalette.tsx`'s own `SETTINGS_SECTION_NAMES`, which had
 * forked from the nav on two rows. Deriving it is what makes a rename a rename.
 */
export const SETTINGS_SECTION_NAMES: Record<SettingsSection, string> = Object.fromEntries(
  SETTINGS_NAV.map((item) => [item.id, item.label]),
) as Record<SettingsSection, string>

export interface SettingsNavGroup {
  readonly category: SettingsNavCategoryId
  readonly title: string
  readonly items: readonly SettingsNavItem<SettingsSection>[]
}

/**
 * The registry folded into nav groups, categories in declared order.
 *
 * Only non-empty groups appear, so a search that matches nothing in a category
 * does not render a heading over nothing. The category order is the declared
 * order, not first-match order, so the rail does not reshuffle as the operator
 * types.
 */
export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = SETTINGS_NAV_CATEGORIES.map(
  (category) => ({
    category: category.id,
    title: category.title,
    items: SETTINGS_NAV.filter((item) => item.category === category.id),
  }),
).filter((group) => group.items.length > 0)

export function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value)
}

export function settingsNavItem(id: SettingsSection): SettingsNavItem<SettingsSection> {
  const found = SETTINGS_NAV.find((item) => item.id === id)
  // Unreachable for a well-typed id, and the registry is a literal, so a miss is
  // a build-time mistake rather than a runtime state. Throwing beats returning
  // a placeholder row that would render a dead nav item.
  if (!found) throw new Error(`no settings nav item for ${id}`)
  return found
}

/**
 * The one search predicate, for the nav.
 *
 * Searches the label, the id, and the keyword list. The id is searched on
 * purpose: an operator who knows the section as `llm-profiles` — from a URL, a
 * support answer, or the code — must land on the same pane as one who knows it
 * as "Show LLM profiles", and #1832 asks for exactly that.
 *
 * An empty query matches everything, which is what makes "clear the box" restore
 * the full rail without a separate code path.
 */
export function settingsNavMatches(id: SettingsSection, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const item = settingsNavItem(id)
  return (
    item.label.toLowerCase().includes(q) ||
    item.id.toLowerCase().includes(q) ||
    item.keywords.some((text) => text.toLowerCase().includes(q))
  )
}

/**
 * #2193 — the nav groups that survive `query`, in declared category order.
 *
 * `query` is the ONLY filter. #1882's surface toggle deliberately does not come
 * through here, for a reason that is a contract rather than an omission: this
 * function also decides what the search auto-select may move to
 * (`firstVisibleSettingsSection`), and #2193's acceptance is that a section
 * filtered out of the rail is not silently navigated away from. If the surface
 * filter were folded in here, an operator sitting on an operator-only pane would
 * be navigated away by the toggle's own state change, which is neither a search
 * result nor a choice they made.
 *
 * The surface filter therefore has its own function below, and the sheet applies
 * both — see `navGroupsForSurface`.
 */
export function visibleSettingsNavGroups(query: string): readonly SettingsNavGroup[] {
  return SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => settingsNavMatches(item.id, query)),
  })).filter((group) => group.items.length > 0)
}

/**
 * #1882 — the groups a given surface offers, as `query` alone would.
 *
 * In `simple` this drops the operator rows. In `operator` it is exactly
 * `visibleSettingsNavGroups`, so the operator view is not "the simple view plus
 * an overlay": it is the unfiltered list, which is what makes the toggle
 * reversible and makes a bug in the classifier show up as *missing rows* rather
 * than as rows that cannot be un-hidden.
 *
 * A group whose every section is filtered out is dropped rather than left as an
 * empty heading — the same rule the search filter uses, and the reason
 * `settingsNavGroupHeadings.test.tsx` reads group counts.
 */
export function navGroupsForSurface(query: string, surface: 'simple' | 'operator'): readonly SettingsNavGroup[] {
  const groups = visibleSettingsNavGroups(query)
  if (surface === 'operator') return groups
  return groups
    .map((group) => ({ ...group, items: group.items.filter((item) => item.audience === 'every-user') }))
    .filter((group) => group.items.length > 0)
}

/**
 * Whether a section is offered in a surface — the predicate the sheet uses to
 * decide if a deep-linked or currently-open pane is outside the offered list.
 *
 * It answers "is this row in the rail", never "may this pane open". A section
 * outside the simple rail is still openable by URL, which is what keeps this a
 * view filter.
 */
export function settingsSectionOfferedInSurface(
  id: SettingsSection,
  surface: 'simple' | 'operator',
): boolean {
  if (surface === 'operator') return true
  return settingsNavItem(id).audience === 'every-user'
}

/**
 * #2190 — the rename redirect table, which is the thing #2088 said a section
 * rename is not allowed to do without.
 *
 * A section **id** is part of the URL the moment #2190 makes sections
 * deep-linkable: `/chat?settings=<id>` already resolved an id before that, and
 * the live `?settings-section=<id>` this leaf adds is an id in the address bar
 * too. `PINNED_SECTION_IDS` in `settingsNavStaging1820.test.tsx` is what makes
 * the cost visible — it is the pin that fails a rename — but a pin that only
 * says "no" is not a redirect. This table is the other half: an id that used to
 * exist keeps resolving to whatever replaced it, so an old bookmark, a link in
 * an old support answer, or a `?settings=` URL pasted into a chat keeps
 * landing on a real pane instead of silently becoming a bare sheet open.
 *
 * **It is empty, and that is the honest state.** #1829 renamed three *labels*;
 * it deliberately left every *id* alone, which is why every pre-existing
 * `?settings=<id>` still resolves without a row here. So there is no renamed id
 * to redirect yet, and inventing one would be fabricating history in the URL
 * surface. What ships is the mechanism plus the guard that makes the table
 * mandatory: the pin test now fails unless every pinned id is either still live
 * **or** present as a key here, so the first real rename cannot land without a
 * redirect. `resolveSettingsSectionId` takes the table as an argument for the
 * same reason — the survival path is proven through the resolver the product
 * uses, against a fixture table, rather than by a product row that does not
 * exist.
 *
 * Chain-following, not one hop: a rename that lands twice (`a` → `b`, then
 * `b` → `c`) must still resolve from `a`, because an old link is the whole
 * reason the table exists. Cycle-guarded, so a mistaken pair fails to a bare
 * open instead of hanging the sheet.
 */
export const SETTINGS_SECTION_REDIRECTS: Readonly<Record<string, string>> = {}

/** Bounded so a cycle in the table cannot spin. See `SETTINGS_SECTION_REDIRECTS`. */
const MAX_SETTINGS_REDIRECT_HOPS = 8

/**
 * Resolve a URL's section token to a live section id, following the rename
 * table. Returns `null` for a token that is neither live nor redirectable, so
 * callers can keep their existing bare-open behaviour for junk input instead of
 * guessing a pane.
 *
 * The table's *values* are `string`, not `SettingsSection`, and that is the whole
 * reason chain-following works. A rename's target is a live id *at the time of
 * that rename*; after the next rename it is a retired id itself, and a link old
 * enough to have been copied before either one still has to resolve. Typing the
 * table as `Record<string, SettingsSection>` would make that unrepresentable and
 * the chain branch dead code, so the final hop is the one that is validated.
 */
export function resolveSettingsSectionId(
  value: string | null | undefined,
  redirects: Readonly<Record<string, string>> = SETTINGS_SECTION_REDIRECTS,
): SettingsSection | null {
  if (value == null) return null
  let current: string = value.trim()
  if (!current) return null
  for (let hop = 0; hop < MAX_SETTINGS_REDIRECT_HOPS; hop += 1) {
    if (isSettingsSection(current)) return current
    const next = redirects[current]
    if (next == null) return null
    current = next
  }
  return null
}

/**
 * #2193 — how long the nav waits before a keystroke re-filters the rail.
 *
 * The search box filters 24 sections through `settingsNavMatches` on every
 * character, and #2193 also asks the surviving set to decide the *selected*
 * section. Without a debounce, typing "cli a" walks the selection through every
 * intermediate survivor, which means the pane under the operator's hands is
 * replaced several times per word — and, once #2194's unsaved-edit guard is in,
 * each of those replacements is a dialog. So the debounce is not only a
 * performance note here: it is what keeps the auto-select from firing a
 * confirmation per keystroke.
 *
 * 180 ms is the longest a person can type a word and still feel the rail
 * answering, and short enough that the final keystroke lands well inside the
 * half-second an operator reads a filtered list in. Named so a test asserts
 * against this constant rather than restating the literal, and so the timer can
 * be cleared from one owner (`SettingsSheet`) rather than per pane.
 */
export const SETTINGS_SEARCH_DEBOUNCE_MS = 180

/**
 * #2193 — the first section that survives `query` **and is offered by `surface`**,
 * in nav order.
 *
 * Nav order and not match order, and not the current section: the rail is
 * grouped in the order an operator configures a system (#1820), so the first
 * survivor is the topmost row still visible rather than whichever row happened
 * to score best. Returns `null` when nothing matches, which is the real
 * zero-results state #2078 added and must not be papered over by selecting
 * something the operator cannot see.
 *
 * Why the surface is a parameter here and not folded into the predicate above
 * ---------------------------------------------------------------------------
 * This function answers "where may the search take me", and #2193's acceptance is
 * "the first **surviving** item". The survivor set is what the rail is showing, and
 * the rail is `navGroupsForSurface(query, surface)` — so without `surface` the
 * destination could be a row the current surface does not list, and in `simple`
 * the search box became a way *out* of the filter:
 *
 *     rail:  "No settings section matches “general”"
 *     pane:  General          ← an operator section, not in the simple rail
 *
 * That is `settingsSimpleSearchSelection2193.test.tsx`, and it is a view-filter
 * leak rather than a cosmetic one: it is reachable from inside `simple` with no
 * URL and no deep link.
 *
 * What `surface` must **not** reach is the *trigger*. `visibleSettingsNavGroups`
 * and `settingsNavMatches` stay surface-free on purpose — they decide whether the
 * **current** section still matches, and folding the surface in there would make
 * the #1882 toggle itself a navigation, walking an operator off a pane they
 * opened deliberately. So: the listing and the trigger are unfiltered, the
 * destination is filtered. Empty query matches everything, so with no query the
 * toggle proposes nothing at all. Round `surface-into-predicate` in
 * `scripts/uspr_2193_mutations.sh` applies that wrong fix and the pre-existing
 * #1882 guard catches it.
 *
 * The default is `'operator'`, the unfiltered list and the shipped default
 * surface. Every other caller in the tree keeps today's behaviour by construction,
 * and a future caller that forgets the argument gets the shipped surface rather
 * than the filtered one.
 */
export function firstVisibleSettingsSection(
  query: string,
  surface: 'simple' | 'operator' = 'operator',
): SettingsSection | null {
  if (/^(?:model )?providers?$/i.test(query.trim()) && settingsSectionOfferedInSurface('llm-profiles', surface)) {
    return 'llm-profiles'
  }
  for (const group of visibleSettingsNavGroups(query)) {
    const first = group.items.find((item) => settingsSectionOfferedInSurface(item.id, surface))
    if (first) return first.id
  }
  return null
}

/**
 * #2190 — the query parameter that carries *which section is open* while the
 * sheet is up, as opposed to `?settings=`, which only ever *opened* it.
 *
 * Two parameters rather than one reused, and that is a deliberate cost. #1445
 * made `?settings=` a one-shot that is **stripped** once consumed, and
 * `ChatHeader.nonChatSurface1445.test.tsx` pins the strip, because the same
 * parameter drives first-paint suppression of the chat header: leaving it in
 * the address bar would suppress the header for the rest of the session. So
 * this leaf does not change `?settings=` — it resolves it through the redirect
 * table and keeps consuming it exactly as before — and adds a parameter whose
 * lifetime is the sheet's own. Inbound `?settings=<id>` therefore keeps working
 * unchanged, and a refresh of the sheet it opens now keeps the section because
 * the sheet writes `?settings-section=<id>` as it mounts.
 *
 * Hyphenated rather than a bare `section`, which reads better in a copied URL
 * and cannot collide with a future pane-scoped parameter.
 */
export const SETTINGS_SECTION_PARAM = 'settings-section'

/**
 * #2190 — Back/forward leaves the sheet, so something has to tell it.
 *
 * The sheet writes `?settings-section=<id>` while it is open; when Back removes
 * that parameter the sheet is unmounted by `App` (it renders only while
 * `settingsOpen`), so on a browser Back the component is simply gone. That is the
 * happy path and needs no event. The path that does need one is the sheet being
 * open while the parameter changes *under* it — which happens when the operator
 * uses Back after the sheet pushed a second entry, and when a caller navigates
 * to a chat URL that has no settings parameter at all. Same shape as
 * `OPEN_SETTINGS_EVENT` and `OPEN_GENERATIONS_EVENT`, so it is a window event
 * rather than a prop threaded through `App`: the sheet and the page that reads
 * the URL are siblings, and a prop would mean routing URL state through a
 * component that owns neither.
 */
export const CLOSE_SETTINGS_EVENT = 'swarm:close-settings'

export function closeSettingsSheet(): void {
  window.dispatchEvent(new CustomEvent(CLOSE_SETTINGS_EVENT))
}

export interface OpenSettingsDetail {
  /** Explicit UI opener; URL and programmatic opens leave it unset. */
  trigger?: HTMLElement
  section?: SettingsSection
  blueprintId?: string
  teamId?: string
  definitionKind?: DefinitionKind
  definitionId?: string
  /** Open the Remotes pane already on the add form (zero-remotes bind path). */
  addRemote?: boolean
  /** #494: open Remotes focused on this remote instance (auth-gap remedy). */
  remoteId?: string
  /** REQ-88: jump to that provider's rate-limit fields. */
  providerId?: string
  focusRateLimits?: boolean
  /**
   * #1703: open the CLI agents pane on the add form, already filled for this
   * detected CLI. Set by the host-CLI tip's "Add provider".
   */
  addCliName?: string
  /** Open on the section index on mobile viewports (generic Settings entry). */
  openNavigation?: boolean
}

export function openSettingsSheet(detail?: OpenSettingsDetail): void {
  window.dispatchEvent(new CustomEvent<OpenSettingsDetail>(OPEN_SETTINGS_EVENT, { detail }))
}

export function settingsDetailFromQuery(
  raw: string | null | undefined,
): OpenSettingsDetail | null {
  if (raw == null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed === 'true' || trimmed === '1') return {}
  // #2190 — through the rename table, so a `?settings=<old-id>` link from a
  // bookmark or a support answer survives the rename that retired the id. Junk
  // still falls through to the bare open `{}` it always was, rather than
  // guessing a pane for a token nothing claims.
  const section = resolveSettingsSectionId(trimmed)
  if (section) return { section }
  return {}
}

export interface SettingsSheetProps {
  isOpen: boolean
  onClose: () => void
  blueprintId?: string | null
  teamId?: string | null
  initialSection?: SettingsSection | null
  definitionKind?: DefinitionKind | null
  definitionId?: string | null
  initialAddRemote?: boolean
  initialProviderId?: string | null
  focusRateLimits?: boolean
  /** #494: remote instance to focus when opening on the Remotes section. */
  initialRemoteId?: string | null
  /** #1703: detected CLI to prefill the CLI-agents add form with. */
  initialAddCliName?: string | null
  /**
   * #2190 — the `?settings-section=<id>` the sheet last published, and the
   * callback that publishes the next one.
   *
   * Held by `App` rather than kept in a ref inside the sheet because "was this
   * parameter pushed or replaced" is a *history* decision, and history belongs to
   * the component that owns whether the sheet exists at all. A ref inside the
   * sheet would also be wrong on the reopen path: the sheet unmounts on close,
   * taking its ref with it, so the next open would push a second history entry
   * for what is the same visit and Back would appear not to work.
   */
  sectionParam?: string | null
  onSectionParamChange?: (next: string | null) => void
  /** #1882 — initial surface mode ('simple' | 'operator'). Defaults to DEFAULT_SETTINGS_SURFACE. */
  initialSurface?: SettingsSurface | null
  /** Open on the section index on mobile viewports (generic Settings entry). */
  initialOpenNavigation?: boolean
}
