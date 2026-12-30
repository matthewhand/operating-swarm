/** Proof-route paths, kept off the proof-page chunks so the chat entry can lazy-load them. */

export const ENGINE_SWITCH_PROOF_PATH = '/__proof__/engine-switch-1324'
export const IA_1447_PROOF_PATH = '/__proof__/ia-1447'
export const ROUTINES_1395_PROOF_PATH = '/__proof__/routines-1395'
export const ROUTINE_TOOLS_PROOF_PATH = '/__proof__/routines-1403'
export const ROUTINE_TOOLS_PROOF_1406_PATH = '/__proof__/routines-1406'
export const ROUTINE_TOOLS_PROOF_1410_PATH = '/__proof__/routines-1410'
export const REACTIONS_1411_PROOF_PATH = '/__proof__/reactions-1411'
export const LIBRARY_SCOPE_PROOF_1311_PATH = '/__proof__/library-1311'
export const AGENT_PILL_PROOF_1676_PATH = '/__proof__/agent-pill-1676'
export const FOLDER_PILL_PROOF_1704_PATH = '/__proof__/folder-pill-1704'
export const BADGE_PILL_PROOF_1715_PATH = '/__proof__/badge-pill-1715'
export const ADD_BOT_MENU_PROOF_1674_PATH = '/__proof__/add-bot-1674'
export const AGENT_SELECTOR_PROOF_1697_PATH = '/__proof__/agent-selector-1697'
export const HOST_CLI_TIP_PROOF_1703_PATH = '/__proof__/host-cli-tip-1703'
export const PROVIDER_CHIP_PROOF_1812_PATH = '/__proof__/provider-chip-1812'
export const HERMES_PROOF_1810_PATH = '/__proof__/hermes-empty-1810'
export const COMPOSER_PICKER_PROOF_PATH = '/__proof__/composer-picker-1809'
export const EFFORT_AGENT_CONFIG_PROOF_PATH = '/__proof__/effort-agent-config'
export const EXTERNAL_TASK_PROOF_2165_PATH = '/__proof__/external-task-2165'
export const PILL_CHROME_PROOF_PATH = '/__proof__/pill-chrome'
export const IMAGE_STACK_PROOF_2236_PATH = '/__proof__/image-stack-2236'
export const ANIMATED_AVATAR_PROOF_PATH = '/__proof__/animated-avatar'
export const SUBAGENT_HISTORY_PROOF_2558_PATH = '/__proof__/subagent-history-2558'
export const SUBAGENT_FANOUT_PROOF_2559_PATH = '/__proof__/subagent-fanout-2559'

/** Dev, and the Playwright capture build, may mount the #1447 proof route. */
export function isIa1447ProofEnabled(
  env: { DEV?: boolean; VITE_IA_1447_PROOF?: string } = import.meta.env,
): boolean {
  return env.DEV === true || env.VITE_IA_1447_PROOF === '1'
}
