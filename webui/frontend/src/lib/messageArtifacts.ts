/**
 * Message artifact stripping and thinking/reasoning block extraction (#REQ-thinking-reaction).
 *
 * 1. Strips provider-specific header artifacts such as Herdr's
 *    `| | summary of conversation |` (and pipe table headers).
 * 2. Extracts `| Thinking: ...` (Herdr style) and `<think>...</think>` (standard
 *    reasoning models) into a separate thinking payload, leaving the clean
 *    prose for the message bubble while allowing thinking to be displayed
 *    in a collapsible and toggled via the "Thinking" reaction button.
 */

export interface ParsedMessageArtifacts {
  /** Cleaned message body with provider artifacts and thinking block removed. */
  body: string
  /** Extracted thinking/reasoning text, if any. */
  thinking: string | null
  /** True if any artifact was stripped or thinking was extracted. */
  hasArtifacts: boolean
}

const HERDR_SUMMARY_HEADER_RE =
  /^\s*\|\s*\|\s*(?:summary\s+of\s+(?:the\s+)?conversation|conversation\s+summary|summary)\s*\|\s*$/i

const TABLE_SEPARATOR_RE = /^\s*\|[-:\s|]+\|\s*$/

const TUI_GAUGE_RE = /[▀▄▌▐░▒▓█╹▁▂▃▅▆▇]+/
/**
 * Shared `/g` gauge regexp, built once instead of per line.
 *
 * `lastIndex` is the hazard here, so this is only safe with
 * `String.prototype.replace`, which sets `lastIndex` to 0 before and after the
 * substitution. A `.test()` or `.exec()` against this instance would carry
 * `lastIndex` into the next call and match every other line instead of every
 * line. The canary for that is the two-gauge-line case in
 * `__tests__/messageArtifacts.behaviour.test.ts`.
 */
const TUI_GAUGE_GLOBAL_RE = new RegExp(TUI_GAUGE_RE, 'g')
const BOX_DRAWING_CHARS = '─━│┃┄┅┆┇┈┉├┝┞┟┠┯┰┱┲┴┵┶┷┸┼╀╁╂╃╄╅╆╇╈╉╊╋'
const BOX_DRAWING_SET = new Set(BOX_DRAWING_CHARS)
const BOX_ONLY_RE = new RegExp(`^[${BOX_DRAWING_CHARS}\\s]+$`)
const STATUS_MARKERS_RE =
  /(ctrl\+[a-z]|commands\s*$|tokens?\s|\(\d+(?:\.\d+)?%\)|\d+(?:\.\d+)?%\s*$|^\s*⎇\s|\bv\d+(?:\.\d+)+\b|ctrl\+c\s+to\s+exit)/i

/**
 * True when the line contains any character of the box-drawing alphabet.
 *
 * One pass over the line with a set lookup, which is the same answer as asking
 * whether the line contains any single character of a 40-character alphabet —
 * `for…of` yields whole code points and `Set.has` compares code points, so a
 * multi-code-unit glyph cannot be split across a match.
 */
function hasBoxDrawing(line: string): boolean {
  for (const ch of line) {
    if (BOX_DRAWING_SET.has(ch)) return true
  }
  return false
}

/** True once the line has two pipes — the only thing the row test needs the count for. */
function hasTwoPipes(line: string): boolean {
  let pipes = 0
  for (let i = 0; i < line.length; i += 1) {
    if (line.charCodeAt(i) === 0x7c) {
      pipes += 1
      if (pipes >= 2) return true
    }
  }
  return false
}

function isMarkdownTableRow(line: string): boolean {
  const stripped = line.trim()
  if (!(stripped.startsWith('|') && stripped.endsWith('|') && hasTwoPipes(stripped))) {
    return false
  }
  if (/^\s*\|\s*\|\s*(?:summary|conversation)/i.test(stripped)) {
    return false
  }
  if (hasBoxDrawing(stripped) || TUI_GAUGE_RE.test(stripped)) {
    return false
  }
  return true
}

function isTuiChrome(line: string): boolean {
  const stripped = line.trim()
  if (!stripped) return false
  if (isMarkdownTableRow(line)) return false
  if (BOX_ONLY_RE.test(stripped)) return true

  const hasBox = hasBoxDrawing(stripped)
  const hasGauge = TUI_GAUGE_RE.test(stripped)
  const hasStatus = STATUS_MARKERS_RE.test(stripped)

  if ((hasBox || hasGauge) && hasStatus) return true
  const withoutGauge = stripped.replace(TUI_GAUGE_GLOBAL_RE, '')
  if (hasGauge && withoutGauge.trim().length <= 40) return true
  if (hasStatus && (hasBox || hasGauge || stripped.toLowerCase().includes('ctrl+'))) return true
  if (
    /^[┃│\|\s]{2,}\s*(?:Build|Session|Task|Model|Run|\w+)/.test(stripped) &&
    (hasBox || hasGauge || hasStatus || stripped.toLowerCase().includes('build'))
  ) {
    return true
  }
  return false
}

/**
 * Strip provider-specific banners, header artifacts, and terminal TUI chrome from message text.
 */
export function stripProviderArtifacts(text: string): string {
  if (!text) return ''

  const lines = text.split(/\r?\n/)
  const cleaned: string[] = []
  let inCodeBlock = false
  let inHeader = true

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const stripped = line.trim()

    if (stripped.startsWith('```') || stripped.startsWith('~~~')) {
      inCodeBlock = !inCodeBlock
      cleaned.push(line)
      inHeader = false
      continue
    }
    if (inCodeBlock) {
      cleaned.push(line)
      continue
    }

    if (inHeader) {
      if (HERDR_SUMMARY_HEADER_RE.test(line)) {
        if (i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1])) {
          i++
        }
        continue
      }
      if (TABLE_SEPARATOR_RE.test(line)) {
        continue
      }
      if (!stripped && cleaned.length === 0) {
        continue
      }
      inHeader = false
    }

    if (isTuiChrome(line)) {
      continue
    }
    cleaned.push(line)
  }

  while (cleaned.length > 0 && isTuiChrome(cleaned[cleaned.length - 1])) {
    cleaned.pop()
  }

  return cleaned.join('\n').trim()
}

/**
 * Extract thinking / reasoning blocks (Herdr `| Thinking: ...` or `<think>...</think>`).
 */
export function extractThinkingBlock(rawText: string): ParsedMessageArtifacts {
  if (!rawText || !rawText.trim()) {
    return { body: rawText || '', thinking: null, hasArtifacts: false }
  }

  let text = stripProviderArtifacts(rawText)
  let thinking: string | null = null

  // 1. Check for standard <think>...</think> tags
  const thinkTagMatch = text.match(/<think>([\s\S]*?)<\/think>/i)
  if (thinkTagMatch) {
    thinking = thinkTagMatch[1].trim()
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  }

  // 2. Check for Herdr pipe-style "| Thinking: ..." or leading "Thinking: ..."
  if (!thinking) {
    const lines = text.split(/\r?\n/)
    const thinkingLines: string[] = []
    const remainingLines: string[] = []
    let capturingThinking = false
    let isPipeThinking = false

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!capturingThinking) {
        if (/^\s*\|\s*Thinking:\s*(.*)$/i.test(line)) {
          capturingThinking = true
          isPipeThinking = true
          const match = line.match(/^\s*\|\s*Thinking:\s*(.*)$/i)
          if (match && match[1].trim()) {
            thinkingLines.push(match[1].trim())
          }
          continue
        } else if (/^\s*Thinking:\s*(.*)$/i.test(line)) {
          capturingThinking = true
          isPipeThinking = false
          const match = line.match(/^\s*Thinking:\s*(.*)$/i)
          if (match && match[1].trim()) {
            thinkingLines.push(match[1].trim())
          }
          continue
        }
        remainingLines.push(line)
      } else {
        if (isPipeThinking) {
          if (/^\s*\|\s*(.*)$/.test(line)) {
            const match = line.match(/^\s*\|\s*(.*)$/)
            const content = match ? match[1].trim() : ''
            if (/^[-:\s|]+$/.test(content)) {
              capturingThinking = false
              continue
            }
            thinkingLines.push(content)
          } else if (!line.trim()) {
            capturingThinking = false
          } else {
            capturingThinking = false
            remainingLines.push(line)
          }
        } else {
          if (!line.trim()) {
            capturingThinking = false
          } else {
            thinkingLines.push(line.trim())
          }
        }
      }
    }

    if (thinkingLines.length > 0) {
      thinking = thinkingLines.join('\n').trim()
      text = remainingLines.join('\n').trim()
    }
  }

  return {
    body: text,
    thinking: thinking && thinking.length > 0 ? thinking : null,
    hasArtifacts: text !== rawText || thinking !== null,
  }
}
