/**
 * Settings → Aesthetics → addressed-agent tint.
 *
 * One preference covers both surfaces: the in-progress composer draft
 * (text and caret) and sent user bubbles. Both use the addressed agent's
 * avatar colour. Default ON.
 */

import {
  saveComposerTargetTint,
  useComposerTargetTintEnabled,
} from '../../../lib/composerTargetTintPrefs'

export function ComposerTargetTintControl() {
  const enabled = useComposerTargetTintEnabled()

  return (
    <div className="form-control" data-testid="composer-target-tint-control">
      <label className="label cursor-pointer justify-start gap-4">
        <input
          type="checkbox"
          className="toggle"
          checked={enabled}
          onChange={(e) => saveComposerTargetTint(e.target.checked)}
          aria-label="Tint composer and user bubbles to addressed agent"
          data-testid="composer-target-tint-toggle"
        />
        <span className="label-text">Tint composer and user bubbles to addressed agent</span>
      </label>
      <p className="text-xs text-base-content/60">
        Tint the in-progress draft and sent user bubbles with the addressed agent's avatar colour.
        Unset or untinted agents keep the theme colours.
      </p>
    </div>
  )
}

export default ComposerTargetTintControl
