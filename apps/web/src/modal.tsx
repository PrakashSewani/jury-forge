// A modal on the platform's own <dialog>: focus is trapped, the page behind is inert, Escape closes it, and
// nothing is injected into the page's styles (the strict CSP forbids that, which is why this is not a library).

import { type ReactNode, useEffect, useRef } from 'react';

export function Modal({
  open,
  onClose,
  label,
  className = '',
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={className}
      onClose={() => {
        // The `close` event arrives after the fact. If the dialog has been opened again since, it is not closed.
        if (ref.current?.open !== true) onClose();
      }}
      onMouseDown={(event) => {
        // A click on the backdrop is a click on the dialog element itself.
        if (event.target === ref.current) onClose();
      }}
    >
      {open ? children : null}
    </dialog>
  );
}
