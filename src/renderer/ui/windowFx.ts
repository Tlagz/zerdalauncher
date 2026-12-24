/** Escape closes the topmost modal, through its own close button (so a busy modal stays open). */
function closeOnEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.defaultPrevented || e.repeat) return;
  // Dialogs and the palette handle Escape themselves; an open dropdown uses it too.
  if (document.querySelector('.dialog-backdrop, .palette-backdrop')) return;
  if (document.activeElement instanceof HTMLSelectElement) return;
  const layers = document.querySelectorAll<HTMLElement>('.modal-backdrop, .shot-viewer');
  const top = layers[layers.length - 1];
  if (!top) return;
  e.preventDefault();
  if (top.classList.contains('shot-viewer')) top.click();
  else top.querySelector<HTMLButtonElement>('.modal-close:not(:disabled), [data-close]:not(:disabled)')?.click();
}

/**
 * html[data-idle] pauses the endless background animations while another window
 * is in front (usually the game), so the launcher doesn't take GPU time from it.
 */
export function installWindowFx(): void {
  const root = document.documentElement;
  window.addEventListener('blur', () => (root.dataset.idle = ''));
  window.addEventListener('focus', () => delete root.dataset.idle);
  window.addEventListener('keydown', closeOnEscape);
}
