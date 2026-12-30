import { AlertCircle, File, FileCode, FileSpreadsheet, FileText, Loader2, Music, RotateCw, X } from 'lucide-react'
import {
  attachmentCategory,
  formatFileSize,
  isImageFile,
  type AttachmentCategory,
  type PendingAttachment,
} from '../lib/chatAttachments'

export interface ComposerAttachChipsProps {
  attachments: PendingAttachment[]
  onRemove: (localId: string) => void
  onRetry?: (localId: string) => void
  missing?: () => void
}

function AttachmentIcon({ category }: { category: AttachmentCategory }) {
  switch (category) {
    case 'table':
      return <FileSpreadsheet className="h-5 w-5 text-emerald-500 shrink-0" aria-hidden="true" />
    case 'code':
      return <FileCode className="h-5 w-5 text-blue-500 shrink-0" aria-hidden="true" />
    case 'document':
      return <FileText className="h-5 w-5 text-amber-500 shrink-0" aria-hidden="true" />
    case 'audio':
      return <Music className="h-5 w-5 text-primary shrink-0" aria-hidden="true" />
    default:
      return <File className="h-5 w-5 text-base-content/70 shrink-0" aria-hidden="true" />
  }
}

export default function ComposerAttachChips({
  attachments,
  onRemove,
  onRetry,
  missing,
}: ComposerAttachChipsProps) {
  if (attachments.length === 0 && !missing) return null

  return (
    <ul className="os-attach-chips" aria-label="Attached files">
      {missing && (
        <li className="os-attach-chip os-attach-chip--file">
          <div className="os-attach-chip__content">
            <div className="os-attach-chip__file-info">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span className="os-attach-chip__name" role="status">Reattach the draft files.</span>
            </div>
          </div>
          <button type="button" className="os-attach-chip__remove"
            aria-label="Remove unavailable draft files" onClick={missing}>
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </li>
      )}
      {attachments.map((item) => {
        const isImage = isImageFile(item) && Boolean(item.previewUrl)
        const category = attachmentCategory(item)

        return (
          <li
            key={item.localId}
            data-testid="attachment-card"
            data-category={category}
            className={`os-attach-chip ${isImage ? 'os-attach-chip--image' : 'os-attach-chip--file'} group`}
          >
            <div className="os-attach-chip__content">
              {isImage ? (
                <img
                  className="os-attach-chip__thumb"
                  src={item.previewUrl || ''}
                  alt={item.name}
                  title={`${item.name} (${formatFileSize(item.size)})`}
                  data-testid="attachment-thumbnail"
                />
              ) : (
                <div className="os-attach-chip__file-info" title={`${item.name} (${formatFileSize(item.size)})`}>
                  <span className="os-attach-chip__icon" data-testid="attachment-icon">
                    <AttachmentIcon category={category} />
                  </span>
                  <div className="os-attach-chip__details">
                    <span className="os-attach-chip__name">{item.name}</span>
                    <span className="os-attach-chip__size">{formatFileSize(item.size)}</span>
                  </div>
                </div>
              )}

              {item.status === 'uploading' && (
                <div
                  className="os-attach-chip__overlay os-attach-chip__overlay--uploading"
                  data-testid="attachment-uploading"
                >
                  <Loader2 className="h-5 w-5 animate-spin text-primary shrink-0" aria-hidden="true" />
                  <span className="sr-only">Uploading {item.name}…</span>
                </div>
              )}

              {item.status === 'error' && (
                <div
                  className="os-attach-chip__overlay os-attach-chip__overlay--error"
                  data-testid="attachment-error"
                >
                  <AlertCircle className="h-3.5 w-3.5 text-error shrink-0" aria-hidden="true" />
                  <span className="os-attach-chip__error-label">Failed</span>
                  {item.error && item.error !== 'Failed' ? (
                    <span
                      className="os-attach-chip__error-reason text-[10px] text-error/90 line-clamp-1 max-w-full px-1"
                      title={item.error}
                      data-testid={`attachment-error-reason-${item.localId}`}
                    >
                      {item.error}
                    </span>
                  ) : null}
                  <span className="sr-only">Upload failed for {item.name}: {item.error || 'Failed'}</span>
                  {onRetry ? (
                    <button
                      type="button"
                      className="os-attach-chip__retry"
                      aria-label={`Retry upload for ${item.name}`}
                      data-testid={`attachment-retry-${item.localId}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onRetry(item.localId)
                      }}
                    >
                      <RotateCw className="h-3 w-3 inline mr-0.5" aria-hidden="true" />
                      Retry
                    </button>
                  ) : null}
                </div>
              )}
            </div>

            <button
              type="button"
              className="os-attach-chip__remove"
              aria-label={`Remove ${item.name}`}
              data-testid={`attachment-remove-${item.localId}`}
              title={`Remove ${item.name}`}
              onClick={(e) => {
                e.stopPropagation()
                onRemove(item.localId)
              }}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
