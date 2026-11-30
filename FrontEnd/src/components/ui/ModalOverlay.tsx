import { useLayoutEffect, useRef, type ReactNode } from 'react';

interface ModalOverlayProps {
  labelledBy: string;
  onDismiss: () => void;
  className?: string;
  children: ReactNode;
}

export default function ModalOverlay({ labelledBy, onDismiss, className = 'bg-black/50', children }: ModalOverlayProps) {
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.showModal) {
      element.open = true;
      return;
    }

    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={labelledBy}
      className={`app-modal-overlay fixed inset-0 z-50 m-0 w-full max-w-none max-h-none items-center justify-center backdrop:bg-transparent open:flex ${className}`}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onDismiss();
      }}
    >
      {children}
    </dialog>
  );
}
