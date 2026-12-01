const EDITABLE_FIELD = 'textarea:not([readonly]), [contenteditable="true"], input:not([type="button"], [type="checkbox"], [type="file"], [type="radio"], [type="range"], [type="reset"], [type="submit"], [readonly])';
const VIEWPORT_SCROLL_REGION = '.app-page-viewport, [data-viewport-scroll], .app-modal-overlay > :first-child';

function revealFocusedField(field: Element): void {
  const scroller = field.closest<HTMLElement>(VIEWPORT_SCROLL_REGION);
  if (!scroller) return;

  const fieldBounds = field.getBoundingClientRect();
  const visibleTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const margin = Math.min(
    Number.parseFloat(getComputedStyle(field).scrollMarginTop) || 0,
    Math.max(0, (scroller.clientHeight - fieldBounds.height) / 2)
  );
  const top = visibleTop + margin;
  const bottom = visibleTop + scroller.clientHeight - margin;

  // Desplazar solo el área que contiene el campo mantiene el documento en su origen.
  if (fieldBounds.top < top) {
    scroller.scrollTop = Math.floor(scroller.scrollTop - (top - fieldBounds.top));
  } else if (fieldBounds.bottom > bottom) {
    scroller.scrollTop = Math.ceil(scroller.scrollTop + (fieldBounds.bottom - bottom));
  }
}

/** WebKit reduce el viewport visual cuando abre el teclado, manteniendo el de layout. */
export function trackKeyboardViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport || !window.matchMedia('(any-pointer: coarse)').matches) return;

  const rootStyle = document.documentElement.style;
  let keyboardOverlaysPage = false;
  let frame = 0;
  let revealOnUpdate = false;

  const scheduleUpdate = (reveal = false) => {
    revealOnUpdate ||= reveal;
    if (frame) return;

    frame = requestAnimationFrame(() => {
      frame = 0;
      const activeElement = document.activeElement;
      const focusedField = activeElement?.matches(EDITABLE_FIELD) ? activeElement : null;
      const unzoomed = viewport.scale === 1;
      // Mantener el ajuste durante el cierre del teclado, incluso después del blur.
      keyboardOverlaysPage = unzoomed && Boolean(focusedField || keyboardOverlaysPage) &&
        Math.round(viewport.height) < window.innerHeight;

      if (keyboardOverlaysPage) {
        rootStyle.setProperty('--keyboard-viewport-height', `${Math.floor(viewport.height)}px`);
        rootStyle.setProperty('--keyboard-viewport-top', `${Math.max(0, viewport.offsetTop)}px`);
      } else {
        rootStyle.removeProperty('--keyboard-viewport-height');
        rootStyle.removeProperty('--keyboard-viewport-top');
      }

      if (revealOnUpdate && focusedField && unzoomed) {
        // El navegador puede volver a ajustar el scroll durante el cambio de altura.
        requestAnimationFrame(() => {
          if (document.activeElement === focusedField && viewport.scale === 1) revealFocusedField(focusedField);
        });
      }
      revealOnUpdate = false;
    });
  };

  viewport.addEventListener('resize', () => scheduleUpdate(true));
  viewport.addEventListener('scroll', () => scheduleUpdate());
  window.addEventListener('resize', () => scheduleUpdate(true));
  document.addEventListener('focusin', () => scheduleUpdate(true));
  document.addEventListener('focusout', () => scheduleUpdate());
}
