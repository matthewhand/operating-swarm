import { useEffect, useRef, useState } from 'react'
import { Music2, X } from 'lucide-react'
import {
  cancelMusicJob, createMusicJob, getMusicJob, getMusicSettings, loadMusicAudio,
  newMusicDraftId, saveMusicSettings, type MusicJob, type MusicProvider, type MusicGenre, type MusicSettings,
} from '../lib/musicApi'

const emptyProvider = (): MusicProvider => ({ id: '', name: '', kind: 'heartmula', base_url: '', model: '', credential_ref: '' })
const emptyGenre = (): MusicGenre => ({ id: '', name: '', tags: '' })

/** #2474: mock music only; Read Aloud remains independent. */
export default function MixTrackButton({ text }: { text: string }) {
  const [opened, setOpened] = useState(false)
  const [settings, setSettings] = useState<MusicSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [providerId, setProviderId] = useState('')
  const [genreId, setGenreId] = useState('')
  const [editing, setEditing] = useState(false)
  const [providerDraft, setProviderDraft] = useState<MusicProvider>(emptyProvider)
  const [genreDraft, setGenreDraft] = useState<MusicGenre>(emptyGenre)
  const [job, setJob] = useState<MusicJob | null>(null)
  const [audio, setAudio] = useState<string | null>(null)
  const audioUrl = useRef<string | null>(null)
  const epoch = useRef(0)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const dialog = useRef<HTMLDialogElement | null>(null)

  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : 'Music operation failed')
  function releaseAudio() {
    if (audioUrl.current) URL.revokeObjectURL(audioUrl.current)
    audioUrl.current = null
    setAudio(null)
  }
  function resetTrack() { epoch.current++; releaseAudio(); setJob(null) }
  function close() { resetTrack(); setOpened(false); setBusy(false) }

  useEffect(() => () => { epoch.current++; if (audioUrl.current) URL.revokeObjectURL(audioUrl.current) }, [])
  useEffect(() => {
    if (!opened || !dialog.current) return
    const modal = dialog.current
    if (!modal.open) modal.showModal()
    return () => { if (modal.open) modal.close(); trigger.current?.focus() }
  }, [opened])
  useEffect(() => {
    if (!opened || !job || !['queued', 'generating'].includes(job.status)) return
    const generation = epoch.current
    let cancelled = false
    const timer = window.setTimeout(() => {
      void getMusicJob(job.id).then(next => {
        if (!cancelled && generation === epoch.current) setJob(next)
      }).catch(cause => { if (!cancelled && generation === epoch.current) fail(cause) })
    }, 400)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [opened, job])
  useEffect(() => {
    if (!opened || job?.status !== 'ready' || audio) return
    const generation = epoch.current
    let cancelled = false
    void loadMusicAudio(job).then(blob => {
      if (cancelled || generation !== epoch.current) return
      const url = URL.createObjectURL(blob)
      if (audioUrl.current) URL.revokeObjectURL(audioUrl.current)
      audioUrl.current = url
      setAudio(url)
    }).catch(cause => { if (!cancelled && generation === epoch.current) fail(cause) })
    return () => { cancelled = true }
  }, [opened, job, audio])

  async function open() {
    setError(''); setOpened(true); setBusy(true)
    const generation = ++epoch.current
    try {
      const next = await getMusicSettings()
      if (generation !== epoch.current) return
      setSettings(next)
      setProviderId(old => next.providers.some(p => p.id === old) ? old : (next.providers[0]?.id ?? ''))
      setGenreId(old => next.genres.some(g => g.id === old) ? old : (next.genres[0]?.id ?? ''))
    } catch (cause) { if (generation === epoch.current) fail(cause) }
    finally { if (generation === epoch.current) setBusy(false) }
  }
  async function save(next: MusicSettings) {
    setError(''); setBusy(true)
    const generation = ++epoch.current
    try {
      const result = await saveMusicSettings(next)
      if (generation !== epoch.current) return
      setSettings(result); releaseAudio(); setJob(null)
      setProviderId(old => result.providers.some(p => p.id === old) ? old : (result.providers[0]?.id ?? ''))
      setGenreId(old => result.genres.some(g => g.id === old) ? old : (result.genres[0]?.id ?? ''))
    } catch (cause) { if (generation === epoch.current) fail(cause) }
    finally { if (generation === epoch.current) setBusy(false) }
  }
  async function mix() {
    if (!providerId || !genreId || busy || !text.trim()) return
    resetTrack(); setBusy(true); setError('')
    const generation = epoch.current
    try {
      const result = await createMusicJob(providerId, genreId, text.trim().slice(0, 2000))
      if (generation === epoch.current) setJob(result)
    } catch (cause) { if (generation === epoch.current) fail(cause) }
    finally { if (generation === epoch.current) setBusy(false) }
  }
  async function cancel() {
    if (!job || busy) return
    const generation = ++epoch.current
    setBusy(true)
    try {
      const result = await cancelMusicJob(job.id)
      if (generation === epoch.current) { releaseAudio(); setJob(result) }
    } catch (cause) { if (generation === epoch.current) fail(cause) }
    finally { if (generation === epoch.current) setBusy(false) }
  }

  return <>
    <button ref={trigger} type="button" aria-label="Mix Track" title="Mix Track"
      data-testid="mix-track" className="btn btn-ghost btn-xs min-h-11 gap-1"
      onClick={() => void open()} disabled={!text.trim()}>
      <Music2 className="h-3 w-3" aria-hidden="true" /> Mix Track
    </button>
    {opened && <dialog ref={dialog} className="modal" aria-label="Mix Track music player"
      onCancel={e => { e.preventDefault(); close() }}>
      <div className="modal-box w-[min(94vw,40rem)] max-h-[90dvh] overflow-y-auto flex flex-col gap-3">
        <div className="flex justify-between items-center">
          <h2 className="text-lg font-semibold">Mix Track</h2>
          <button type="button" className="btn btn-ghost min-h-11 min-w-11" aria-label="Close Mix Track" onClick={close}><X aria-hidden="true" /></button>
        </div>
        <p className="text-sm opacity-75">Mock-only audio. This plays a synthetic test tone, not HeartMuLa or YuE2 output.</p>
        {text.trim().length > 2000 && <p className="text-xs opacity-75">This preview uses the first 2,000 characters of a long reply.</p>}
        {error && <p role="alert" className="alert alert-error">{error}</p>}
        {settings && <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label>Music provider
              <select aria-label="Music provider" className="select select-bordered min-h-11 w-full"
                value={providerId} onChange={e => { setProviderId(e.target.value); resetTrack() }}>
                <option value="">Choose provider</option>
                {settings.providers.map(p => <option value={p.id} key={p.id}>{p.name} ({p.kind})</option>)}
              </select>
            </label>
            <label>Genre preset
              <select aria-label="Genre preset" className="select select-bordered min-h-11 w-full"
                value={genreId} onChange={e => { setGenreId(e.target.value); resetTrack() }}>
                <option value="">Choose genre</option>
                {settings.genres.map(g => <option value={g.id} key={g.id}>{g.name}</option>)}
              </select>
            </label>
          </div>
          <button type="button" className="btn btn-outline min-h-11" aria-expanded={editing}
            onClick={() => setEditing(!editing)}>{editing ? 'Hide music settings' : 'Edit music providers and genres'}</button>
          {editing && <div className="border border-base-300 rounded-lg p-3 flex flex-col gap-3">
            <h3 className="font-semibold">Music providers</h3>
            <p className="text-xs opacity-75">Private IP and port only. Credential reference is an alias, never a real token.</p>
            <div className="flex flex-wrap gap-2">
              {settings.providers.map(p => <button key={p.id} type="button" className="btn min-h-11"
                onClick={() => setProviderDraft(p)}>Edit {p.name}</button>)}
              <button type="button" className="btn min-h-11" onClick={() => setProviderDraft({ ...emptyProvider(), id: newMusicDraftId('provider') })}>+ Add provider</button>
            </div>
            <label>Provider name<input aria-label="Provider name" className="input input-bordered w-full min-h-11"
              value={providerDraft.name} onChange={e => setProviderDraft({ ...providerDraft, name: e.target.value })} /></label>
            <label>Backend
              <select aria-label="Backend type" className="select select-bordered w-full min-h-11" value={providerDraft.kind}
                onChange={e => setProviderDraft({ ...providerDraft, kind: e.target.value as MusicProvider['kind'] })}>
                <option value="heartmula">HeartMuLa</option><option value="yue2">YuE2</option>
              </select>
            </label>
            <label>Server-side base URL<input aria-label="Server-side base URL" className="input input-bordered w-full min-h-11"
              value={providerDraft.base_url} onChange={e => setProviderDraft({ ...providerDraft, base_url: e.target.value })} placeholder="http://127.0.0.1:PORT" /></label>
            <label>Model label<input aria-label="Model label" className="input input-bordered w-full min-h-11"
              value={providerDraft.model} onChange={e => setProviderDraft({ ...providerDraft, model: e.target.value })} /></label>
            <label>Credential vault alias<input aria-label="Credential vault alias" autoComplete="off" className="input input-bordered w-full min-h-11"
              value={providerDraft.credential_ref} onChange={e => setProviderDraft({ ...providerDraft, credential_ref: e.target.value })} /></label>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} className="btn btn-primary min-h-11" onClick={() => {
                if (providerDraft.id) void save({ ...settings, providers: [...settings.providers.filter(p => p.id !== providerDraft.id), providerDraft] })
              }}>Save provider</button>
              {settings.providers.some(p => p.id === providerDraft.id) &&
                <button type="button" disabled={busy} className="btn btn-error min-h-11"
                  onClick={() => void save({ ...settings, providers: settings.providers.filter(p => p.id !== providerDraft.id) })}>Remove provider</button>}
            </div>
            <h3 className="font-semibold">Genre presets</h3>
            <div className="flex flex-wrap gap-2">
              {settings.genres.map(g => <button key={g.id} type="button" className="btn min-h-11"
                onClick={() => setGenreDraft(g)}>Edit {g.name}</button>)}
              <button type="button" className="btn min-h-11" onClick={() => setGenreDraft({ ...emptyGenre(), id: newMusicDraftId('genre') })}>+ Add genre</button>
            </div>
            <label>Genre name<input aria-label="Genre name" className="input input-bordered min-h-11 w-full"
              value={genreDraft.name} onChange={e => setGenreDraft({ ...genreDraft, name: e.target.value })} /></label>
            <label>Music style tags<textarea aria-label="Music style tags" className="textarea textarea-bordered w-full"
              value={genreDraft.tags} onChange={e => setGenreDraft({ ...genreDraft, tags: e.target.value })} /></label>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} className="btn btn-primary min-h-11" onClick={() => {
                if (genreDraft.id) void save({ ...settings, genres: [...settings.genres.filter(g => g.id !== genreDraft.id), genreDraft] })
              }}>Save genre</button>
              {settings.genres.some(g => g.id === genreDraft.id) &&
                <button type="button" disabled={busy} className="btn btn-error min-h-11"
                  onClick={() => void save({ ...settings, genres: settings.genres.filter(g => g.id !== genreDraft.id) })}>Remove genre</button>}
            </div>
          </div>}
          <button type="button" className="btn btn-primary min-h-11" disabled={busy || !providerId || !genreId}
            onClick={() => void mix()}>Generate mock track</button>
          {job && <div role="status" aria-live="polite" className="flex flex-col gap-2">
            <strong>Track status: {job.status}</strong>
            {['queued', 'generating'].includes(job.status) &&
              <button type="button" className="btn min-h-11" disabled={busy} onClick={() => void cancel()}>Cancel job</button>}
            {job.status === 'ready' && audio &&
              <audio className="w-full" aria-label="Synthetic music playback" controls preload="none" src={audio} />}
          </div>}
        </>}
        {busy && <p role="status">Working…</p>}
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="button" onClick={close} aria-label="Close music player">close</button>
      </form>
    </dialog>}
  </>
}
