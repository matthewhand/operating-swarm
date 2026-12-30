export type ProviderHandoffStrategy = 'direct' | 'previous' | 'configured'

export interface ProviderHandoffPreview {
  proof: string
  tokens: number
  token_budget: number
  source_tokens: number
  last_activity?: string | null
  destination_model?: string | null
  previous?: { model?: string; input_estimate?: number; input_budget?: number; last_activity?: string; reason?: string } | null
  summarizer?: { profile: string; model: string } | null
}

function activityAge(timestamp?: string | null): string {
  const age = timestamp ? Math.floor((Date.now() - Date.parse(timestamp)) / 60000) : NaN
  if (!Number.isFinite(age) || age < 0) return 'Unknown'
  if (age < 1) return 'Less than a minute ago'
  if (age < 60) return `${age} min ago`
  const hours = Math.floor(age / 60)
  return hours < 24 ? `${hours} hr ago` : `${Math.floor(hours / 24)} days ago`
}

export function chooseProviderHandoff(
  preview: ProviderHandoffPreview,
  from: string,
  to: string,
): Promise<ProviderHandoffStrategy | null> {
  const dialog = document.createElement('dialog')
  dialog.className = 'modal'
  dialog.setAttribute('aria-label', 'Switch CLI provider')
  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'modal-box grid gap-3'
  const title = document.createElement('h2')
  title.className = 'text-lg font-semibold'
  title.textContent = `Switch from ${from} to ${to}`
  const details = document.createElement('p')
  details.className = 'text-sm'
  const tokens = new Intl.NumberFormat().format
  details.textContent = [
    `Last activity: ${activityAge(preview.last_activity)}.`,
    `Source: about ${tokens(preview.source_tokens)} tokens.`,
    `Destination ${preview.destination_model || to}: about ${tokens(preview.tokens)} tokens to carry within a ${tokens(preview.token_budget)}-token budget.`,
    'Cost and remaining quota are unavailable. Cache reuse is unverified.',
  ].join(' ')
  form.append(title, details)

  const options = [
    { value: 'direct', label: 'Carry context directly', note: 'Use the conversation turns that fit. No summary request.', disabled: false },
    {
      value: 'previous',
      label: 'Summarize with the previous provider',
      note: preview.previous?.model
        ? `Run a summary turn in a separate native session with ${preview.previous.model}. About ${tokens(preview.previous.input_estimate ?? 0)} input tokens within a ${tokens(preview.previous.input_budget ?? 0)}-token budget. Last native activity: ${activityAge(preview.previous.last_activity)}. Cache reuse and remaining quota are unknown.`
        : preview.previous?.reason || 'This source has no verified native summary route.',
      disabled: !preview.previous?.model,
    },
    {
      value: 'configured',
      label: 'Use the configured Compaction model',
      note: preview.summarizer
        ? `Run one summary request with ${preview.summarizer.profile} (${preview.summarizer.model}) before switching.`
        : 'Set an explicit Compaction route in Model providers to enable this option.',
      disabled: !preview.summarizer,
    },
  ]
  for (const option of options) {
    const group = document.createElement('div')
    group.className = 'grid gap-1'
    const button = document.createElement('button')
    button.type = 'submit'
    button.value = option.value
    button.disabled = option.disabled
    button.className = 'btn btn-outline justify-start'
    button.textContent = option.label
    const note = document.createElement('p')
    note.className = 'text-sm'
    note.textContent = option.note
    group.append(button, note)
    form.append(group)
  }
  const cancel = document.createElement('button')
  cancel.type = 'submit'
  cancel.value = 'cancel'
  cancel.className = 'btn btn-ghost justify-self-end'
  cancel.autofocus = true
  cancel.textContent = 'Cancel'
  form.append(cancel)
  dialog.append(form)
  document.body.append(dialog)

  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const value = dialog.returnValue
      dialog.remove()
      resolve(value === 'direct' || value === 'previous' || value === 'configured' ? value : null)
    }, { once: true })
    dialog.showModal()
  })
}
