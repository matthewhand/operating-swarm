import React from 'react'
import { createRoot } from 'react-dom/client'
import MixTrackButton from '../../src/components/MixTrackButton'

const root = document.getElementById('root')
if (!root) throw new Error('Missing test root')
createRoot(root).render(
  <React.StrictMode>
    <main className="mx-auto max-w-2xl p-4 flex flex-col gap-3">
      <h1 className="text-xl font-semibold">Operating Swarm · mock Mix Track</h1>
      <div className="rounded-lg bg-base-200 p-4">
        <p>Fictional assistant response about small robots tending a garden.</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-ghost min-h-11">Read aloud</button>
          <MixTrackButton text="Fictional assistant response about small robots tending a garden." />
        </div>
      </div>
    </main>
  </React.StrictMode>,
)
