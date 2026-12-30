/**
 * #1869 — one avatar-URL resolver, and no seat surface that reads a subset of it.
 *
 * `seatAvatar.ts` owns a four-name precedence (`avatarSrc → avatar_path →
 * avatar → src`) that exists because the names are *accumulated*, not designed.
 * Every seat surface is supposed to ask it. Three did not:
 *
 *   - the **Add Bot menu** rendered `agent.avatarSrc`, a single field the rail
 *     had already flattened for it, so a row carrying any other spelling showed
 *     no face at all in the menu while showing one in the rail;
 *   - the **transcript row's** identity face read `selectedAgent.avatar_path`;
 *   - the **PR-opened card's** opener face read `openerAgent.avatar_path`.
 *
 * Those are not three bugs and three fixes. They are one bug: a face URL resolved
 * by a hand-written path per call site, which is how one agent ends up with two
 * faces on one screen (#1692) and how the disagreement stays invisible until a
 * second spelling is populated. So the assertions below are all the same shape —
 * *render what `seatAvatarSrc` says* — asked once per spelling, so a subset read
 * cannot pass.
 *
 * Asserted on the DOM, never on the source: a test that greps for
 * `seatAvatarSrc(` passes on the import alone. Each case renders the surface and
 * reads the `<img>` that actually came out of it.
 *
 * FAIL-BEFORE: on the pre-change tree the Add Bot menu resolved `avatarSrc`
 * alone and the transcript resolved `avatar_path` alone, so every case whose only
 * populated spelling is `avatar` or `src` rendered the themed default instead of
 * a face, and the menu/rail pair disagreed on any row that carried one.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AddBotMenu, {
  ADD_BOT_MENU_OPTION_TESTID,
  ADD_BOT_MENU_PANEL_TESTID,
  ADD_BOT_MENU_TRIGGER_TESTID,
  type AddBotMenuAgent,
} from './AddBotMenu'
import { seatAvatarSrc, SEAT_AVATAR_SRC_FIELDS } from '../lib/seatAvatar'

/** The four spellings, one per case, so a subset read fails one case each. */
const FACE: Record<(typeof SEAT_AVATAR_SRC_FIELDS)[number], string> = {
  avatarSrc: '/media/from-avatar-src.png',
  avatar_path: '/media/from-avatar-path.png',
  avatar: '/media/from-avatar.png',
  src: '/media/from-src.png',
}

function renderMenu(agents: AddBotMenuAgent[]) {
  const utils = render(
    <AddBotMenu
      agents={agents}
      onCreateBot={vi.fn()}
      onCreateGroupChat={vi.fn()}
      onStartChat={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByTestId(ADD_BOT_MENU_TRIGGER_TESTID))
  expect(screen.getByTestId(ADD_BOT_MENU_PANEL_TESTID)).toBeTruthy()
  return utils
}

/** The face the menu actually drew for one row, or `null` for the themed default. */
function menuFace(agentId: string): string | null {
  const option = screen.getByTestId(ADD_BOT_MENU_OPTION_TESTID(agentId))
  return option.querySelector('img')?.getAttribute('src') ?? null
}

describe('#1869 the Add Bot menu asks the one resolver', () => {
  it.each(SEAT_AVATAR_SRC_FIELDS)('renders the face a row carries under %s', (field) => {
    // One case per spelling. A menu that read a subset of the four would pass
    // one case and fail three, which is the whole point: the failure names the
    // spelling that was dropped rather than "the avatar is wrong".
    renderMenu([{ id: 'codey', label: 'Codey', [field]: FACE[field] } as AddBotMenuAgent])

    expect(menuFace('codey')).toBe(seatAvatarSrc({ [field]: FACE[field] }))
    expect(menuFace('codey')).toBe(FACE[field])
  })

  it('renders the same face the resolver names when a row carries several spellings', () => {
    // The precedence is the resolver's, not the menu's. Asserting against
    // `seatAvatarSrc(row)` — rather than restating an expected winner here —
    // means this case cannot encode a second opinion about the order.
    const row = {
      id: 'codey',
      label: 'Codey',
      avatar_path: FACE.avatar_path,
      avatar: FACE.avatar,
      src: FACE.src,
    }
    renderMenu([row])

    expect(menuFace('codey')).toBe(seatAvatarSrc(row))
    expect(menuFace('codey')).toBe(FACE.avatar_path)
  })

  it('draws no face at all when every spelling is blank, rather than a broken one', () => {
    // A blank resolves to nothing, and nothing means the themed default. An
    // `src=""` here would be the resolver's trim being skipped somewhere.
    renderMenu([{ id: 'codey', label: 'Codey', avatar: '   ', src: '' }])

    expect(seatAvatarSrc({ avatar: '   ', src: '' })).toBeNull()
    expect(menuFace('codey')).toBeNull()
  })
})
