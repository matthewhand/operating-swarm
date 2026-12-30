export interface DraftFile {
  localId: string
  file: File
  uploadId: string | null
}

export interface DraftRevision {
  id: string
  text: string
  editedAt: string
  suggestion?: boolean
  attachmentCount?: number
  files?: DraftFile[]
  reply?: { parent: string; version: string; selection?: string }
}

export interface DraftSubmission {
  id: string
  revision: string
  body: string
  transport?: "job" | "unverified"
  reservation?: string
  seat?: string
}

export interface DraftState {
  revisions: DraftRevision[]
  submissions: DraftSubmission[]
  acknowledged?: string[]
}

type Change = (draft: DraftState) => DraftState

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('oswarm-recoverable-drafts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('drafts')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Draft storage is blocked'))
  })
}

export async function draftTransaction(scope: string, change?: Change, importKey?: string): Promise<DraftState> {
  const db = await open()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('drafts', change ? 'readwrite' : 'readonly')
      const store = transaction.objectStore('drafts')
      const request = store.get(scope)
      let result: DraftState
      let cause: unknown
      request.onsuccess = () => {
        const previous: DraftState = request.result ?? { revisions: [], submissions: [] }
        try {
          if (change && importKey) {
            const claim = store.get(importKey)
            claim.onerror = () => { cause = claim.error }
            claim.onsuccess = () => {
              if (claim.result || previous.revisions.length || previous.acknowledged?.length) {
                result = previous
                return
              }
              try {
                result = change(previous)
                store.put(result, scope)
                store.put(true, importKey)
              } catch (error) {
                cause = error
                transaction.abort()
              }
            }
          } else {
            result = change ? change(previous) : previous
            if (change) store.put(result, scope)
          }
        } catch (error) {
          cause = error
          transaction.abort()
        }
      }
      transaction.oncomplete = () => {
        if (change && typeof BroadcastChannel !== 'undefined') {
          try {
            const channel = new BroadcastChannel('oswarm-recoverable-drafts')
            channel.postMessage(null)
            channel.close()
          } catch { /* focus and receipt checks still read persisted state */ }
        }
        resolve(result)
      }
      transaction.onabort = () => reject(cause ?? transaction.error ?? new Error('Draft transaction aborted'))
    })
  } finally {
    db.close()
  }
}

export function replaceRevision(state: DraftState, parent: string | undefined, revision: DraftRevision): DraftState {
  return {
    ...state,
    revisions: [...state.revisions.filter(row => row.id !== parent ||
      state.submissions.some(item => item.revision === parent)), revision],
  }
}

export function reserveSubmission(state: DraftState, submission: DraftSubmission): DraftState {
  if (!state.revisions.some(row => row.id === submission.revision)) {
    throw new Error('This edit changed. Reopen the draft before sending.')
  }
  if (state.submissions.some(row => row.revision === submission.revision)) {
    throw new Error('A send for this edit is awaiting confirmation.')
  }
  return { ...state, submissions: [...state.submissions, submission] }
}

export function acknowledgeSubmission(state: DraftState, id: string): DraftState {
  const pending = state.submissions.find(row => row.id === id)
  if (!pending) return state
  return {
    acknowledged: [...(state.acknowledged ?? []), pending.revision],
    revisions: state.revisions.filter(row => row.id !== pending.revision),
    submissions: state.submissions.filter(row => row.id !== id),
  }
}
