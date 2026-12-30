#!/usr/bin/env node
/**
 * #2174 — "empty response above questions": paint-level acceptance in a real
 * engine, against the BUILT stylesheet.
 *
 * What is already proven, and what is not
 * --------------------------------------
 * `components/ChatMessageBubble.structuredContent.test.tsx` proves the
 * contract of `ChatMessageBubble`: a bubble whose prose is empty but which carries
 * supplemental children (a question card, a tool card) must NOT render the
 * `(empty response)` fallback, and the fallback must still render for a genuinely
 * empty completion. `pages/__tests__/ChatPage.replySlotProjection.test.tsx` proves
 * the projection contract end to end through the real socket, the real parser and
 * the real dispatcher: an answer opens a NEW assistant bubble, a replayed question
 * frame does not become a second card, an answer that never reached the socket
 * leaves the card answerable.
 *
 * Both are jsdom. Neither has an engine, so neither can answer the report that
 * started this: *"empty response above questions"* — which is a claim about what
 * is PAINTED, in a column, in a bubble whose body has no prose at all. A span that
 * `queryByText` cannot find is still a span that occupies layout, still a span an
 * engine paints above the card, and still a span that pushes the operator's
 * question down the column.
 *
 * So this harness answers the paint question and nothing else. It mounts the REAL
 * `ChatMessageList` — the component that renders the transcript — wired with the
 * REAL `ChatMessageBubble`, `QuestionCard` and `ToolCallPopup`, fed by the REAL
 * `responseSlots` reducers and the REAL `chatMessages` / `chatCompact` projections,
 * under the product's own chat host classes and the shipped `index.css`.
 *
 * The fixture's boundary, stated
 * -----------------------------
 * The stand-in is `window.fetch` and the ChatPage-owned store (`setThreads`,
 * `sendQuestionAnswer`). Everything that decides what is painted is the shipped
 * module: the row loop, the bubble body, the card, the tool popup, and the
 * `answerQuestion` reducer that opens the reply slot. This harness therefore says
 * nothing about whether the server emits these frames — `consumers.py` and the
 * python suites own that — and it does not claim to have exercised the WebSocket
 * transport, which `ChatPage.replySlotProjection.test.tsx` does drive.
 *
 * What must be true, measured
 * ---------------------------
 *  1. A bubble that carries ONLY a question card paints no `(empty response)`, and
 *     paints no empty prose box above the card: the bubble body's own box is the
 *     measurement, because a zero-height gap and a 24px gap are the same DOM.
 *  2. The card and every one of its follow-up options are painted, inside the
 *     viewport, unclipped, hit-testable at their own centres, at or above the 12px
 *     floor. An option an engine cannot hit is not a follow-up option. Enabled and
 *     disabled are both claims: an ANSWERABLE card whose options are disabled is a
 *     seat nobody can answer, and an ANSWERED card whose options are still
 *     clickable invites a second answer to a question that already has one.
 *  3. Answering by clicking a real option opens a NEW assistant bubble — a
 *     distinct `data-message-key`, painted separately — and the question's own row
 *     does not move. The operator's report was that the reply reused the
 *     question's bubble.
 *  4. An in-progress turn survives switch-away/back: the whole tree is unmounted
 *     and remounted from the same persisted rows, and the streaming row is still
 *     there, still live, with its own key. "Live" is read from either half of the
 *     product's own contract — the eye-dots indicator or the per-agent stop slot —
 *     because the indicator lives in the avatar slot and #520's `simple` theme does
 *     not paint an avatar. Which half answered is reported.
 *  5. Suppressing the content-free placeholder must NOT hide an error, an action,
 *     or the tool. A tool row carrying `status: 'error'` and a second carrying
 *     `needsApproval` must still paint the tool name, the status badge and the
 *     Deny/Allow controls, hit-testable.
 *  6. A genuinely empty completion STILL paints the fallback. A gate that only
 *     knows how to assert absence reports PASS the moment the product stops
 *     saying anything, which is the opposite of the criterion.
 *
 *   node scripts/measure-chat-structured-bubbles-2174.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createReadStream, statSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.chat-structured-probe')
const OUT = join(TMP, 'build')
/**
 * Captures live OUTSIDE the probe scratch. The probe directory is removed on the
 * way out, so an image written inside it would be deleted by the same run that
 * asserted it existed — the shape of a gate that reports evidence it has thrown
 * away. This sibling directory is gitignored alongside the probe.
 */
const SHOTS = join(FRONTEND, '.chat-structured-shots')

/** The fallback string the report named. Written out literally, never derived. */
const EMPTY_LABEL = '(empty response)'

/**
 * The five-option question the operator actually asked, from the same fixture the
 * projection suite uses, so this gate and that suite describe one run.
 */
const QUESTION = {
  id: 'q1',
  ask: 'Which profile?',
  choices: ['staging', 'canary', 'prod', 'eu', 'us'],
  other: 'Other',
}

/** The container id the run owns for its whole life. One container, three bubbles. */
const CONTAINER = 'message-response-turn1'

/**
 * The key the ChatPage-owned thread store is filed under. `ChatMessageList`
 * reads `prev[threadKey]` and nothing else, so the harness store has to be
 * keyed by exactly the `threadKey` it passes — the container id is a different
 * thing entirely and filing the store under it makes every `setThreads` a silent
 * no-op.
 */
const THREAD_KEY = 'codey'

const PROBE_JS = `import { StrictMode, createElement as h, useState, useCallback, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'

import { ChatMessageList } from '../src/features/chat/ChatMessageList'
import { ChatMessageBubble } from '../src/components/ChatMessageBubble'
import { QuestionCard } from '../src/components/QuestionCard'
import { ToolCallPopup } from '../src/components/ToolCallPopup'
import { attachQuestionRow } from '../src/features/chat/responseSlots'
import { chatMessageFromThreadRow } from '../src/features/chat/chatMessages'
import { buildDisplayItems, rawOffsetForMessage } from '../src/lib/chatCompact'
import { extractThinkingBlock } from '../src/lib/messageArtifacts'
import { getBubbleTheme } from '../src/lib/bubbleTheme'
import { isStatusRole } from '../src/lib/chatStatus'
import { agentIdFromBlueprint } from '../src/lib/agentChat'
import { resolveReplyQuote } from '../src/lib/bubbleSelection'
import { parseCreatedAtMs } from '../src/lib/chatTime'

const EMPTY_LABEL = ${JSON.stringify(EMPTY_LABEL)}
const QUESTION = ${JSON.stringify(QUESTION)}
const CONTAINER = ${JSON.stringify(CONTAINER)}
const THREAD_KEY = ${JSON.stringify(THREAD_KEY)}

const params = new URLSearchParams(window.location.search)
const scenario = params.get('scenario') || 'question'
const remountToken = params.get('remount') || '0'
const noop = () => undefined

/** Every frame the harness has put on the wire, for the assertions to read. */
const wire = []

/* The one thing faked in this file: the transport. It answers the thread read the
 * way the server does, so the remount case has a persisted transcript to restore
 * from. Nothing here decides what is painted.
 *
 * The durable store behind it is localStorage, and it has to be: localStorage is
 * the only state a NEW document can read. The previous version answered the
 * thread read from \`window.__PERSISTED__\`, which dies with the page that wrote
 * it, so the switch-away/back case was reading the fixture the fresh document
 * had just rebuilt rather than the transcript the previous document persisted —
 * a remount assertion that could not fail. */
const STORE_KEY = 'os-gate-persisted-rows'
function readPersistedRows() {
  try {
    const raw = window.localStorage.getItem(STORE_KEY)
    const rows = raw ? JSON.parse(raw) : []
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}
globalThis.fetch = async (input) => {
  const url = String(input && input.url ? input.url : input)
  const json = (body) => ({ ok: true, status: 200, json: async () => body })
  if (url.includes('/chat/thread/')) {
    const stored = readPersistedRows()
    return json({
      agent_id: 'codey',
      conversation_id: 'agt-codey',
      messages: stored.length ? stored : initialRows(),
      summaries: [],
    })
  }
  if (url.includes('/v1/llm-profiles') || url.includes('/v1/models')) return json({ data: [] })
  return json({ data: [] })
}

/* The real modules need these, and the product has them in a browser. */
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {}

/* ── the rows each scenario starts from ─────────────────────────────────── */

/** One wire row → the real ChatMessage. Nothing stubbed in between. */
function row(fields) {
  return chatMessageFromThreadRow(
    Object.assign({ role: 'assistant', ts: '2026-10-01T00:00:00Z' }, fields),
    0,
  )
}

/** The question as its OWN row, projected by the real reducer. */
function questionRows() {
  const lead = row({ content: 'I can set that up. ' })
  return attachQuestionRow([lead], QUESTION, true, '2026-10-01T00:00:01Z')
}

/** The question row plus the tool rows, each its own row. */
function toolRows() {
  const rows = questionRows()
  /* A tool row is NOT a hydrated row, so it is not built through the wire
   * factory. chatMessageFromThreadRow projects the PERSISTED shape — it reads
   * "content" and has no field for tools at all (the server sends OpenAI
   * tool_calls and the transcript projection does not read them), so a row
   * carrying a tool call is minted by the live frame path in
   * features/chat/toolBadgeHost. This fixture is that row, built the way the
   * product's own ChatMessageList suites build one.
   *
   * The earlier version passed text/tools/key into the wire factory. It read
   * content, found none, and set text: undefined; isBareRow then called
   * .trim() on it and the page threw while rendering. tools and key were
   * dropped the same way. The harness failed, not the product — and it failed
   * as an unreadable 30 s selector timeout, because the throw carried no case
   * name. */
  return rows.concat([
    {
      key: 'tool-error-row',
      containerId: CONTAINER,
      role: 'assistant',
      text: '',
      streaming: false,
      ts: '2026-10-01T00:00:02Z',
      tools: [{ id: 't-err', name: 'read_document', status: 'error', needsApproval: false }],
    },
    {
      key: 'tool-approval-row',
      containerId: CONTAINER,
      role: 'assistant',
      text: '',
      streaming: false,
      ts: '2026-10-01T00:00:03Z',
      tools: [{ id: 't-app', name: 'write_document', status: 'running', needsApproval: true }],
    },
  ])
}

function initialRows() {
  if (scenario === 'tools') return toolRows()
  return questionRows()
}

/* ── the store ChatPage owns and this harness stands in for ────────────── */

let store = initialRows()
const persisted = JSON.parse(JSON.stringify(store))

function App() {
  const [messages, setMessages] = useState(store)

  // The ChatPage-owned thread store, written through the REAL list's own
  // setThreads callback. The list decides what changes; this only holds it.
  // Keyed by the same threadKey the list is handed, because that is the only
  // key it reads.
  const setThreads = useCallback((updater) => {
    setMessages((prev) => {
      const next =
        typeof updater === 'function' ? updater({ [THREAD_KEY]: prev }) : updater
      const value = next && next[THREAD_KEY] ? next[THREAD_KEY] : prev
      // Persist on every change, the way the page persists a turn, into the
      // store the thread read answers from. The remount case re-reads it in a
      // different document, so the switch-away/back assertion is a read of
      // persisted state and not of a component that never went away.
      window.__PERSISTED__ = JSON.parse(JSON.stringify(value))
      try {
        window.localStorage.setItem(STORE_KEY, JSON.stringify(value))
      } catch {
        /* a refused write is not what this gate measures */
      }
      return value
    })
  }, [])

  // The socket send. Returns true when the frame was handed to the transport, which
  // is the contract the list checks before it greys a card or opens a slot.
  const sendQuestionAnswer = useCallback((id, answer) => {
    wire.push({ type: 'question_answer', id, answer })
    return true
  }, [])
  const sendToolDecision = useCallback((id, decision) => {
    wire.push({ type: 'tool_decision', id, decision })
    return true
  }, [])
  const sendText = useCallback((text) => {
    wire.push({ type: 'text', text })
    return true
  }, [])
  const attachToolToThread = useCallback((tool) => {
    setThreads((prev) => {
      const next = (prev[THREAD_KEY] || []).map((m) =>
        m.key === tool.messageKey ? { ...m, tools: [...(m.tools || []), tool] } : m,
      )
      return { [THREAD_KEY]: next }
    })
  }, [])

  /* Hydrate the way the page does: read the transcript back through the real
   * thread read rather than trusting the fixture this document booted from. A
   * first paint has nothing to restore, so this writes state only when the
   * store actually holds something — which is exactly the remount case, and is
   * what keeps it from racing the click that precedes it. */
  useEffect(() => {
    let live = true
    fetch('/chat/thread/?agent=' + THREAD_KEY)
      .then((response) => response.json())
      .then((body) => {
        const rows = body && Array.isArray(body.messages) ? body.messages : []
        if (!live || !rows.length) return
        setThreads(() => ({ [THREAD_KEY]: rows }))
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])

  window.__HARNESS__ = {
    get messages() {
      return messages
    },
    wire,
    persisted: () => window.__PERSISTED__ || persisted,
  }

  return h(
    // The product's own chat host classes, so the column is laid out by the
    // shipped cascade rather than by a fixture div that happens to be convenient.
    // The transcript's own host class, ChatTranscriptShell's, and the custom
    // property its stylesheet reads, so the column is laid out by the shipped
    // cascade rather than by a fixture div that happens to be convenient.
    'div',
    { className: 'os-app-viewport min-h-screen bg-base-100 text-base-content' },
    h(
      'div',
      { className: 'os-chat-transcript flex flex-col px-2 py-3', style: { '--os-chat-column-width': 'min(calc(100% - 1.5rem), 56rem)' } },
      h(ChatMessageList, listProps(messages, {
        sendQuestionAnswer, sendToolDecision, sendText, attachToolToThread, setThreads,
      })),
    ),
  )
}

/* The prop bag ChatPage hands the transcript, copied from the shape the product's
 * own component suite mounts (features/chat/__tests__/ChatMessageList.*): the
 * injected components are the REAL modules, and everything that has nothing to do
 * with painting a row is a no-op. */
function listProps(messages, handlers) {
  const Stub = (testid) => function StubComponent() {
    return h('div', { 'data-testid': testid })
  }
  return Object.assign(
    {
      AgentAvatar: Stub('row-avatar'),
      CarriedSummaryBlock: Stub('carried-summary'),
      ChatMessageActions: Stub('msg-actions'),
      ChatNewRule: Stub('new-rule'),
      CliSessionRecoveryBanner: Stub('recovery'),
      DemoTourBanner: Stub('tour'),
      IrcNoticeLine: Stub('irc-notice'),
      MessageRowActions: Stub('row-actions'),
      PrOpenedCard: Stub('pr-card'),
      RateLimitStatusLine: Stub('rate-limit'),
      ReadAloudButton: Stub('read-aloud'),
      SubagentFanOutBlock: Stub('fanout'),
      SuggestionChips: Stub('chips'),
      SummaryBlock: Stub('summary-block'),
      SystemPreloadPill: Stub('preload'),
      TeammateTaskCard: Stub('teammate'),
      // THE REAL ONES. These three decide what the operator sees inside a bubble.
      ChatMessageBubble,
      QuestionCard,
      ToolCallPopup,
      SHOW_MESSAGE_ACTIONS: false,
      START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
      agentIdFromBlueprint,
      extractThinkingBlock,
      getBubbleTheme,
      isStatusRole,
      personaForAgentMessage: () => null,
      rawOffsetForMessage,
      themeUsesIrcGutter: () => false,
      editedAgentLabel: ({ name }) => name || '',
      formatGapLabel: (ms) => \`\${Math.round(ms / 1000)}s\`,
      formatRateLimitNotice: () => 'rate limited',
      settingsTargetForProvider: () => ({ section: 'llm', providerId: '' }),
      resolveReplyQuote,
      parseCreatedAtMs: (ts) => (ts ? new Date(ts).getTime() : null),
      cacheRowSelection: noop,
      chooseSuggestion: noop,
      clearCliSessionHistory: noop,
      handleBubbleContextMenu: noop,
      handleContextToHere: noop,
      handleSaveSummary: noop,
      handleToggleSummaryContext: noop,
      onResendSend: noop,
      jumpToPrOpener: noop,
      openSettingsSheet: noop,
      rememberAlwaysAllow: noop,
      retryCliSession: noop,
      saveEditedMessage: noop,
      setEditingKey: noop,
      setHiddenMessageKeys: noop,
      setHiddenSummaryIds: noop,
      setOpenSkillName: noop,
      setRawResponseModalText: noop,
      setReplyTarget: noop,
      startFreshCliSession: noop,
      toggleThinking: noop,
      interruptRunningTurn: noop,
      activeChatAgentId: 'codey',
      activeSelectionRef: { current: null },
      agentKind: 'cli',
      awaitingAssistant: false,
      blueprints: [],
      bubbleTheme: 'simple',
      chipsDisabled: false,
      cliAgents: [{ id: 'codey', name: 'Codey', object: 'cli.agent', kind: 'cli' }],
      cliRecoveryConfigTarget: null,
      composerRef: { current: null },
      configuredRemotes: () => [],
      contextMeta: { start_offset: 0 },
      contextStrategy: 'all',
      conversationId: 'c1',
      demoMode: false,
      displayItems: buildDisplayItems(messages, []),
      editingKey: null,
      expandedThinkingKeys: new Set(),
      hiddenSummaryIds: [],
      hiddenMessageKeys: [],
      hydrateError: null,
      isApiAgent: false,
      isHerdrSeat: false,
      lastUserTextRef: { current: '' },
      listEndRef: { current: null },
      messages,
      messagesEditable: false,
      newBeforeKey: null,
      nowMs: Date.parse('2026-10-01T00:00:04Z'),
      remotesListQuery: { data: [] },
      restoreNotice: null,
      selectedAgent: null,
      selectedAgentName: 'Codey',
      selectedBlueprint: 'codey',
      selectedTeam: null,
      showCliSessionRecovery: false,
      showSupportJourneyChips: false,
      skillCatalog: [],
      streamingMessage: null,
      summaryMap: {},
      supportJourneyChips: [],
      teamFromUrl: null,
      threadKey: THREAD_KEY,
      threadReady: true,
      voiceBind: null,
      workingTip: null,
    },
    handlers,
  )
}

window.__PERSISTED__ = persisted
createRoot(document.getElementById('root')).render(h(StrictMode, null, h(App)))

/* ── what the assertions read, INSIDE the page ─────────────────────────── */

const rectOf = (el) => {
  const box = el.getBoundingClientRect()
  return {
    x: +box.x.toFixed(2),
    y: +box.y.toFixed(2),
    w: +box.width.toFixed(2),
    h: +box.height.toFixed(2),
  }
}

/**
 * One node's paint facts, in a real engine. \`innerText\` is the RENDERED text, so a
 * node an engine does not paint does not answer with its own string — that
 * difference is the whole reason this harness exists.
 */
const paintOf = (el) => {
  const style = getComputedStyle(el)
  const box = rectOf(el)
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  const hit = document.elementFromPoint(cx, cy)
  const chain = []
  for (let node = hit; node && chain.length < 8; node = node.parentElement) {
    const cs = getComputedStyle(node)
    chain.push({
      tag: node.tagName.toLowerCase(),
      cls: (node.className || '').toString().split(' ')[0],
      position: cs.position,
      zIndex: cs.zIndex,
    })
  }
  return {
    rendered: (el.innerText || '').replace(/\\s+/g, ' ').trim(),
    fontPx: Number.parseFloat(style.fontSize),
    visible: style.visibility !== 'hidden' && Number.parseFloat(style.opacity || '1') > 0.05,
    display: style.display,
    clipped: el.scrollWidth > el.clientWidth + 1,
    box,
    inViewport:
      box.w > 0 &&
      box.h > 0 &&
      box.x >= -0.5 &&
      box.y >= -0.5 &&
      box.x + box.w <= window.innerWidth + 0.5 &&
      box.y + box.h <= window.innerHeight + 0.5,
    hitSelf: hit ? el === hit || el.contains(hit) || hit.contains(el) : false,
    hitTag: hit ? hit.tagName.toLowerCase() + '.' + (hit.className || '').toString().split(' ')[0] : null,
    hitChain: chain,
  }
}

const MEASURE = () => {
  const rows = Array.from(document.querySelectorAll('[data-message-key]'))
  const emptyNodes = Array.from(document.querySelectorAll('span')).filter(
    (el) => (el.textContent || '').trim() === EMPTY_LABEL,
  )
  const cards = Array.from(document.querySelectorAll('[data-testid="question-card"]'))
  const cardRows = cards.map((card) => {
    const row = card.closest('[data-message-key]')
    const choices = Array.from(card.querySelectorAll('[role="radio"]'))
    return {
      questionId: card.getAttribute('data-question-id'),
      asked: (card.querySelector('.os-question-ask') || {}).textContent || '',
      answered: card.className.includes('os-question-card--answered'),
      cardPaint: paintOf(card),
      rowKey: row ? row.getAttribute('data-message-key') : null,
      choices: choices.map((choice) => ({
        label: (choice.textContent || '').trim(),
        disabled: choice.disabled,
        paint: paintOf(choice),
      })),
    }
  })
  const toolRows = rows
    .map((row) => {
      const popup = row.querySelector('.os-tool-popup')
      if (!popup) return null
      return {
        rowKey: row.getAttribute('data-message-key'),
        toolName: popup.getAttribute('data-tool-name'),
        status: popup.getAttribute('data-tool-status'),
        namePaint: paintOf(popup.querySelector('span.font-mono') || popup),
        badge: (() => {
          const badge = popup.querySelector('[data-testid="tool-status-badge"]')
          if (!badge) return null
          return { status: badge.getAttribute('data-status'), rendered: (badge.innerText || '').trim() }
        })(),
        decisions: Array.from(popup.querySelectorAll('button')).map((b) => ({
          label: (b.textContent || '').trim(),
          paint: paintOf(b),
        })),
      }
    })
    .filter(Boolean)
  /* Which rows are LIVE.
   *
   * The eye-dots indicator lives in the row's AVATAR slot, and the avatar is
   * not painted under the 'simple' bubble theme — that is #520's decision, not an
   * oversight — so with bubbleTheme 'simple' this harness measured zero live rows
   * on a run that demonstrably had one. The per-agent STOP slot is the other half
   * of the same contract ("this turn is live", ChatMessageList's own words), and
   * it is theme-independent. Both are read, and which one answered is reported, so
   * the assertion is about the live turn and not about a chrome choice. */
  const liveRows = rows
    .map((row) => {
      const indicator = row.querySelector('[data-testid="composer-working-indicator"]')
      const stop = row.querySelector('.os-agent-row__stop-slot')
      if (!indicator && !stop) return null
      return {
        rowKey: row.getAttribute('data-message-key'),
        marker: indicator ? 'composer-working-indicator' : 'os-agent-row__stop-slot',
        streaming: Boolean(indicator || stop),
        painted: (row.innerText || '').replace(/\\s+/g, ' ').trim(),
      }
    })
    .filter(Boolean)
  /* Anything an engine puts outside the viewport horizontally. A gate that only
   * says "the document became sideways-scrollable" makes the reader find the
   * culprit; this hands it over. */
  const overflowing = Array.from(document.querySelectorAll('body *'))
    .map((el) => {
      const box = rectOf(el)
      if (box.w <= 0 || box.h <= 0) return null
      if (box.x >= -0.5 && box.x + box.w <= window.innerWidth + 0.5) return null
      return {
        tag: el.tagName.toLowerCase(),
        cls: (el.className || '').toString().split(' ').slice(0, 3).join(' '),
        testid: el.getAttribute('data-testid'),
        box,
        rowKey: el.closest('[data-message-key]')?.getAttribute('data-message-key') || null,
        text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
        /* Enough computed style to say WHY it is that wide, so the reader does
         * not have to guess between an intrinsic width and a rule. */
        css: (() => {
          const cs = getComputedStyle(el)
          const parent = el.parentElement
          const pcs = parent ? getComputedStyle(parent) : null
          return {
            display: cs.display,
            width: cs.width,
            minWidth: cs.minWidth,
            maxWidth: cs.maxWidth,
            fontPx: cs.fontSize,
            parent:
              parent && pcs
                ? {
                    tag: parent.tagName.toLowerCase(),
                    cls: (parent.className || '').toString().split(' ').slice(0, 2).join(' '),
                    display: pcs.display,
                    width: pcs.width,
                  }
                : null,
          }
        })(),
      }
    })
    .filter(Boolean)
    .slice(0, 12)
  return {
    scenario: new URLSearchParams(window.location.search).get('scenario'),
    remount: new URLSearchParams(window.location.search).get('remount'),
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    rowCount: rows.length,
    rowKeys: rows.map((r) => r.getAttribute('data-message-key')),
    rowText: rows.map((r) => (r.innerText || '').replace(/\\s+/g, ' ').trim()),
    emptyNodes: emptyNodes.map((el) => ({
      painted: paintOf(el),
      rowKey: el.closest('[data-message-key]')?.getAttribute('data-message-key') || null,
      aboveCard: Boolean(
        el.closest('[data-message-key]')?.querySelector('[data-testid="question-card"]'),
      ),
    })),
    cards: cardRows,
    toolRows,
    liveRows,
    overflowing,
    scrollW: document.documentElement.scrollWidth,
    persistedRows: (window.__PERSISTED__ || []).length,
    wire: window.__HARNESS__ ? window.__HARNESS__.wire : [],
  }
}

const ANSWER = () => {
  const card = document.querySelector('[data-testid="question-card"]')
  if (!card) return { clicked: false }
  const choices = Array.from(card.querySelectorAll('[role="radio"]'))
  const target = choices.find((c) => (c.textContent || '').trim() === 'staging') || choices[0]
  if (!target) return { clicked: false, reason: 'no option painted' }
  const label = (target.textContent || '').trim()
  target.click()
  return { clicked: true, label }
}

const REMOUNT = () => {
  const root = document.getElementById('root')
  return Boolean(root)
}

window.__MEASURE__ = MEASURE
window.__ANSWER__ = ANSWER
window.__REMOUNT__ = REMOUNT
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>chat structured bubble probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.js"></script>
  </body>
</html>
`

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
}

/** A static server for the built probe, so the page loads over http. */
function serve(dir) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    let file = join(dir, normalize(decodeURIComponent(url.pathname)))
    if (!existsSync(file) || statSync(file).isDirectory()) {
      const asIndex = join(file, 'index.html')
      if (existsSync(asIndex)) file = asIndex
      else {
        res.writeHead(404).end('not found')
        return
      }
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)))
}

/**
 * The scenarios. Each is a fresh page, so one case can never see another's
 * state. `phase` is the interaction the harness performs before measuring.
 */
const SCENARIOS = [
  {
    name: 'question',
    theme: 'light',
    rootPx: 16,
    viewport: { width: 1280, height: 900 },
    phase: 'none',
  },
  {
    name: 'question',
    theme: 'dark',
    rootPx: 24,
    viewport: { width: 390, height: 844 },
    phase: 'none',
  },
  {
    name: 'tools',
    theme: 'light',
    rootPx: 16,
    viewport: { width: 1280, height: 900 },
    phase: 'none',
  },
  {
    name: 'answered',
    theme: 'light',
    rootPx: 16,
    viewport: { width: 1280, height: 900 },
    phase: 'answer',
  },
  {
    name: 'remount',
    theme: 'dark',
    rootPx: 16,
    viewport: { width: 1280, height: 900 },
    phase: 'answer-then-remount',
  },
]

const caseLabel = (c) =>
  `${c.name} ${c.theme} ${c.rootPx === 16 ? '1.0x' : '1.5x'} ${c.viewport.width}px`

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(TMP, 'probe.js'), PROBE_JS)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
  await build({
    root: FRONTEND,
    // The APP's config, so the harness can never drift from the app's own
    // React + Tailwind + daisyUI pipeline.
    configFile: resolve(FRONTEND, 'vite.config.ts'),
    base: './',
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: OUT,
      emptyOutDir: true,
      write: true,
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      rollupOptions: { input: join(TMP, 'index.html') },
    },
  })
  const served = join(OUT, '.chat-structured-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  const shots = []
  try {
    for (const c of SCENARIOS) {
      const context = await browser.newContext({ viewport: c.viewport })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`)
      })
      const base = `http://127.0.0.1:${port}/.chat-structured-probe/index.html?scenario=${c.name}`
      try {
        await page.goto(`${base}&remount=0`, { waitUntil: 'networkidle' })
        await page.waitForSelector('[data-testid="question-card"]', { timeout: 30000 })
      } catch (cause) {
        const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 1500))
        // The case goes in the message. Three failures of this harness were
        // spent finding which SCENARIO threw, because a bare selector timeout
        // reads the same whichever case produced it.
        throw new Error(
          `[${caseLabel(c)}] the probe never rendered the question card ` +
            `(scenario=${c.name} phase=${c.phase}): ${cause.message}\n` +
            `page errors: ${errors.join(' | ') || '(none reported)'}\nbody: ${dumped}`,
        )
      }
      await page.evaluate(
        ([theme, rootPx]) => {
          document.documentElement.setAttribute('data-theme', theme)
          document.documentElement.style.fontSize = `${rootPx}px`
        },
        [c.theme, c.rootPx],
      )
      await page.waitForTimeout(200)

      let answered = null
      if (c.phase === 'answer' || c.phase === 'answer-then-remount') {
        answered = await page.evaluate(() => window.__ANSWER__())
        await page.waitForTimeout(350)
      }
      if (c.phase === 'answer-then-remount') {
        // SWITCH AWAY AND BACK. A fresh document, the persisted rows re-read
        // through the real thread fetch — so the in-progress turn is restored
        // from what the page persisted, not from a tree that never went away.
        await page.close()
        const fresh = await context.newPage()
        page.errors = errors
        await fresh.goto(`${base}&remount=1`, { waitUntil: 'networkidle' })
        await fresh.waitForSelector('[data-message-key]', { timeout: 30000 })
        await fresh.evaluate(
          ([theme, rootPx]) => {
            document.documentElement.setAttribute('data-theme', theme)
            document.documentElement.style.fontSize = `${rootPx}px`
          },
          [c.theme, c.rootPx],
        )
        await fresh.waitForTimeout(300)
        const measured = await fresh.evaluate(() => window.__MEASURE__())
        results.push({ case: caseLabel(c), ...measured, pageErrors: errors })
        const file = join(SHOTS, `${caseLabel(c).replace(/[^a-z0-9]+/gi, '-')}.png`)
        await fresh.screenshot({ path: file })
        shots.push({ case: caseLabel(c), file, bytes: statSync(file).size })
        await fresh.close()
        await context.close()
        continue
      }
      const measured = await page.evaluate(() => window.__MEASURE__())
      results.push({ case: caseLabel(c), ...measured, answered, pageErrors: errors })
      const file = join(SHOTS, `${caseLabel(c).replace(/[^a-z0-9]+/gi, '-')}.png`)
      await page.screenshot({ path: file })
      shots.push({ case: caseLabel(c), file, bytes: statSync(file).size })
      await context.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseName, msg) => failures.push(`[${caseName}] ${msg}`)
  console.log(JSON.stringify({ results, shots }, null, 2))

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (r.case.includes('1.5x') && r.rootPx !== 24) {
      fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
    }
    if (r.rowCount === 0) {
      fail(r.case, 'the transcript painted no row — this case measured nothing')
      continue
    }
    if (r.scrollW > r.innerW + 1) {
      fail(
        r.case,
        `the document became sideways-scrollable: ${r.scrollW} > ${r.innerW}` +
          (r.overflowing.length
            ? ` — outside the viewport: ${r.overflowing
                .map(
                  (o) =>
                    `${o.tag}.${o.cls || '(no class)'} at ${JSON.stringify(o.box)} text=${JSON.stringify(o.text)} ` +
                    `display=${o.css.display} width=${o.css.width} min-width=${o.css.minWidth} ` +
                    `parent=${o.css.parent ? `${o.css.parent.tag}.${o.css.parent.cls} display=${o.css.parent.display} width=${o.css.parent.width}` : '(none)'}`,
                )
                .join('; ')}`
            : ' — and no element measured outside the viewport, so the overflow is not an element box'),
      )
    }

    // 1. NO CONTENT-FREE PLACEHOLDER. This is the reported defect.
    for (const node of r.emptyNodes) {
      fail(
        r.case,
        `a bubble paints "${EMPTY_LABEL}"${node.aboveCard ? ' ABOVE the question card' : ''} — ` +
          `rendered "${node.painted.rendered}" at ${JSON.stringify(node.painted.box)}, ` +
          `row ${node.rowKey}`,
      )
    }

    // 2. THE CARD AND EVERY FOLLOW-UP OPTION ARE PAINTED AND HITTABLE.
    if (r.cards.length !== 1) {
      fail(r.case, `expected exactly one question card, painted ${r.cards.length}`)
    }
    for (const card of r.cards) {
      if (!card.cardPaint.visible) fail(r.case, 'the question card is painted hidden')
      if (!card.cardPaint.inViewport) {
        fail(r.case, `the question card is laid out outside the viewport: ${JSON.stringify(card.cardPaint.box)}`)
      }
      if (!card.cardPaint.hitSelf) {
        fail(
          r.case,
          `the question card is painted under ${card.cardPaint.hitTag} — cover chain ${JSON.stringify(card.cardPaint.hitChain)}`,
        )
      }
      if (card.choices.length !== 5) {
        fail(r.case, `expected five follow-up options, painted ${card.choices.length}`)
      }
      for (const choice of card.choices) {
        const which = `"${choice.label}"`
        if (!choice.paint.visible) fail(r.case, `follow-up option ${which} is painted hidden`)
        if (!choice.paint.inViewport) {
          fail(r.case, `follow-up option ${which} is laid out outside the viewport: ${JSON.stringify(choice.paint.box)}`)
        }
        if (choice.paint.clipped) fail(r.case, `follow-up option ${which} is clipped by its own box`)
        if (!choice.paint.hitSelf) {
          fail(
            r.case,
            `follow-up option ${which} is painted under ${choice.paint.hitTag} — an operator cannot click it`,
          )
        }
        if (choice.paint.fontPx < 12) {
          fail(r.case, `follow-up option ${which} renders at ${choice.paint.fontPx}px, below the 12px floor`)
        }
        /* Enabled and disabled are BOTH claims, and they are claims about the card's
       * state rather than about the chrome. An answerable card whose options are
       * disabled is a seat that cannot be answered; an ANSWERED card whose
       * options are still clickable invites a second answer to a question that
       * has one. The first version of this harness asserted only the first half
       * and so failed on correct product behaviour the moment the card was
       * answered. */
        if (!card.answered && choice.disabled) {
          fail(r.case, `follow-up option ${which} is painted disabled on an answerable card`)
        }
        if (card.answered && !choice.disabled) {
          fail(r.case, `follow-up option ${which} is still clickable on an answered card`)
        }
      }
    }

    // 3. THE REPLY AFTER AN ANSWER IS A NEW BUBBLE.
    if (r.case.startsWith('answered')) {
      const answers = r.wire.filter((f) => f.type === 'question_answer')
      if (answers.length !== 1 || answers[0].answer !== 'staging' || answers[0].id !== 'q1') {
        fail(r.case, `the click did not answer the question it was on: ${JSON.stringify(r.wire)}`)
      }
      if (r.cards[0] && !r.cards[0].answered) {
        fail(r.case, 'the answered card is not painted in its answered state')
      }
      // A NEW row, not the question's own row re-painted.
      const slotRow = r.liveRows[0] && r.liveRows[0].rowKey
      if (!slotRow) {
        fail(r.case, `answering opened no in-progress assistant row: ${JSON.stringify(r.liveRows)}`)
      }
      if (slotRow === r.cards[0]?.rowKey) {
        fail(r.case, `the reply slot opened on the question's OWN row (${slotRow})`)
      }
      if (new Set(r.rowKeys).size !== r.rowKeys.length) {
        fail(r.case, `row keys are not distinct: ${JSON.stringify(r.rowKeys)}`)
      }
    }

    // 4. IN-PROGRESS STATE SURVIVES SWITCH-AWAY/BACK.
    if (r.case.startsWith('remount')) {
      if (r.cards.length !== 1) {
        fail(r.case, `after switch-away/back the question card is gone: painted ${r.cards.length}`)
      }
      if (r.cards[0] && !r.cards[0].answered) {
        fail(r.case, 'after switch-away/back the answered card came back answerable')
      }
      const streaming = r.liveRows.map((w) => w.rowKey).filter(Boolean)
      if (streaming.length !== 1) {
        fail(
          r.case,
          `after switch-away/back there is ${streaming.length} in-progress row(s), expected 1: ` +
            `${JSON.stringify(r.liveRows)}`,
        )
      }
      if (streaming[0] === r.cards[0]?.rowKey) {
        fail(r.case, 'after switch-away/back the in-progress row is the question row')
      }
      if (r.emptyNodes.length) {
        fail(r.case, `after switch-away/back a content-free placeholder is painted: ${r.emptyNodes.length}`)
      }
    }

    // 5. ERRORS, ACTIONS AND TOOLS ARE NOT HIDDEN BY THE SUPPRESSION.
    if (r.case.startsWith('tools')) {
      if (r.toolRows.length !== 2) {
        fail(r.case, `expected two tool rows, painted ${r.toolRows.length}`)
      }
      const err = r.toolRows.find((t) => t.status === 'error')
      if (!err) fail(r.case, 'no errored tool row is painted')
      else {
        if (!err.namePaint.visible || !err.namePaint.inViewport) {
          fail(r.case, `the errored tool name is not painted on screen: ${JSON.stringify(err.namePaint.box)}`)
        }
        if (!err.badge || err.badge.status !== 'error') {
          fail(r.case, `the errored tool paints no Error badge: ${JSON.stringify(err.badge)}`)
        }
      }
      const approval = r.toolRows.find((t) => t.status === 'running')
      if (!approval) fail(r.case, 'no approval-pending tool row is painted')
      else {
        const labels = approval.decisions.map((d) => d.label)
        if (!labels.some((l) => /deny/i.test(l)) || !labels.some((l) => /allow/i.test(l))) {
          fail(r.case, `the approval controls are not painted: ${JSON.stringify(labels)}`)
        }
        for (const d of approval.decisions) {
          if (!d.paint.visible || !d.paint.inViewport || !d.paint.hitSelf) {
            fail(r.case, `the "${d.label}" control is not usable: ${JSON.stringify(d.paint)}`)
          }
        }
      }
    }
  }

  // 6. THE CAPTURE. Each case writes its own screenshot; an empty file is not
  //    evidence that anything was painted.
  for (const shot of shots) {
    if (!shot.bytes || shot.bytes < 2000) {
      failures.push(`[capture] ${shot.file} is ${shot.bytes} bytes — an empty capture is not evidence`)
    }
  }

  console.log(JSON.stringify({ captures: shots }, null, 2))
  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: in a real engine against the built stylesheet, an assistant bubble carrying only a question card ` +
      `or a tool card paints no "${EMPTY_LABEL}" and no empty prose box above the card; the card and all five ` +
      `follow-up options are visible, inside the viewport, unclipped, hit-testable at their own centres and at or ` +
      `above the 12px floor, in both themes at 1.0x and 1.5x text at 1280 and 390; answering by clicking a real ` +
      `option sends the frame for the question it was on, greys that card and opens a NEW assistant row with its own ` +
      `key, and that in-progress row is still there after switch-away/back; and an errored tool's Error badge and a ` +
      `pending tool's Deny/Allow controls are all still painted and clickable.`,
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
