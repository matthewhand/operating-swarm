# Test organization and naming

Find tests by the behavior they protect and the boundary they exercise. New
tests follow this convention; existing files migrate in small, verified batches.
Do not rename the entire suite in one PR or reorganize production code just to
make a test path look symmetrical.

## Python placement

| Location | What belongs here |
| --- | --- |
| `tests/unit/<domain>/test_<subject>.py` | Behavior of one isolated function or object, without a database, HTTP/WebSocket stack, browser, or external service. |
| `tests/integration/<domain>/test_<subject>.py` | Collaborating application components: database persistence, routed HTTP requests, WebSockets, or workers with real application infrastructure. |
| `tests/contracts/<domain>/test_<subject>.py` | Repository, architecture, schema, discovery, or build-gate invariants. State whether a test examines source structure or executes a real runner; this directory does not imply a speed guarantee. |
| `tests/system/<domain>/test_<journey>.py` | Whole application journeys or explicitly configured service/process boundaries. |
| `tests/e2e_visual/` | Existing opt-in browser journeys; preserve their runner and opt-in contract. |

Use a stable domain such as `chat` or `auth`, not a ticket number or the generic
word `core`. Classify by the test's actual boundary, not by the directory of its
production import. A Django test client exercises integration behavior even
when all remote providers are stubbed. A mixed file may stay together at its
widest boundary until splitting it has a concrete benefit.

Existing `tests/api`, `tests/views`, `tests/core`, `tests/utils`, and other
families remain discoverable while their contents are classified. A file move
is not permission to change a runner's include/exclude rules or skip policy.

### The contracts layer, and how its first two files are marked

`tests/contracts/<domain>/` is not a faster tier. A file belongs here because its
subject is an **invariant about the repository** — what the git index tracks,
what every tracked file may contain, what the build gate must run — rather than
because it is cheap.

The two files that opened the layer state which kind they are:

* `tests/contracts/repository/test_no_tracked_symlinks.py` **executes a real
  command**: it runs `git ls-files -s` in the tree and reads the mode column, so
  it is an executed runner, not a source inspection.
* `tests/contracts/repository/test_tracked_files_sanitization.py` **inspects
  source structure**: it reads every tracked text file through `git ls-files`
  and pattern-matches it, feeding synthetic credential canaries through the
  shipped patterns so a pattern that stops matching has nowhere to hide.

A consequence worth stating because it is easy to undo by accident: both derive
the repository root and their own tracked path from `__file__`. A hardcoded
`parents[n]`, or a spelled-out path literal, survives the move that breaks it —
the sanitization gate pointed one level too shallow reads an empty file set and
reports green, which is the worst available failure for that file.

Reuse `tests/helpers/` for genuinely shared assertion/parsing helpers and
`tests/fixtures/` for fixture assets. Keep data builders and fixtures local until
another domain really needs them; do not add a third shared support tree.

## Frontend placement

Vitest tests live beside the module or feature that owns the behavior:

```text
src/components/ModelSearchPalette.tsx
src/components/ModelSearchPalette.keyboard.test.tsx
src/lib/chatTime.ts
src/lib/chatTime.test.ts
src/features/chat/Composer.routing.test.tsx
```

Use `<Module>.test.ts` for non-JSX tests and `<Module>.test.tsx` for JSX tests.
Add a descriptive suffix such as `.keyboard` only when separate behavior suites
help navigation. Cross-feature application flows belong under
`src/__tests__/flows/`; source/build invariants belong under
`src/__tests__/contracts/` and must describe their actual evidence.

Playwright remains in `webui/frontend/e2e/<journey>.spec.ts`. Measured layout
harnesses remain registered in `webui/frontend/scripts/measureGates.mjs` and run
through `measure:ci` after the build. A jsdom class-name assertion is not a
measurement of geometry, visibility, or overflow. Existing Vitest `.spec`
files remain collected during migration; new Vitest files use `.test`.

See [frontend cleanup rules](../webui/frontend/TESTING.md) for singleton,
storage, timer, mock, and prototype teardown.

## Names describe the contract

- Python functions: `test_<behavior>` or `test_<behavior>_when_<condition>`.
  Classes are optional groups of related behavior, not wrappers required around
  every test.
- Vitest/Playwright: `describe` names the subject or behavior; `it` states the
  observable result and relevant condition.
- Parameter IDs describe cases, without credentials or deployment details.
- Avoid `issue123`, `req123`, dates, `misc`, `new`, `final`, and artificial
  ordering prefixes in new filenames and test titles. Regression history belongs
  in the commit/PR; a comment should explain the failure without a ticket.
- Use a local `make_<subject>` builder, `fake_<boundary>` implementation, or
  explicit fixture name rather than introducing a generic test framework.

## Moving a test safely

1. Pin the base revision and install the checkout's own dependencies. Record
   collection and run the chosen files before moving them.
2. Read every old and new ancestor `conftest.py`. Preserve fixture dependencies,
   teardown, database/transaction marks, environment isolation, and collection
   hooks. Moving out of `tests/api` or `tests/core` can remove autouse behavior.
3. Move one coherent group with `git mv`. Preserve assertions and parameter
   cases; update relative imports, fixture assets, subprocess paths, and live
   references. Do not change assertions while doing a structural migration.
4. Compare collected cases using an explicit old-path/new-path mapping, not
   just a total. Review assertion and decorator diffs as well: a count does not
   prove the same properties survive.
5. Run the moved tests in isolation, then every applicable full gate from
   [Contributing guide](../CONTRIBUTING.md). Record the final verdict, including import or
   collection errors and skipped cases; a targeted run is not the full gate.

Do not change count/coverage ratchets, timeouts, markers, or gate selection to
make a move pass. Reproduce order-dependent failures using the existing
`--order-seed` option; a renamed file changes collection order even when its
body is identical. Treat a failure as a measurement question before assigning
a cause. If a deliberate mutation survives, report exactly what the test did
and did not establish.

## Three pilot migrations

| Before | After | Why |
| --- | --- | --- |
| `tests/utils/test_get_token_count.py` | `tests/unit/chat/test_token_count.py` | Isolated token-count input behavior. |
| `tests/views/test_login_routing.py` | `tests/integration/auth/test_login_routing.py` | Routed login, session, and redirect behavior using Django infrastructure. |
| `webui/frontend/src/components/__tests__/ModelSearchPalette.kbd634.test.tsx` | `webui/frontend/src/components/ModelSearchPalette.keyboard.test.tsx` | Keyboard behavior colocated with its component, named without a ticket. |

These examples leave the remaining suite in place. Before another batch,
recheck the latest main branch and claim one domain; coordinate overlapping
fixtures and shared runner files instead of scheduling parallel mass renames.

## Batch log (one domain per entry)

Each entry records the VERIFY evidence that was checked **before** the move, the
destination, and the runtime references that had to change with it. A move with no
runtime reference updates is a move that breaks a CI job.

| Batch | VERIFY evidence | Before | After | Runtime references updated |
| --- | --- | --- | --- | --- |
| services + herdr | Per-file grep: no `from django`/`import django`, no `django_db` mark, no Django test client in any of the six files; `httpx` only against a stubbed transport or a monkeypatched session; the herdr tests mock the binary. Zero importers of `tests.services` or `tests.herdr` in any `.py`. | `tests/services/test_github_client.py`, `test_github_topics_service.py`, `test_job.py`, `test_secure_subprocess.py`; `tests/herdr/test_herdr_client.py`, `test_herdr_ssh.py` | `tests/unit/services/…` and `tests/unit/herdr/…`, filenames unchanged | `.github/workflows/req171c5-one-herdr-client.yml` (it runs `tests/herdr/test_herdr_client.py` by path) and three `FEATURE_STATUS.md` citations |
| views (first slice) | The domain is 102 files / 1010 cases, so it was **not** moved wholesale. Per file, a literal scan for `client`, `django_db`, `reverse(` and `wsgi`: 7 files mention none of them at all. One further candidate, `test_health_probe_throttle.py`, mentions `client` only inside `APIRequestFactory()` and was measured to use it, so it **stayed put** rather than argued into the move. The other 95 files stay at their current widest boundary — a routed request is not a unit test, and the issue permits a mixed file to remain until splitting has a concrete benefit. | `test_blueprint_library_marketplace_ui.py`, `test_creator_toast_xss.py`, `test_issue853_support_role_api_only.py`, `test_medium_xss_sinks.py`, `test_rest_mode_chat_xss.py`, `test_sandbox_probe_classification.py`, `test_system_fingerprint.py` | `tests/unit/views/…`, filenames unchanged | `FEATURE_STATUS.md` (one citation) and `docs/qa/REQ-863-sandbox-completion.md` (one). No workflow names any of the seven. |
| mcp | Measured per file, not assumed. The five provider/cache modules have no `django_db` mark and no Django test client — discovery is monkeypatched and every subprocess is a `Mock` — so they are `unit` by the issue's definition. The three mount/app-config modules are the opposite: each carries a `django_db` mark, two request the Django test `client`, and one resolves `swarm.urls` through `django.urls.include`, which is routed URL resolution and therefore `integration`. `tests/mcp/conftest.py` autouse-isolates `BLUEPRINT_EXTRA_DIRS` for the provider tests, so it travels with them; the three integration modules do not read that attribute. | `tests/mcp/test_cache_utils.py`, `test_integration_register.py`, `test_provider.py`, `test_provider_execute.py`, `test_provider_edge_cases.py` + `conftest.py`; `tests/mcp/test_mcp_apps_ready.py`, `test_mcp_missing_package_warning.py`, `test_mcp_urls.py` | `tests/unit/mcp/…` and `tests/integration/mcp/…`, filenames unchanged | `docs/mcp_server_mode.md` (three path citations, the doc the suite belongs to) and two `FEATURE_STATUS.md` citations. No workflow runs a `tests/mcp` path by name, so no CI job referenced it. |
| frontend tips (step 3) | Measured 5 files, 22 cases before move: all are inline status banner tip components in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `lib/` and `settings/kernel` to match colocated depth. All 22 cases preserved with identical assertions and describe paths. Zero workflow or script references to old paths. | `src/components/__tests__/BlueprintTip.test.tsx`, `DefaultLlmTip.test.tsx`, `RoleAgentTip.test.tsx`, `HostCliTip.test.tsx`, `VanillaSetupTip.test.tsx` | `src/components/BlueprintTip.test.tsx`, `DefaultLlmTip.test.tsx`, `RoleAgentTip.test.tsx`, `HostCliTip.test.tsx`, `VanillaSetupTip.test.tsx` | None (no workflow or script names these five paths). |
| DefinitionPane & ContextUsageDetail (step 3) | Measured 5 files, 15 cases before move: all are component test suites in `src/components/` with zero `vi.mock` hazards and zero filesystem path fixtures. Adjusted relative imports for `DaisyUI`, `definitionExplain`, and `contextUsage` to match colocated depth. All 15 cases preserved with identical assertions and describe paths. Zero workflow or script references to old paths. | `src/components/__tests__/DefinitionPane.test.tsx`, `DefinitionPaneEmpty.test.tsx`, `DefinitionPaneFormat.test.tsx`, `DefinitionPaneSaveHonest.test.tsx`, `ContextUsageDetail.test.tsx` | `src/components/DefinitionPane.test.tsx`, `DefinitionPaneEmpty.test.tsx`, `DefinitionPaneFormat.test.tsx`, `DefinitionPaneSaveHonest.test.tsx`, `ContextUsageDetail.test.tsx` | None (no workflow or script names these five paths). |
| SearchPalette & ModelSearchPalette (step 3) | Measured 5 files, 48 cases before move: 4 component suites in `src/components/` and 1 source-structure contract suite in `src/__tests__/contracts/`. Zero `vi.mock` hazards. Adjusted relative imports for `theme`, `hiddenAgents`, `modelSearch`, and `vendorCatalog` fixtures to match colocated depth; repathed filesystem reads in `searchPlaceholder.test.ts`. All 48 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/SearchPalette.test.tsx`, `SearchPalette.hiddenAgentsLabel.test.tsx`, `HiddenBotsSearch.test.tsx`, `ModelSearchPalette.test.tsx`, `SearchPlaceholder.test.tsx` | `src/components/SearchPalette.test.tsx`, `SearchPalette.hiddenAgentsLabel.test.tsx`, `SearchPalette.hiddenBots.test.tsx`, `ModelSearchPalette.test.tsx`, `src/__tests__/contracts/searchPlaceholder.test.ts` | None (no workflow or script names these five paths). |
| Agent Panels & Config Sidepane (step 3) | Measured 7 files, 41 cases before move: all are component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `DaisyUI`, `agentMemory`, `agentSkillsUi`, and `agentEdits` to match colocated depth. All 41 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AgentMemoryPanel.test.tsx`, `AgentPackPicker.test.tsx`, `AgentPluginPackPane.test.tsx`, `AgentSkillsEditor.test.tsx`, `AgentSkillsPanel.test.tsx`, `AgentConfigSidepane.test.tsx`, `AgentConfigEffort.test.tsx` | `src/components/AgentMemoryPanel.test.tsx`, `AgentPackPicker.test.tsx`, `AgentPluginPackPane.test.tsx`, `AgentSkillsEditor.test.tsx`, `AgentSkillsPanel.test.tsx`, `AgentConfigSidepane.test.tsx`, `AgentConfigSidepane.effort.test.tsx` | None (no workflow or script names these seven paths). |
| Avatar Components (step 3) | Measured 12 files, 110 cases before move: all are avatar component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `DaisyUI`, `beeAvatar`, `blobAvatar`, `avatarStack`, `avatarTheme`, `sessionPicker`, and `personaAvatars` to match colocated depth; repathed relative `index.css` reads in `BlobAvatar.waiting` and `AvatarThemePicker.eyes`. All 110 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/BeeAvatar.test.tsx`, `BlobAvatar.test.tsx`, `BlobAvatarWaiting.test.tsx`, `AvatarStack.test.tsx`, `AvatarStackBorder.test.tsx`, `AvatarStackRealAvatars.test.tsx`, `AvatarThemePicker.test.tsx`, `AvatarThemeEyes.test.tsx`, `GroupAvatar.test.tsx`, `GroupAvatar.seatInstance1902.test.tsx`, `PersonaAvatarAccessories.test.tsx`, `StackedAvatars.test.tsx` | `src/components/BeeAvatar.test.tsx`, `BlobAvatar.test.tsx`, `BlobAvatar.waiting.test.tsx`, `AvatarStack.test.tsx`, `AvatarStack.border.test.tsx`, `AvatarStack.realAvatars.test.tsx`, `AvatarThemePicker.test.tsx`, `AvatarThemePicker.eyes.test.tsx`, `GroupAvatar.test.tsx`, `GroupAvatar.seatInstance1902.test.tsx`, `PersonaAvatarAccessories.test.tsx`, `StackedAvatars.test.tsx` | None (no workflow or script names these twelve paths). |
| Navbar & Session Pickers (step 3) | Measured 11 files, 60 cases before move: all are picker component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `cssRules`, `CliSessionPicker`, `agentSessions`, `cliSessions`, `sessionPicker`, and `scaleOutSessions` to match colocated depth. All 60 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/NavbarAgentPicker.emptyRemedy.test.tsx`, `NavbarAgentPicker.keyboardNav.test.tsx`, `NavbarAgentPicker.listColumn2092.test.tsx`, `NavbarAgentPicker.providerScope1352.test.tsx`, `NavbarAgentPicker.search1358.test.tsx`, `NavbarAgentPicker.test.tsx`, `NavbarSessionPicker.providerScope1353.test.tsx`, `NavbarSessionPicker.test.tsx`, `SessionPicker.overlaySemantics.test.tsx`, `SessionPicker.providerScope1353.test.tsx`, `SessionPicker.test.tsx` | `src/components/NavbarAgentPicker.emptyRemedy.test.tsx`, `NavbarAgentPicker.keyboardNav.test.tsx`, `NavbarAgentPicker.listColumn2092.test.tsx`, `NavbarAgentPicker.providerScope1352.test.tsx`, `NavbarAgentPicker.search1358.test.tsx`, `NavbarAgentPicker.test.tsx`, `NavbarSessionPicker.providerScope1353.test.tsx`, `NavbarSessionPicker.test.tsx`, `SessionPicker.overlaySemantics.test.tsx`, `SessionPicker.providerScope1353.test.tsx`, `SessionPicker.test.tsx` | None (no workflow or script names these eleven paths). |
| NavbarRoutingPicker (step 3) | Measured 11 files, 99 cases (98 passed, 1 todo) before move: all are routing picker component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `NavbarRoutingPicker`, `ComposerPickerDialog`, `composerPicker`, `responsivePrefs`, `seatRouting`, `modelSearch`, and `SettingsSheet` to match colocated depth; repathed relative `index.css` reads in `NavbarRoutingPicker.chipDensity1812.test.tsx` and directory traversal in `NavbarRoutingPicker.escapeReset1835.test.tsx`. All 99 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/NavbarRoutingPicker.chipDensity1812.test.tsx`, `NavbarRoutingPicker.cliNamespace1356.test.tsx`, `NavbarRoutingPicker.composerModel2092.test.tsx`, `NavbarRoutingPicker.engineSwitch1324.test.tsx`, `NavbarRoutingPicker.escapeReset1835.test.tsx`, `NavbarRoutingPicker.hermesChip.test.tsx`, `NavbarRoutingPicker.leafLabel.test.tsx`, `NavbarRoutingPicker.remoteAction494.test.tsx`, `NavbarRoutingPicker.seatIntegrity.test.tsx`, `NavbarRoutingPicker.test.tsx`, `NavbarRoutingPicker.twoStage681.test.tsx` | `src/components/NavbarRoutingPicker.chipDensity1812.test.tsx`, `NavbarRoutingPicker.cliNamespace1356.test.tsx`, `NavbarRoutingPicker.composerModel2092.test.tsx`, `NavbarRoutingPicker.engineSwitch1324.test.tsx`, `NavbarRoutingPicker.escapeReset1835.test.tsx`, `NavbarRoutingPicker.hermesChip.test.tsx`, `NavbarRoutingPicker.leafLabel.test.tsx`, `NavbarRoutingPicker.remoteAction494.test.tsx`, `NavbarRoutingPicker.seatIntegrity.test.tsx`, `NavbarRoutingPicker.test.tsx`, `NavbarRoutingPicker.twoStage681.test.tsx` | `tests/unit/test_req880_routing_sheet_dimension.py` (points `TEST` to colocated `NavbarRoutingPicker.test.tsx`). |
| ChatMessageBubble (step 3) | Measured 8 files, 72 cases before move: all are chat bubble component test suites in `src/components/`. Addressed `vi.mock('../../lib/messageArtifacts')` path resolution hazard in `ChatMessageBubble.artifactMemo.test.tsx`. Adjusted relative imports for `ChatMessageBubble`, `QuestionCard`, `ToolCallPopup`, `DaisyUI`, `SettingsSheet`, `streamReplies`, `bubbleTheme`, `clipboard`, and `voiceNotes` to match colocated depth; repathed relative `index.css` read in `ChatMessageBubble.test.tsx`. All 72 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ChatMessageBubble.artifactMemo.test.tsx`, `ChatMessageBubble.audio.test.tsx`, `ChatMessageBubble.image.test.tsx`, `ChatMessageBubble.math.test.tsx`, `ChatMessageBubble.nlBlueprint.test.tsx`, `ChatMessageBubble.structuredContent.test.tsx`, `ChatMessageBubble.supportInteractive.test.tsx`, `ChatMessageBubble.test.tsx` | `src/components/ChatMessageBubble.artifactMemo.test.tsx`, `ChatMessageBubble.audio.test.tsx`, `ChatMessageBubble.image.test.tsx`, `ChatMessageBubble.math.test.tsx`, `ChatMessageBubble.nlBlueprint.test.tsx`, `ChatMessageBubble.structuredContent.test.tsx`, `ChatMessageBubble.supportInteractive.test.tsx`, `ChatMessageBubble.test.tsx` | `.github/workflows/req158-nl-blueprints.yml`, `.github/workflows/req213-compacted-card-menu.yml`, `tests/unit/test_req179_no_bubble_names_followup.py`, `webui/frontend/scripts/measure-chat-structured-bubbles-2174.mjs`. |
| ComposerPickerDialog (step 3) | Measured 5 files, 56 cases before move: all are composer dialog component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `ComposerPickerDialog`, `NavbarRoutingPicker`, `composerPicker`, and `modelSearch` to match colocated depth. All 56 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ComposerPickerDialog681.test.tsx`, `ComposerPickerDialog.advancedDisclosure.test.tsx`, `ComposerPickerDialog.catalogStates2092.test.tsx`, `ComposerPickerDialog.disclosureGroups.test.tsx`, `ComposerPickerDialog.modelSearch.test.tsx` | `src/components/ComposerPickerDialog681.test.tsx`, `ComposerPickerDialog.advancedDisclosure.test.tsx`, `ComposerPickerDialog.catalogStates2092.test.tsx`, `ComposerPickerDialog.disclosureGroups.test.tsx`, `ComposerPickerDialog.modelSearch.test.tsx` | None (no workflow or script names these five paths). |
| CLI Session Components (step 3) | Measured 5 files, 30 cases before move: all are CLI session picker, banner, and switcher component test suites in `src/components/`. Addressed `vi.mock('../../lib/cliSessions')`, `vi.mock('../../lib/api')`, `vi.mock('../../lib/cliSessionHop')`, and `vi.mock('../DaisyUI')` path resolution hazards in `CliSessionSwitcher.honestStates.test.tsx`. Adjusted relative imports for `CliSessionPicker`, `CliSessionRecoveryBanner`, `CliSessionSwitcher`, `DaisyUI`, `cliSessions`, `cliSessionHop`, `cliSessionRecovery`, and `api` to match colocated depth. All 30 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/CliSessionPicker.test.tsx`, `CliSessionRecoveryBanner.test.tsx`, `CliSessionRecoveryBanner499.test.tsx`, `CliSessionSwitcher.honestStates.test.tsx`, `CliSessionSwitcher.test.tsx` | `src/components/CliSessionPicker.test.tsx`, `CliSessionRecoveryBanner.test.tsx`, `CliSessionRecoveryBanner499.test.tsx`, `CliSessionSwitcher.honestStates.test.tsx`, `CliSessionSwitcher.test.tsx` | `.github/workflows/req138-session-hop.yml` (points to colocated `CliSessionPicker.test.tsx`). |
| Remote Sessions & RemoteSelect (step 3) | Measured 5 files, 28 cases before move: all are remote selection and session component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `RemoteSelect`, `RemoteSessionsPopup`, `RemoteSessionSwitcher`, `SettingsSheet`, `AgentSidebar`, `api`, `chatConnection`, `remoteHealth`, and `railSide` to match colocated depth. All 28 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/RemoteSelect.test.tsx`, `RemoteSessionSwitcher.openmuseSessions.test.tsx`, `RemoteSessionsPopup.test.tsx`, `RemoteSessionsPopupHealth.test.tsx`, `RemoteSessionsPopup1275.test.tsx` | `src/components/RemoteSelect.test.tsx`, `RemoteSessionSwitcher.openmuseSessions.test.tsx`, `RemoteSessionsPopup.test.tsx`, `RemoteSessionsPopupHealth.test.tsx`, `RemoteSessionsPopup1275.test.tsx` | None (no workflow or script names these five paths). |
| MessageRowActions (step 3) | Measured 3 files, 29 cases before move: all are message row actions component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `MessageRowActions`, `DaisyUI`, `ReadAloudButton`, `ChatMessageBubble`, `SettingsSheet`, `clipboard`, `responsivePrefs`, `actionRowLabels`, and `bubbleTheme` to match colocated depth; repathed relative `index.css` read in `MessageRowActions505.test.tsx`. All 29 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/MessageRowActions.test.tsx`, `MessageRowActions1241.test.tsx`, `MessageRowActions505.test.tsx` | `src/components/MessageRowActions.test.tsx`, `MessageRowActions1241.test.tsx`, `MessageRowActions505.test.tsx` | None (no workflow or script names these three paths). |
| GenerationsPanel (step 3) | Measured 3 files, 29 cases before move: all are generations panel component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `GenerationsPanel` and `api` to match colocated depth. All 29 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/GenerationsPanel.test.tsx`, `GenerationsPanel1354.test.tsx`, `GenerationsPanel.rawTransport1868.test.tsx` | `src/components/GenerationsPanel.test.tsx`, `GenerationsPanel1354.test.tsx`, `GenerationsPanel.rawTransport1868.test.tsx` | None (no workflow or script names these three paths). |
| AgentSidebar (step 3) | Measured 9 files, 37 cases before move: all are sidebar navigation and rail component test suites in `src/components/`. Adjusted relative imports for `AgentSidebar`, `DaisyUI`, `theme`, `railSeats`, `pinnedAgents`, `railHotkeys`, and `responsivePrefs` to match colocated depth; adopted behavioral filenames without ticket numbers (`AgentSidebar.addAgentRailSeats.test.tsx`, `AgentSidebar.osBlock.test.tsx`, `AgentSidebar.railActivity.test.tsx`, `AgentSidebar.routinesRailEntry.test.tsx`, `AgentSidebar.unpinPersistence.test.tsx`). All 37 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AgentSidebar.req171b.test.tsx`, `AgentSidebar.cliRail.test.tsx`, `AgentSidebar.cliRailActivity1784.test.tsx`, `AgentSidebar.hideUnhide.test.tsx`, `AgentSidebar.osBlock1224.test.tsx`, `AgentSidebar.railActivity601.test.tsx`, `AgentSidebar.req913.test.tsx`, `AgentSidebar.seatHealthPoll.test.tsx`, `AgentSidebar.test.tsx`, `AgentSidebar.unpinPersistence1216_1217.test.tsx` | `src/components/AgentSidebar.addAgentRailSeats.test.tsx`, `AgentSidebar.cliRail.test.tsx`, `AgentSidebar.cliRailActivity1784.test.tsx`, `AgentSidebar.hideUnhide.test.tsx`, `AgentSidebar.osBlock.test.tsx`, `AgentSidebar.railActivity.test.tsx`, `AgentSidebar.routinesRailEntry.test.tsx`, `AgentSidebar.seatHealthPoll.test.tsx`, `AgentSidebar.test.tsx`, `AgentSidebar.unpinPersistence.test.tsx` | `.github/workflows/req171b-add-agent-rail.yml` (points to colocated `AgentSidebar.addAgentRailSeats.test.tsx`). |
| LibraryScopeBar (step 3) | Measured 2 files, 5 cases before move: all are library scope bar component test suites in `src/components/`. Addressed `vi.mock('../../lib/api')` path resolution hazard in `LibraryScopeBar.teamScope1311.test.tsx`. Adjusted relative imports for `LibraryScopeBar` and `api` to match colocated depth. All 5 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/LibraryScopeBar.test.tsx`, `LibraryScopeBar.teamScope1311.test.tsx` | `src/components/LibraryScopeBar.test.tsx`, `LibraryScopeBar.teamScope1311.test.tsx` | None (no workflow or script names these two paths). |
| Composer Chrome Components (step 3) | Measured 4 files, 23 cases before move: all are composer chrome component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `ComposerSlashPopup`, `ComposerAttachChips`, `ComposerPluginsBadge`, `slashMenu`, `chatAttachments`, `chatPluginTools`, `currentAgent`, and `chromeOverlay` to match colocated depth. All 23 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ComposerSlashPopup.cli641.test.tsx`, `ComposerSlashPopup.test.tsx`, `ComposerAttachChips.test.tsx`, `ComposerPluginsBadge.test.tsx` | `src/components/ComposerSlashPopup.cli641.test.tsx`, `ComposerSlashPopup.test.tsx`, `ComposerAttachChips.test.tsx`, `ComposerPluginsBadge.test.tsx` | None (no workflow or script names these four paths). |
| ProvidersPane (step 3) | Measured 3 files, 15 cases before move: all are providers pane component test suites in `src/components/`. Addressed `vi.mock('../../lib/api')`, `vi.mock('../../lib/webgpuProvider')`, and `vi.mock('../settings/kernel')` path resolution hazards in `ProvidersPane.test.tsx`, `ProvidersPane.honestState1825.test.tsx`, and `ProvidersPane.zeroState1829.test.tsx`. Adjusted relative imports for `ProvidersPane`, `api`, and `openSettingsSheet` to match colocated depth. All 15 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ProvidersPane.test.tsx`, `ProvidersPane.honestState1825.test.tsx`, `ProvidersPane.zeroState1829.test.tsx` | `src/components/ProvidersPane.test.tsx`, `ProvidersPane.honestState1825.test.tsx`, `ProvidersPane.zeroState1829.test.tsx` | None (no workflow or script names these three paths). |
| RailContextMenu (step 3) | Measured 4 files, 15 cases before move: all are rail context menu component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `RailContextMenu`, `AgentSidebar`, `DaisyUI`, `railContextMenu`, `hiddenAgents`, `pinnedAgents`, `deletedRailIds`, and `cliRunState` to match colocated depth. All 15 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/RailContextMenu.test.tsx`, `RailContextMenuClamp.test.tsx`, `RailContextMenuReq82.test.tsx`, `RailContextMenuReq114.test.tsx` | `src/components/RailContextMenu.test.tsx`, `RailContextMenuClamp.test.tsx`, `RailContextMenuReq82.test.tsx`, `RailContextMenuReq114.test.tsx` | `.github/workflows/req209-rail-sections.yml` (points to colocated `RailContextMenu.test.tsx`). |
| AddBotMenu (step 3) | Measured 2 files, 17 cases before move: all are add bot menu component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `AddBotMenu` and `seatAvatar` to match colocated depth. All 17 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AddBotMenu1674.test.tsx`, `AddBotMenuAvatarResolver1869.test.tsx` | `src/components/AddBotMenu1674.test.tsx`, `AddBotMenuAvatarResolver1869.test.tsx` | None (no workflow or script names these two paths). |
| AgentPinGrid (step 3) | Measured 2 files, 8 cases before move: all are agent pin grid component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `AgentPinGrid`, `AgentSidebar`, and `pinnedAgents` to match colocated depth; repathed relative `index.css` read in `AgentPinGridResponsive.test.tsx`. All 8 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AgentPinGrid.test.tsx`, `AgentPinGridResponsive.test.tsx` | `src/components/AgentPinGrid.test.tsx`, `AgentPinGridResponsive.test.tsx` | None (no workflow or script names these two paths). |
| CliAgentsSettingsPane (step 3) | Measured 2 files, 17 cases before move: all are cli agents settings pane component test suites in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `CliAgentsSettingsPane`, `DaisyUI`, and `cssRules` to match colocated depth. Updated `.github/workflows/req157-cli-agents.yml`. Repaired stale `os-cli-hop-prefs` token assertion in `tests/unit/test_issue117_cli_settings_compact.py` to align with A-132/A-162 relocation to RailPane. All 17 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/CliAgentsSettingsPane.test.tsx`, `CliAgentsSettingsPane.pointerEvents1801.test.tsx` | `src/components/CliAgentsSettingsPane.test.tsx`, `CliAgentsSettingsPane.pointerEvents1801.test.tsx` | `.github/workflows/req157-cli-agents.yml` (points to colocated `CliAgentsSettingsPane.test.tsx`), `tests/unit/test_issue117_cli_settings_compact.py`. |
| AddAgentWizard (step 3) | Measured 1 file, 36 cases before move: wizard modal component test suite in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `AddAgentWizard`, `api`, `remotesCatalog`, `agentEdits`, and `api/types` to match colocated depth. Updated `.github/workflows/req166-workspace-binding.yml` and `.github/workflows/req171b-add-agent-rail.yml`. Updated docstring reference in `tests/unit/test_req109_add_agent_wizard.py`. All 36 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AddAgentWizard.test.tsx` | `src/components/AddAgentWizard.test.tsx` | `.github/workflows/req166-workspace-binding.yml`, `.github/workflows/req171b-add-agent-rail.yml`, `tests/unit/test_req109_add_agent_wizard.py`. |
| ChatMessageInput (step 3) | Measured 1 file, 8 cases before move: chat message textarea autocomplete and spark enhancements in `src/components/`. Addressed `vi.mock('../../lib/api')` path resolution hazard in `ChatMessageInput.test.tsx`. Adjusted relative imports for `ChatMessageInput`, `DaisyUI`, and `api` to match colocated depth. Updated docstring reference in `tests/unit/test_req127_codeblock_roundtrip.py`. All 8 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ChatMessageInput.test.tsx` | `src/components/ChatMessageInput.test.tsx` | `tests/unit/test_req127_codeblock_roundtrip.py`. |
| AgentWorkspaceBinding (step 3) | Measured 3 files, 16 cases before move: agent workspace binding, server directory picker, and folder capability test suites in `src/components/`. Addressed `vi.mock('../../lib/api')` path resolution hazards in `DirectoryPicker1256.test.tsx` and `SelectFolderDeadEnd1713.test.tsx`. Adjusted relative imports for `AgentWorkspaceBinding`, `agentWorkspace`, and `api` to match colocated depth. Updated `.github/workflows/req166-workspace-binding.yml` and test docstring in `src/pages/__tests__/ChatPage.1713FolderGate.test.tsx`. All 16 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AgentWorkspaceBinding.test.tsx`, `DirectoryPicker1256.test.tsx`, `SelectFolderDeadEnd1713.test.tsx` | `src/components/AgentWorkspaceBinding.test.tsx`, `DirectoryPicker1256.test.tsx`, `SelectFolderDeadEnd1713.test.tsx` | `.github/workflows/req166-workspace-binding.yml`, `webui/frontend/src/pages/__tests__/ChatPage.1713FolderGate.test.tsx`. |
| SupportCreated Cards (step 3) | Measured 3 files, 9 cases before move: natural language support card suites (`SupportCreatedBlueprintCard`, `SupportCreatedRoutineCard`, `SupportCreatedSeatingCard`) in `src/components/`. Addressed `vi.mock('../../lib/api')` and `vi.mock('../../lib/routines')` path resolution hazards in `SupportCreatedBlueprintCard.test.tsx`, `SupportCreatedRoutineCard.test.tsx`, and `SupportCreatedSeatingCard.test.tsx`. Adjusted relative imports for `SupportCreated*Card`, `supportNlBlueprint`, `supportNlRoutine`, `supportNlSeating`, `agentNotifications`, `routines`, and `api` to match colocated depth. Updated `.github/workflows/req158-nl-blueprints.yml`. All 9 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/SupportCreatedBlueprintCard.test.tsx`, `SupportCreatedRoutineCard.test.tsx`, `SupportCreatedSeatingCard.test.tsx` | `src/components/SupportCreatedBlueprintCard.test.tsx`, `SupportCreatedRoutineCard.test.tsx`, `SupportCreatedSeatingCard.test.tsx` | `.github/workflows/req158-nl-blueprints.yml`. |
| Chat Interactive Cards & Popups (step 3) | Measured 3 files, 10 cases before move: interactive card and popup suites (`QuestionCard`, `TeammateTaskCard`, `ToolCallPopup`) in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `QuestionCard`, `TeammateTaskCard`, `ToolCallPopup`, `safety`, `teammateTask`, `teamRosters`, and `api` to match colocated depth. Updated path reference in `docs/qa/ISSUE-221-ask-user.md`. All 10 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/QuestionCard.test.tsx`, `TeammateTaskCard.test.tsx`, `ToolCallPopup.test.tsx` | `src/components/QuestionCard.test.tsx`, `TeammateTaskCard.test.tsx`, `ToolCallPopup.test.tsx` | `docs/qa/ISSUE-221-ask-user.md`. |
| Banners, Badges & Interactive Chips (step 3) | Measured 5 files, 27 cases before move: UI indicator, banner, and chip component test suites (`DemoTourBanner`, `DisclosureChevron`, `RunningStopBadge`, `RuntimeBanner`, `SuggestionChips`) in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `DemoTourBanner`, `DisclosureChevron`, `RunningStopBadge`, `RuntimeBanner`, `SuggestionChips`, `CompactSummaryCard`, `SystemPreloadPill`, `scenarios`, and `runtimeMode` to match colocated depth. All 27 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/DemoTourBanner.test.tsx`, `DisclosureChevron.test.tsx`, `RunningStopBadge.test.tsx`, `RuntimeBanner.test.tsx`, `SuggestionChips.test.tsx` | `src/components/DemoTourBanner.test.tsx`, `DisclosureChevron.test.tsx`, `RunningStopBadge.test.tsx`, `RuntimeBanner.test.tsx`, `SuggestionChips.test.tsx` | None (no workflow or script names these five paths). |
| Chat Line Components (step 3) | Measured 4 files, 17 cases before move: chat log separator, inter-bot hop line, IRC notice row, and quoted reply components (`ChatLogMarkers`, `InterBotLine`, `IrcNoticeLine`, `QuotedReply`) in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `ChatLogMarkers`, `InterBotLine`, `IrcNoticeLine`, `QuotedReply`, `interBot`, and `replyQuote` to match colocated depth; repathed relative `index.css` read in `QuotedReply.test.tsx`. All 17 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ChatLogMarkers.test.tsx`, `InterBotLine.test.tsx`, `IrcNoticeLine.test.tsx`, `QuotedReply.test.tsx` | `src/components/ChatLogMarkers.test.tsx`, `InterBotLine.test.tsx`, `IrcNoticeLine.test.tsx`, `QuotedReply.test.tsx` | None (no workflow or script names these four paths). |
| Compacted Card Context Menu & Summary Cards (step 3) | Measured 3 files, 31 cases before move: compacted card context menu, compact summary card, and system preload pill suites (`CompactedCardContextMenu`, `CompactSummaryCard`, `SystemPreloadPill`) in `src/components/` with zero `vi.mock` hazards. Adjusted relative imports for `CompactedCardContextMenu`, `CompactSummaryCard`, `SystemPreloadPill`, `SettingsSheet`, and `compactedCardMenu` to match colocated depth. Updated `.github/workflows/req213-compacted-card-menu.yml`. All 31 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/CompactedCardContextMenu.test.tsx`, `CompactSummaryCard.test.tsx`, `SystemPreloadPill.test.tsx` | `src/components/CompactedCardContextMenu.test.tsx`, `CompactSummaryCard.test.tsx`, `SystemPreloadPill.test.tsx` | `.github/workflows/req213-compacted-card-menu.yml`. |
| AgentCalendarView (step 3) | Measured 5 files, 59 cases before move: all are agent calendar view component test suites in `src/components/`. Addressed `vi.mock('../../lib/routines')` path resolution hazard in `AgentCalendarView.add513.test.tsx`. Adjusted relative imports for `AgentCalendarView`, `AgentSidebar`, and `routines` to match colocated depth. All 59 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/AgentCalendarView.test.tsx`, `AgentCalendarView.add513.test.tsx`, `AgentCalendarView.editorLayering1754.test.tsx`, `AgentCalendarView.req913.test.tsx`, `AgentCalendarView.routinesOperations.test.tsx` | `src/components/AgentCalendarView.test.tsx`, `AgentCalendarView.add513.test.tsx`, `AgentCalendarView.editorLayering1754.test.tsx`, `AgentCalendarView.req913.test.tsx`, `AgentCalendarView.routinesOperations.test.tsx` | None (no workflow or script names these five paths). |
| ComputerControl, PrOpened, RateLimit & SubagentFanOut (step 3) | Measured 4 files, 22 cases before move: computer control stub, pull request opened card, rate limit status line, and subagent fan-out block component test suites in `src/components/`. Addressed `vi.mock('./settings/kernel')` path resolution hazard in `RateLimitStatusLine.test.tsx`. Adjusted relative imports for `ComputerControlStub`, `PrOpenedCard`, `RateLimitStatusLine`, `SubagentFanOutBlock`, `chromeOverlay`, `prOpened`, `providerRateLimits`, `dynamicSubagents`, and `subagentFanOut` to match colocated depth. Updated `.github/workflows/req80-routines.yml`. All 22 cases preserved 1:1 with identical assertions and describe paths. | `src/components/__tests__/ComputerControlStub.test.tsx`, `PrOpenedCard.test.tsx`, `RateLimitStatusLine.test.tsx`, `SubagentFanOutBlock.test.tsx` | `src/components/ComputerControlStub.test.tsx`, `PrOpenedCard.test.tsx`, `RateLimitStatusLine.test.tsx`, `SubagentFanOutBlock.test.tsx` | `.github/workflows/req80-routines.yml`. |

Notes on that batch, recorded so the next one does not re-derive them:

* **Filenames were not renamed.** The convention is
  `test_<behavior>[_when_<condition>]`, but a rename is a second, independent
  blast radius on nodeids on top of the move's own. Keeping them separate is what
  makes the batch reviewable, so the naming work stays its own batch.
* **`tests/services/__init__.py` was deleted** with the last test in that
  directory. It was the only package marker among the test trees
  (`tests/views/` is the only other), nothing imported it, and leaving it would
  leave a package whose sole content is a directory that holds no tests.
* **`tests/utils/` was deliberately NOT migrated.** It looks like the obvious next
  small batch, and it is the wrong one: `pyproject.toml`, `scripts/coverage_ratchet.py`
  and `tests/core/test_coverage_ratchet.py` all use `pytest tests/utils` as the
  deliberately-narrow suite whose low `TOTAL` proves a ratchet cannot be satisfied
  by one directory. Moving it changes that premise, and the issue's queue step 2
  says a measured-runner change is repaired in its own focused change first.
* **Historical records were left alone.** `docs/debt/qa-wave3-*.md` and
  `docs/archive/FEATURE_STATUS_2026-06-10.md` cite the old paths. They are audits
  of what was true when they were written; rewriting an audit's record is worse
  than a stale citation in an archive.

Notes on the mcp and views batches:

* **Four AST passes over `tests/views` disagreed with each other, and the first
  two were wrong.** The narrowest question is the one that can be checked by
  reading: does the file text mention `client`, `django_db`, `reverse(` or
  `wsgi` at all? Pass 1 matched the literal word `client`, so
  `test_agent_profile_api.py` — titled "API tests", every case driving a routed
  GET — looked free of both the database and a request. Pass 2 measured per case
  but reused that pattern and then grouped by a file-level grep, which filed 32
  files with `0/N` clean cases under "mover candidates". The lesson for the next
  batch: **measure the property the boundary turns on, per case, and let a
  borderline file stay put.** A file left in place costs one line of residual; a
  routed request under `tests/unit/` costs the convention its meaning.
* **Five of the seven moved files reached the repo root through
  `Path(__file__).resolve().parents[2]`**, which is `tests/views/` and becomes
  `tests/unit/views/`. Unchanged, all five fail with a missing static asset — the
  relative-path hazard the issue names. Bumping the index is the whole fix, and
  the 17 red tests are what proved it was needed rather than assumed.
* **`test_health_probe_throttle.py` was measured and left in `tests/views/`.**
  Its 16 cases are otherwise clean, but it calls `APIRequestFactory`, which
  resolves a URL through the Django URLconf. That is a routed request, so it is
  integration by the issue's own wording, and one clean-looking file is not worth
  bending the definition for.

## Batch: the `tests/utils` family (#2091)

**Read the note above this section first.** The batch log's `tests/utils` bullet
says the family was *deliberately not migrated*. That note is written on the trunk
and is kept verbatim; this branch migrated the family anyway, on this branch, hours
before that note was written. The disagreement is recorded rather than resolved
here, because #2091's sequencing is the owning lane's call and not this lane's —
the divergence note at the foot of this section names who decides.

Six files, one domain claim each, moved with `git mv` and no content edit:

| Before | After | Boundary it actually exercises |
| --- | --- | --- |
| `tests/utils/test_comfyui_avatar_path.py` | `tests/unit/avatars/test_comfyui_avatar_path.py` | One path-normalising function and a client whose transport is faked; no DB, route or browser. |
| `tests/utils/test_dotenv_load.py` | `tests/unit/config/test_dotenv_load.py` | Isolated `.env` loading against a tmp path. |
| `tests/utils/test_env_utils.py` | `tests/unit/config/test_env_utils.py` | Environment assembly, including one assertion made in a child interpreter; no service is contacted. |
| `tests/utils/test_extract_chat_id.py` | `tests/unit/chat/test_extract_chat_id.py` | One pure parsing function. |
| `tests/utils/test_is_valid_message.py` | `tests/unit/chat/test_is_valid_message.py` | One pure predicate. |
| `tests/utils/test_truncate_bad_tokens.py` | `tests/unit/chat/test_truncate_bad_tokens.py` | One truncation function. |

What the batch proves, and how: whole-tree `--collect-only` nodeid set before and
after is identical in size (**11189 both times**), the diff is exactly 66 removed and
66 added nodeids, and the set of test ids *after the file path* is unchanged — none
lost, none gained. `git diff -M` reports the six files as renames with **0 insertions
and 0 deletions**, so no assertion, fixture or skip marker was edited along with the
path. `tests/utils/` had no `conftest.py` of its own, and the moved files therefore
keep the same inherited `tests/conftest.py`.

Two stale references to the retired path were corrected, and the historical
quotations of it were deliberately left alone: the developer hint in
`tests/core/test_coverage_ratchet.py` and this file's family list. The rationale
comments in `scripts/coverage_ratchet.py`, `pyproject.toml` and `docs/debt/` quote what
was run on the day they were written; rewriting those would falsify the record.

### The two divergent batches, and how each resolved on 2026-10-06

Two batches in this branch's history disagree with the trunk's batch log. Both are
recorded here rather than silently dropped, because in each case one side carries
work and the other carries the newer decision.

* **the shipped-static-asset family — resolved to the trunk's path.** This branch
  moved four static-asset XSS files to `tests/contracts/static_assets/`; the trunk
  moved the same four to `tests/unit/views/` (the "views (first slice)" row above).
  The merge resolved to `tests/unit/views/`, keeping the trunk's copies
  byte-identical, because that is the placement its own `FEATURE_STATUS.md` citation
  and batch row describe, and it is the newer of the two. This branch's
  `tests/contracts/static_assets/` copies are gone; nothing in them differed from the
  trunk's apart from a root-anchor comment whose text describes a move that no longer
  happened, so carrying it over would have been a false comment. This branch's
  #2091 static-asset commit stays in history and can be restored.
* **the `tests/utils` family — kept as this branch moved it, divergence recorded.**
  Both decisions are live: the family is at `tests/unit/{avatars,chat,config}/` here
  and at `tests/utils/` on the trunk. Nothing mechanical breaks either way — the
  `tests/utils` premise in `scripts/coverage_ratchet.py`, `pyproject.toml` and
  `tests/core/test_coverage_ratchet.py` appears only in prose and in a docstring, and
  no workflow or pytest configuration selects that path — so this is a sequencing
  judgement, not something a test can decide. Decider: the #2091 owner (accessories
  lane) through the delivery lead. If the answer is that the family stays put, the
  whole revert is to restore `tests/utils/` from the trunk and delete the three
  `tests/unit/` directories.

Notes on the frontend component batches (step 3):

* **`vi.mock()` paths resolve against the test file, not the module under test.**
  They are not import statements, so a move that rewrites only `from` clauses
  leaves every mocked collaborator pointing one directory too high — and a
  `vi.mock` of a path that does not resolve is silently inert rather than an
  error, so the suite keeps collecting and simply talks to the real modules. In
  the RoutineEditorDialog batch that turned **19 of 59** cases red with no
  collection and no import error to explain it. A moved test file's path audit has
  to cover `vi.mock(` specifiers as well as imports.
* **A path rewrite has to leave test fixture values alone.** Rewriting
  `from '../../lib/'` and then grepping for leftovers also matches
  `target: { value: '../../etc/passwd' }`, which is a **value under test** — a
  traversal-rejection fixture, not a module path. Rewriting it would have made
  the assertion meaningless while looking tidier.
* **The one source-contract file in the RoutineEditorDialog family went to
  `src/__tests__/contracts/`, not next to its component.** It reads component
  source with `readFileSync` and asserts that no component re-declares a
  `ROUTINE_TRIGGER_*` constant; no runtime assertion can see a duplicated
  literal, which is the contracts layer by the issue's own definition. It moved
  two levels deeper, so its `join(HERE, '..')` for the components directory
  needed a second `'..'`. It keeps the `1824` suffix in its name: it is a frozen
  invariant pin whose nodeid appears in landed acceptance evidence, so renaming
  it would break a reference the issue's own history depends on. The eight
  rendered-DOM siblings did lose their ticket suffixes, because nothing outside
  their own history refers to them.


## Public alpha source test boundary

The public source export contains the product tests and generic source QA helpers. It does not distribute historical screenshots, recording artifacts, private operator guidance, historical demo hosting or private mirror/push workflows. Those original evidence-specific tests remain part of the private development and release process; their omission is not a passing test result.

Public-contract adaptations:
- `test_goal_doctor_smoke.py`: private AGENTS doc omitted; retain synthetic TOC and CLI functional/security tests.
- `test_deploy_demo_site.py`: optional historical demo hosting deployment withheld; normal source/Docker install unaffected.
- `test_mirror_drift_gate.py`: private mirror CI workflow and remote branch gate not shipped.
- `test_mirror_snapshot.py`: private repository mirror/export implementation not shipped; source privacy detector and independent stage scan retained.
- `test_mirror_sync_script.py`: private mirror synchronization/push automation not shipped.
- `test_req102_readme_rewrite.py`: public concise front door and metadata; preserve source seat taxonomy, link resolution and secret detector.
- `test_req136_announce.py`: historical announcement, poster, GIF and private release workflow requirements.
- `test_req156_readme.py`: replace private demo example assertions with actual compose; preserve four-row taxonomy.
- `test_req79_survival_self_update.py`: retain feature status and all session behavior assertions, private request doc omitted.
- `test_req882_demo_site_mocked_inference.py`: only historical spec/deploy assertions kept private; five app mock inference/consent behavior tests unchanged.
- `test_req97_readme_demos.py`: private-only poster, GIF, screenshot and historical recording checks; public credential canary and visual export guard retained.
- `test_req97_readme_gif_showcase.py`: preserve original detector canary; verify public docs/absence of historical media.
- `test_screenshot_registry.py`: preserve three independent functional/security checks; private capture registry assertions retained outside public source.
- `test_serve_demo_site.py`: omitted historical static demo hosting wrapper only (normal SPA/build tested separately).

The retained tests continue to check source kind taxonomy, real metadata and relative links, credential detection canaries, mobile navigation, CSP, CLI process isolation, session recovery and mocked-inference behavior. The independent public release audit must still scan the exact export; these source tests are not a substitute for privacy review or actual browser/native-provider acceptance.
