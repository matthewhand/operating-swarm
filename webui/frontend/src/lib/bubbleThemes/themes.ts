import { BubbleThemeBase, formatBubbleTime, type NoticeRowSpec } from './base'
import { THEME_REACTION_EMOJIS } from './reactions'
import { registerBubbleTheme } from './registry'

/** Tails + symmetric gutters (REQ-844). No per-message clock. */
export class SpeechTheme extends BubbleThemeBase {
  readonly id = 'speech' as const
  readonly label = 'Speech'

  override reactionEmojis(): readonly string[] {
    return THEME_REACTION_EMOJIS.speech
  }
}

/** Traditional chat: rounded pills, and no clock on every message. The
    speaker prefix is suppressed in CSS, so a row is the text and nothing else. */
export class SimpleTheme extends BubbleThemeBase {
  readonly id = 'simple' as const
  readonly label = 'Simple'
  /** #753: the placement a timestamp WOULD take here — top-aligned beside the
      bubble in the inner empty space (right for incoming, left for outgoing)
      rather than stacked below every message. It stays a layout contract the
      stylesheet honours; this theme declares no timestamp, so nothing is
      placed there. */
  override readonly timestampPlacement = 'inline' as const
  /** #520: the beside-bubble avatar and speaker label are noise here. */
  override readonly showAvatar = false

  override reactionEmojis(): readonly string[] {
    return THEME_REACTION_EMOJIS.simple
  }
}

/** Full-width nick gutter; the time sits on every line. */
export class IrcTheme extends BubbleThemeBase {
  readonly id = 'irc' as const
  readonly label = 'IRC'
  override readonly messageLayout = 'line' as const
  override readonly timestampPlacement = 'inline' as const
  /** The one theme whose convention is a per-line time: without it the gutter
      does not read as a log. Every other theme leaves this at its default. */
  override readonly showTimestamp = true

  /** #505 / REQ-907: overlay the action row onto the bubble line (hover-capable only). */
  override readonly actionRowPlacement = 'overlay' as const

  /** #774: IRC's gutter shows time on EVERY line — a row with an unknown
   * timestamp still reserves its cell (honest `--:--`) so the column never
   * develops gaps and the divider alignment holds across the transcript. */
  override formatTimestamp(ts: string | undefined): string {
    return formatBubbleTime(ts) || '--:--'
  }

  /** #782: not-message rows join the gutter grid — same `<nick> message`
   * contract as real messages, so the theme stays self-consistent. */
  override renderNoticeRow(
    speaker: string,
    text: string,
    ts: string | undefined,
    key: string,
  ): NoticeRowSpec {
    return this.gutterNotice(speaker, text, ts, key)
  }

  override reactionEmojis(): readonly string[] {
    return THEME_REACTION_EMOJIS.irc
  }
}

/**
 * Bubble transcript with a left timeline spine and a per-message clock.
 *
 * Layout stays `bubble`. `line` is the IRC gutter: the stop control indents
 * by `--irc-gutter-px`, and this theme has no gutter.
 */
export class TrajectoryTheme extends BubbleThemeBase {
  readonly id = 'trajectory' as const
  readonly label = 'Trajectory'
  override readonly timestampPlacement = 'inline' as const
  override readonly showTimestamp = true

  override formatTimestamp(ts: string | undefined): string {
    return formatBubbleTime(ts) || '--:--'
  }

  override reactionEmojis(): readonly string[] {
    return THEME_REACTION_EMOJIS.trajectory
  }
}

registerBubbleTheme(new SpeechTheme())
registerBubbleTheme(new SimpleTheme())
registerBubbleTheme(new IrcTheme())
registerBubbleTheme(new TrajectoryTheme())
