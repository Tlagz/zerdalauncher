import { flushSync } from 'react-dom';

type TransitionKind = 'page' | 'close';

// Off when the OS asks for less motion or the user set animations to "Wyłączone".
export const reducedMotion = (): boolean =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'off';

let latest = 0;

/**
 * Applies a React state update inside a View Transition so the DOM change
 * animates instead of jumping. `kind` selects the CSS (see shell.css):
 *  - 'page'  — the main content slides/crossfades, shared elements morph
 *  - 'close' — `closing` (a modal/dialog element) zooms out while it unmounts
 * A new transition cuts the running one short, so quick clicks never queue up.
 */
export function transition(
  update: () => void,
  opts: { kind?: TransitionKind; closing?: Element | null } = {}
): void {
  if (!document.startViewTransition || reducedMotion()) {
    update();
    return;
  }
  const root = document.documentElement;
  const closing = opts.closing as HTMLElement | null | undefined;
  const id = ++latest;
  root.dataset.vt = opts.kind ?? 'page';
  if (closing) closing.style.viewTransitionName = 'closing';
  const vt = document.startViewTransition(() => flushSync(update));
  // Rejects when the transition is skipped (hidden window, a newer one started); the update still ran.
  vt.ready.catch(() => undefined);
  vt.finished
    .catch(() => undefined)
    .finally(() => {
      // A newer transition may already be using the attribute.
      if (id === latest) delete root.dataset.vt;
      // The element may still be mounted (e.g. close was vetoed while busy).
      if (closing) closing.style.viewTransitionName = '';
    });
}

/** Close a modal/dialog with a zoom-out, given any element inside it. */
export function closeWithTransition(from: Element | null, onClose: () => void): void {
  transition(onClose, { kind: 'close', closing: from?.closest('.modal, .palette') ?? null });
}

/** Same, for closing after finished work, when there is no clicked element to start from. */
export function closeTopModal(onClose: () => void): void {
  const open = document.querySelectorAll('.modal-backdrop:not(.dialog-backdrop) > .modal');
  transition(onClose, { kind: 'close', closing: open[open.length - 1] ?? null });
}
