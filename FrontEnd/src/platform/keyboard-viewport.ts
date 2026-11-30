const EDITABLE_FIELD = 'textarea, [contenteditable="true"], input:not([type="button"], [type="checkbox"], [type="file"], [type="radio"], [type="range"], [type="submit"], [readonly])';

/** WebKit reduce el viewport visual cuando abre el teclado, manteniendo el de layout. */
export function trackKeyboardViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport || !window.matchMedia('(any-pointer: coarse)').matches) return;

  const rootStyle = document.documentElement.style;
  const update = () => {
    const isEditing = document.activeElement?.matches(EDITABLE_FIELD);
    const keyboardOverlaysPage = viewport.height + 80 < window.innerHeight;

    if (isEditing && keyboardOverlaysPage && viewport.scale === 1) {
      rootStyle.setProperty('--keyboard-viewport-height', `${Math.floor(viewport.height)}px`);
    } else {
      rootStyle.removeProperty('--keyboard-viewport-height');
    }
  };

  viewport.addEventListener('resize', update);
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => requestAnimationFrame(update));
}
