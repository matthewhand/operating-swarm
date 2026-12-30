/** Stable server identities are local to a conversation. Never infer one from text. */
export type ReplyLink = { id: string; parent?: string; root?: string }
export type ReplyRequest = { conversation: string; parent: string; version?: string; selection?: string; submission?: string; retry?: string }
export type ReplyOrigin = { id: string; original: string }

function valid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{32}|db-[1-9][0-9]{0,19})$/.test(value)
}

export function parseReplyLink(value: unknown): ReplyLink | undefined {
  if (!value || typeof value !== 'object') return
  const link = value as ReplyLink
  if (!valid(link.id)) return
  return valid(link.parent) && valid(link.root)
    ? { id: link.id, parent: link.parent, root: link.root }
    : { id: link.id }
}

export function replyOrigin(row: { replyLink?: ReplyLink; text: string; streaming?: boolean }) {
  return row.replyLink && !row.streaming ? { id: row.replyLink.id, original: row.text } : undefined
}
