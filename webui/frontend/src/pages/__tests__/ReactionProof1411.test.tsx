import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ReactionProof1411, REACTIONS_1411_PROOF_PATH } from '../ReactionProof1411'

describe('#1411 reaction proof harness', () => {
  it('paints the live URL and a visible reaction-only turn', () => {
    window.history.pushState({}, '', `${REACTIONS_1411_PROOF_PATH}?theme=dark&view=turn`)
    render(<ReactionProof1411 />)
    expect(screen.getByTestId('proof-url-1411').textContent).toContain(REACTIONS_1411_PROOF_PATH)
    expect(screen.getByTestId('proof-url-1411').textContent).toContain('view=turn')
    expect(screen.getByTestId('reaction-only-bubble')).toBeInTheDocument()
    expect(screen.getByTestId('message-reactions-row').className).not.toContain('md:opacity-0')
    expect(screen.getByTestId('reaction-👍')).toHaveTextContent('👍')
  })

  it('shows the IRC agent palette as the rendered turn, not as a picker', () => {
    // Re-pointed for #1927. The harness used to open the operator palette for
    // a screenshot. The palette is gone, so `?view=picker` no longer renders
    // a picker: it falls through to the reaction-only turn, whose emoji is the
    // theme's. What is pinned here is that nothing in the proof offers a write.
    window.history.pushState(
      {},
      '',
      `${REACTIONS_1411_PROOF_PATH}?theme=light&view=picker&palette=irc`,
    )
    render(<ReactionProof1411 />)
    expect(screen.queryByTestId('message-reaction-picker')).not.toBeInTheDocument()
    expect(screen.queryByTestId('message-add-reaction')).not.toBeInTheDocument()
    expect(screen.getByTestId('reaction-👀')).toHaveTextContent('👀')
    expect(screen.getByTestId('message-reactions-row').querySelectorAll('button')).toHaveLength(0)
  })
})
