import { ReactNode, useEffect, useRef, useId, useState, type Ref } from 'react';
import { Alert } from './Alert';
import { LoadingButton } from './Loading';
import { SidepaneConcealButton } from '../SidepaneConceal';

/**
 * Modal component using DaisyUI classes.
 * Docs: https://daisyui.com/components/modal/
 */
export type ModalPlacement = 'middle' | 'end' | 'start' | 'top' | 'bottom';

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  children: ReactNode;
  title?: string;
  /** Controls rendered alongside the title, outside the accessible dialog name. */
  headerActions?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'wizard' | 'sheet';
  /** Horizontal/vertical dock. `end` is a right-docked sheet (`modal-end`). */
  placement?: ModalPlacement;
  className?: string;
  'aria-label'?: string;
  /**
   * The `<dialog>` element itself, for a caller that has to place something in the
   * modal's own stacking context.
   *
   * `showModal()` promotes the dialog to the browser's TOP LAYER, which paints
   * above every ordinary box — including a React portal to `document.body`. So a
   * confirm dialog opened from inside a modal needs this element as its portal
   * target, or it renders underneath and its buttons stop being clickable. That is
   * invisible to jsdom and only shows up as `elementFromPoint` in a real engine
   * (measured in `measure-settings-navigation-2190.mjs`, #2194).
   */
  dialogRef?: Ref<HTMLDialogElement>;
}

export const Modal = ({
  isOpen,
  onClose,
  children,
  title,
  headerActions,
  size = 'md',
  placement = 'middle',
  className = '',
  'aria-label': ariaLabel,
  dialogRef: dialogRefProp,
}: ModalProps) => {
  const internalDialogRef = useRef<HTMLDialogElement | null>(null);
  // Both refs are kept: the internal one drives open/close and the backdrop, and
  // the caller's is for the modal's own stacking context. Assigned through a
  // callback rather than `useImperativeHandle` so the caller's ref holds the real
  // element and nothing has to proxy it.
  const setDialogRef = (node: HTMLDialogElement | null) => {
    internalDialogRef.current = node;
    if (typeof dialogRefProp === 'function') dialogRefProp(node);
    else if (dialogRefProp) (dialogRefProp as React.MutableRefObject<HTMLDialogElement | null>).current = node;
  };
  const titleId = useId();
  const triggerElementRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // Capture the opener during render, before commit. A sheet that hides its
  // trigger in the same commit (#1445 chat navbar) has already blurred that
  // node by the time useEffect runs, so activeElement is <body>.
  if (isOpen && !wasOpenRef.current && typeof document !== 'undefined') {
    triggerElementRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpenRef.current = isOpen;

  // Sync open state with native dialog methods and manage focus
  useEffect(() => {
    const dialog = internalDialogRef.current;
    if (!dialog) return;

    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (dialog.open) {
        dialog.close();
        triggerElementRef.current?.focus();
      }
    }
  }, [isOpen]);

  // Handle native cancel event (e.g. Escape key)
  useEffect(() => {
    const dialog = internalDialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      e.preventDefault(); // Prevent native close to keep React state in sync
      onClose();
    };

    dialog.addEventListener('cancel', handleCancel);
    return () => dialog.removeEventListener('cancel', handleCancel);
  }, [onClose]);

  // Handle backdrop clicks (outside `.modal-box`). The `<dialog class="modal">`
  // is full-viewport, so the dialog rect itself is not a useful hit test —
  // especially for `modal-end` sheets that leave a clickable gutter.
  const handleBackdropClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    const raw = e.target as Node;
    const el = raw instanceof Element ? raw : raw.parentElement;
    // Form `.modal-backdrop` (or its submit button / text node) has its own handler.
    if (el?.closest('.modal-backdrop')) return;
    const dialog = internalDialogRef.current;
    if (!dialog) return;
    const box = dialog.querySelector('.modal-box');
    if (box && !box.contains(raw)) {
      onClose();
    }
  };

  const sizeClasses = {
    sm: 'max-w-sm max-h-[90vh] overflow-y-auto',
    md: 'max-w-md max-h-[90vh] overflow-y-auto',
    lg: 'max-w-lg max-h-[90vh] overflow-y-auto',
    xl: 'max-w-xl max-h-[90vh] overflow-y-auto',
    '2xl': 'max-w-5xl w-11/12 max-h-[90vh] overflow-y-auto',
    /* #798: tabbed multi-step dialogs pin to a fixed viewport box so switching
       tabs never re-flows the outer chrome — only the inner content scrolls. */
    wizard: 'w-[85vw] max-w-4xl h-[85vh] overflow-hidden flex flex-col',
    sheet: 'h-full max-h-full w-full max-w-4xl rounded-none rounded-s-box overflow-hidden',
  };

  const placementClass = placement === 'middle' ? '' : `modal-${placement}`;

  // Native <dialog>.showModal() already traps focus on the top layer.
  // Wrapping it in focus-trap-react races the UA trap (#313).
  return (
      <dialog
        ref={setDialogRef}
        className={`modal ${placementClass} ${isOpen ? 'modal-open' : ''}`.replace(/\s+/g, ' ').trim()}
        onClick={handleBackdropClick}
        aria-labelledby={title ? titleId : undefined}
        aria-label={!title ? (ariaLabel || 'Dialog') : undefined}
        aria-modal={isOpen ? true : undefined}
      >
        <div
          className={`modal-box bg-base-100 border border-base-300 shadow-xl ${sizeClasses[size]} ${className}`}
          data-testid="os-overlay-chrome"
          onClick={(e) => e.stopPropagation()}
        >
          {(title || placement === 'end') && (
            <div className={`flex items-center gap-2 ${title ? 'mb-4' : 'mb-2'}`}>
              {placement === 'end' ? <SidepaneConcealButton onClick={onClose} /> : null}
              {title ? (
                <h3 id={titleId} className="font-bold text-lg min-w-0 flex-1">{title}</h3>
              ) : null}
              {headerActions}
            </div>
          )}
          {/* `min-h-0 flex-1` is the link in the height chain, not decoration.
              A box that pins its own height (`wizard`: `h-[85vh]`) and hides
              its overflow hands the leftover to its flex children — but only
              the ones that resolve to a definite size. As a plain
              `flex-basis: auto` child this one sized itself to its content,
              so every `height: 100%` below it resolved to `auto`, and an
              inner `overflow-y-auto` wrapper grew to its content and could
              never scroll: the form was clipped instead. `flex-1` sets a
              definite `0%` basis and `min-h-0` releases the automatic minimum
              that would otherwise pin it to content height. Both are inert
              where the parent is not a flex column — a `sheet` host and the
              `sm`…`2xl` boxes declare their own layout, and the latter scroll
              the box rather than a child. */}
          <div className="modal-content min-h-0 flex-1">
            {children}
          </div>
        </div>
        <form
          method="dialog"
          className="modal-backdrop"
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <button
            type="submit"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            aria-label="Close modal"
            tabIndex={-1}
          >
            close
          </button>
        </form>
      </dialog>
  );
};

/**
 * Confirmation Modal
 */
export interface ConfirmModalProps extends ModalProps {
  onConfirm: () => void | Promise<void>;
  confirmText?: string;
  cancelText?: string;
  confirmVariant?: 'primary' | 'secondary' | 'accent' | 'success' | 'warning' | 'error';
}

export const ConfirmModal = ({
  isOpen,
  onClose,
  onConfirm,
  children,
  title = 'Confirm Action',
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  confirmVariant = 'primary',
  ...props
}: ConfirmModalProps) => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setIsSubmitting(false);
      setError(null);
    }
  }, [isOpen]);

  const handleConfirm = async () => {
    if (isSubmitting) return;

    setIsSubmitting(true);
    setError(null);

    try {
      await onConfirm();
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else if (typeof err === 'string') {
        setError(err);
      } else {
        setError('An unknown error occurred');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} {...props}>
      <div className="mb-6">
        {children}
      </div>

      {error && (
        <Alert type="error" className="mb-4">
          {error}
        </Alert>
      )}

      <div className="modal-action flex gap-2">
        <button
          type="button"
          className="btn btn-outline"
          onClick={onClose}
          disabled={isSubmitting}
        >
          {cancelText}
        </button>
        <LoadingButton
          type="button"
          className={`btn btn-${confirmVariant}`}
          onClick={handleConfirm}
          loading={isSubmitting}
        >
          {confirmText}
        </LoadingButton>
      </div>
    </Modal>
  );
};

export default Modal;
