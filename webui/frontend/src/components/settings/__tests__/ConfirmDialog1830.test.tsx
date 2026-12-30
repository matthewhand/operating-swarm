/**
 * #1830 — the confirm dialog is the only consent gate in the provider surface.
 *
 * These are behavioural assertions, in the order the failure matters:
 *   1. it is not open until asked, and it carries a role and an accessible
 *      name built from the record it names;
 *   2. Cancel, Escape and the backdrop all leave the caller's state untouched
 *      (a dismissal that mutated would make the dialog worse than useless);
 *   3. the destructive button is NOT the focused element on open, and Enter
 *      with nothing focused therefore cannot confirm;
 *   4. keyboard-only use reaches both buttons and cannot leave the dialog;
 *   5. focus returns to whatever opened it;
 *   6. a refusal keeps the dialog open and lists what blocked it.
 */
import { describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConfirmDialog, type ConfirmOutcome } from '../ConfirmDialog'

function Harness({
  onConfirm,
  onCancel = () => {},
  label = 'Remove',
}: {
  onConfirm: () => Promise<ConfirmOutcome | void> | ConfirmOutcome | void
  onCancel?: () => void
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const [removed, setRemoved] = useState<string[]>([])
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Remove provider
      </button>
      <p data-testid="removed">{removed.join(',') || 'none'}</p>
      <ConfirmDialog
        isOpen={open}
        title={'Remove model provider "typo-prod"?'}
        consequence={
          <p>
            Removes the record from swarm_config.json. The API key stays in your
            environment.
          </p>
        }
        confirmLabel={label}
        onConfirm={async () => {
          const result = await onConfirm()
          if (!result || (!result.blocked?.length && !result.error)) {
            setRemoved((current) => [...current, 'typo-prod'])
            setOpen(false)
          }
          return result
        }}
        onCancel={() => {
          onCancel()
          setOpen(false)
        }}
      />
    </div>
  )
}

async function open(): Promise<HTMLElement> {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Remove provider' }))
  await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
  return screen.getByRole('dialog')
}

describe('ConfirmDialog', () => {
  it('is absent until it is asked for', () => {
    render(<Harness onConfirm={() => {}} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('has a role and an accessible name naming the record', async () => {
    render(<Harness onConfirm={() => {}} />)
    await open()
    const dialog = screen.getByRole('dialog', { name: 'Remove model provider "typo-prod"?' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    // The consequence is described by the dialog, so a screen reader reads the
    // consequence with the title rather than making the operator hunt for it.
    const describedBy = dialog.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)).toHaveTextContent(
      /API key stays in your environment/i,
    )
  })

  it('does not focus the destructive button on open', async () => {
    render(<Harness onConfirm={() => {}} />)
    await open()
    const confirm = screen.getByTestId('confirm-dialog-confirm')
    const cancel = screen.getByTestId('confirm-dialog-cancel')
    expect(document.activeElement).toBe(cancel)
    expect(document.activeElement).not.toBe(confirm)
  })

  it('Enter on open confirms nothing — there is no default action', async () => {
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    await open()
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' })
    fireEvent.keyUp(document.activeElement as HTMLElement, { key: 'Enter' })
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('Cancel dismisses without removing anything', async () => {
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    const user = userEvent.setup()
    await open()
    await user.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
  })

  it('Escape dismisses exactly once and removes nothing', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(<Harness onConfirm={onConfirm} onCancel={onCancel} />)
    await open()
    // Keydown lands where a browser puts it: on the focused node, bubbling up
    // to the dialog. Firing at the document would prove nothing about whether
    // the dialog handles the key.
    fireEvent.keyDown(document.activeElement as HTMLElement, {
      key: 'Escape',
      code: 'Escape',
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
  })

  it('the backdrop dismisses without removing anything', async () => {
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    await open()
    fireEvent.mouseDown(screen.getByTestId('confirm-dialog-overlay'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
  })

  it('focus returns to the control that opened it', async () => {
    render(<Harness onConfirm={() => {}} />)
    const trigger = screen.getByRole('button', { name: 'Remove provider' })
    trigger.focus()
    await open()
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    fireEvent.keyDown(document.activeElement as HTMLElement, {
      key: 'Escape',
      code: 'Escape',
    })
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('keyboard-only use reaches the confirm button and stays inside', async () => {
    const onConfirm = vi.fn()
    render(<Harness onConfirm={onConfirm} />)
    const user = userEvent.setup()
    await open()
    // Both stops are reachable without a pointer, and focus never lands outside
    // the dialog: Tab on the last stop wraps to the first…
    await user.tab()
    expect(document.activeElement).toBe(screen.getByTestId('confirm-dialog-confirm'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByTestId('confirm-dialog-cancel'))
    // …and Shift+Tab on the first wraps to the last.
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(screen.getByTestId('confirm-dialog-confirm'))
    expect(screen.getByRole('dialog')).toContainElement(
      document.activeElement as HTMLElement,
    )
    // And the confirm button really is the destructive action.
    await user.keyboard('{Enter}')
    expect(onConfirm).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByTestId('removed')).toHaveTextContent('typo-prod'))
  })

  it('a second click while a confirmation is in flight is not a second request', async () => {
    let release: () => void = () => {}
    const onConfirm = vi.fn(
      () => new Promise<void>((resolve) => (release = () => resolve())),
    )
    render(<Harness onConfirm={onConfirm} />)
    const user = userEvent.setup()
    await open()
    await user.click(screen.getByTestId('confirm-dialog-confirm'))
    await waitFor(() =>
      expect(screen.getByTestId('confirm-dialog-confirm')).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
    // The button stays focusable and announced (it is not `disabled`, which
    // would blur it to <body> and strand the operator), and the trap still
    // holds while the request is out.
    await user.click(screen.getByTestId('confirm-dialog-confirm'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    await user.tab()
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    release()
    await waitFor(() => expect(screen.getByTestId('removed')).toHaveTextContent('typo-prod'))
  })

  it('a blocked outcome keeps the dialog open and lists the dependents', async () => {
    const blocked: ConfirmOutcome = {
      blocked: ['The stored default chat model', 'Task class auxiliary'],
    }
    render(<Harness onConfirm={() => blocked} />)
    await open()
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
    const alert = await screen.findByTestId('confirm-dialog-blocked')
    expect(alert).toHaveTextContent('Nothing was removed')
    expect(alert).toHaveTextContent('The stored default chat model')
    expect(alert).toHaveTextContent('Task class auxiliary')
    // Still open, and still nothing removed.
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
  })

  it('a rejected mutation is reported in place and removes nothing', async () => {
    render(
      <Harness
        onConfirm={() => Promise.reject(new Error('failed to persist: disk full'))}
      />,
    )
    await open()
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
    const alert = await screen.findByTestId('confirm-dialog-error')
    expect(alert).toHaveTextContent('failed to persist: disk full')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('removed')).toHaveTextContent('none')
  })
})