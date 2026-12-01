// TRIM(Arete) del índice SQL elimina únicamente espacios U+0020.
export function normalizeEarTag(value: string | null | undefined): string {
  return (value ?? '').replace(/^ +| +$/g, '');
}

// La base decide las equivalencias Unicode de utf8mb4_unicode_ci.
export function localEarTagKey(value: string | null | undefined): string {
  return normalizeEarTag(value).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
