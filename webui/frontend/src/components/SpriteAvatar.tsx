import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { SpriteAvatarPack, SpriteAvatarState } from '../lib/spriteAvatar'
import { useAnimatedAvatarMode } from '../lib/animatedAvatar/preference'
import './SpriteAvatar.css'

/** One metadata-bound cached atlas; no canvas, timer, polling or inference. */
export default function SpriteAvatar({ pack, state, size, alt = '' }: {
  pack: SpriteAvatarPack
  state: SpriteAvatarState
  size: number
  alt?: string
}) {
  const mode = useAnimatedAvatarMode()
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(true)
  const [pageVisible, setPageVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [pack.atlas])
  useEffect(() => {
    const sync = () => setPageVisible(!document.hidden)
    document.addEventListener('visibilitychange', sync)
    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
      : null
    if (ref.current) observer?.observe(ref.current)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      observer?.disconnect()
    }
  }, [])
  const clip = pack.clips[state]
  const animated = mode === 'on' && state !== 'idle' && !broken
  const playing = animated && visible && pageVisible
  const width = size * pack.cellWidth / pack.cellHeight
  const style = {
    width: size, height: size,
    '--sprite-width': `${width}px`,
    '--sprite-atlas': `url("${pack.atlas}")`,
    '--sprite-atlas-size': `${width * pack.columns}px ${size * pack.rows}px`,
    '--sprite-row': `${-clip.row * size}px`,
    '--sprite-poster': `${-clip.poster * width}px`,
    '--sprite-end': `${-clip.frames * width}px`,
    '--sprite-duration': `${clip.duration}s`,
    '--sprite-steps': `steps(${clip.frames}, end)`,
    '--sprite-repeat': clip.repeat ? 'infinite' : '1',
  } as CSSProperties
  // Preserve the existing Rover probe contract while exposing family-neutral data.
  const rover = pack.id === 'rover'
  return (
    <span ref={ref} className={`os-sprite-avatar${rover ? ' os-rover-avatar' : ''}`} style={style}
      role={alt ? 'img' : undefined} aria-label={alt ? `${alt}: ${clip.label}` : undefined}
      aria-hidden={alt ? undefined : true} title={clip.label}
      data-sprite-family={pack.id} data-sprite-state={state} data-sprite-playing={playing ? 'true' : 'false'}
      data-rover-state={rover ? state : undefined} data-rover-playing={rover ? playing ? 'true' : 'false' : undefined}>
      {broken ? <span data-sprite-fallback data-rover-fallback={rover ? '' : undefined} aria-hidden="true">🤖</span> : (
        <>
          <span key={pack.id + ':' + state} className={`os-avatar-sprite${rover ? ' os-rover-sprite' : ''}`}
            data-sprite-animated={animated ? 'true' : 'false'} data-rover-animated={rover ? animated ? 'true' : 'false' : undefined}
            style={{ animationPlayState: playing ? 'running' : 'paused' }} />
          <img src={pack.atlas} alt="" aria-hidden="true" hidden onError={() => setBroken(true)} />
        </>
      )}
    </span>
  )
}
