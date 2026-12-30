import { type SavedRemoteQueueEntry } from '../lib/chatQueue'

export function SavedRemoteQueueNotice({ entries }: { entries: SavedRemoteQueueEntry[] }) {
  const rowCount = entries.reduce((total, entry) => total + entry.rows.length, 0)
  if (rowCount === 0) return null

  const download = () => {
    const contents = JSON.stringify({
      destinationConfirmed: false,
      entries,
    }, null, 2)
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'saved-queued-messages.json'
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <section
      className="alert alert-warning flex flex-wrap items-center justify-between gap-3 rounded-none py-2 px-3 text-sm"
      data-testid="saved-queued-messages-notice"
      aria-label="Saved queued messages need review"
    >
      <p className="min-w-0 flex-1">
        Saved queued messages need review ({rowCount}). Their destination is unconfirmed; they will not be sent automatically.
      </p>
      <button
        type="button"
        className="btn btn-sm btn-outline min-h-[44px] min-w-[44px] flex items-center justify-center px-3"
        data-testid="export-saved-queued-messages"
        onClick={download}
      >
        Download saved messages
      </button>
    </section>
  )
}
