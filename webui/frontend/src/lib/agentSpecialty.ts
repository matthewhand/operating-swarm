/**
 * #2096 — an agent's `specialty`: the one line that says what it is FOR.
 *
 * Why a separate word, and not `description`
 * ------------------------------------------
 * The tree already has two other things a person could reasonably call a
 * description, and neither is this one:
 *
 * - `profile.description` is the **storefront blurb**. `AgentEditor` gives it
 *   a textarea, tells the operator "Enter adds a line", and `agentTemplates`
 *   renders it as a template summary line. It is meant to be prose.
 * - `Agent.instructions` is the **system prompt**. It constrains how the agent
 *   behaves, so reading a routing decision out of it is both a worse signal
 *   and a much larger prompt per candidate.
 *
 * `specialty` is what `router_designs` already calls the same thing, already
 * caps at 160 characters, and already seeds for every built-in seat —
 * "DeepSeek Harness (dsh) coding agent", "Herdr CLI agent multiplexer",
 * "Product help, first team, blueprints". Those are one-line statements of
 * what a seat does. This module is that same field for the operator's own seat.
 *
 * One line is enforced here AND in `agent_settings.normalize_specialty`
 * --------------------------------------------------------------
 * The editor is not the only writer — an API call, a template import or a
 * hand-edited settings file can all set the field — so a client-side cap alone
 * would leave a paragraph sitting in the store waiting to be pasted into a
 * routing prompt once per candidate. The two implementations are kept
 * identical deliberately; `tests/unit/test_agent_specialty_2096.py` pins the
 * server's ceiling against `router_designs` so the three cannot drift apart.
 */

/** Same ceiling `router_designs` applies to an agent's specialty. */
export const SPECIALTY_MAX = 160

/** Every whitespace run, not just newlines: a pasted `\r` is a line break too. */
const WHITESPACE_RUN = /\s+/g

/**
 * Collapse to one line and clip. The mirror of the server's normaliser — a
 * field that renders differently from how it is stored is a field an operator
 * cannot trust.
 */
export function sanitizeSpecialty(value: unknown): string {
  if (value == null) return ''
  return String(value).replace(WHITESPACE_RUN, ' ').trim().slice(0, SPECIALTY_MAX)
}

/**
 * What the specialty field is FOR, in the words an operator would use.
 *
 * It says routing IMPROVES without it, because it does: the fallback is the
 * system instruction, and an agent with neither is still routable on its name.
 * Copy that implied a prerequisite and operators would write one for the
 * system's sake rather than because it said something true about the agent.
 */
export const SPECIALTY_HINT = `One line: what this agent is for. Routing reads it to decide which agent answers. Optional — without one, routing uses the system instruction instead.`

export const SPECIALTY_LABEL = 'What is this agent for?'
export const SPECIALTY_PLACEHOLDER = 'e.g. Assists the user with coding'