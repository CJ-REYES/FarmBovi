import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useDeviceCapabilities } from '../../hooks/useDeviceCapabilities';

export interface ResponsiveColumn<T> {
  key: string;
  header: string;
  renderCell: (item: T) => ReactNode;
  hideOnCard?: boolean;
}

export interface ResponsiveDataViewProps<T> {
  items: T[];
  getKey: (item: T) => string;
  columns: ResponsiveColumn<T>[];
  renderCardHeader: (item: T) => ReactNode;
  renderCardActions?: (item: T) => ReactNode;
  emptyMessage?: string;
  /** Tamaño inicial de página (por defecto 25 para mantener el DOM liviano en móviles). */
  pageSize?: number;
  /** Opciones del selector de tamaño de página. */
  pageSizeOptions?: number[];
  /** Desactiva la paginación únicamente cuando se requiere mostrar todos los elementos. */
  disablePagination?: boolean;
  /** Notifica el subconjunto de elementos visibles en la página actual (útil para cargar miniaturas bajo demanda). */
  onVisibleItemsChange?: (visibleItems: T[]) => void;
}

const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_PAGE_SIZE_OPTIONS = [25, 50, 100];

export default function ResponsiveDataView<T>({
  items,
  getKey,
  columns,
  renderCardHeader,
  renderCardActions,
  emptyMessage = 'Sin registros disponibles.',
  pageSize = DEFAULT_PAGE_SIZE,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  disablePagination = false,
  onVisibleItemsChange
}: ResponsiveDataViewProps<T>) {
  const { formFactor } = useDeviceCapabilities();
  const [currentPage, setCurrentPage] = useState(1);
  const [activePageSize, setActivePageSize] = useState(pageSize);

  const effectivePageSize = disablePagination ? Math.max(1, items.length) : Math.max(1, activePageSize);
  const totalPages = Math.max(1, Math.ceil(items.length / effectivePageSize));
  const safePage = Math.min(currentPage, totalPages);

  const visibleItems = useMemo(() => {
    if (disablePagination || items.length <= effectivePageSize) {
      return items;
    }
    const start = (safePage - 1) * effectivePageSize;
    return items.slice(start, start + effectivePageSize);
  }, [items, disablePagination, effectivePageSize, safePage]);

  useEffect(() => {
    onVisibleItemsChange?.(visibleItems);
  }, [visibleItems, onVisibleItemsChange]);

  const cardColumns = useMemo(
    () => columns.filter((col) => !col.hideOnCard),
    [columns]
  );

  const hasCardActions = Boolean(renderCardActions);
  const tableColumns = useMemo(
    () =>
      hasCardActions
        ? columns.filter((col) => col.key !== 'acciones' && col.key !== 'actions')
        : columns,
    [columns, hasCardActions]
  );

  if (items.length === 0) {
    return (
      <div className="p-6 rounded-xl border border-border-light bg-surface-white text-center text-[13px] text-brand-slate/65">
        {emptyMessage}
      </div>
    );
  }

  const showPagination = !disablePagination && items.length > effectivePageSize;
  const startIndex = (safePage - 1) * effectivePageSize + 1;
  const endIndex = Math.min(items.length, safePage * effectivePageSize);

  const paginationControls = showPagination ? (
    <nav
      aria-label="Paginación de registros"
      data-testid="responsive-data-pagination"
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-border-light bg-surface-white text-[12px] text-brand-slate/75"
    >
      <span>
        Mostrando <strong className="text-brand-slate">{startIndex}–{endIndex}</strong> de{' '}
        <strong className="text-brand-slate">{items.length}</strong> registros
      </span>

      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5">
          <span className="sr-only sm:not-sr-only">Por página:</span>
          <select
            aria-label="Registros por página"
            value={activePageSize}
            onChange={(e) => {
              setActivePageSize(Number(e.target.value));
              setCurrentPage(1);
            }}
            className="min-h-11 px-2 sm:min-h-9 rounded-md border border-border-light bg-surface-app text-[12px] text-brand-slate font-semibold outline-none focus:border-brand-primary"
          >
            {pageSizeOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </label>

        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => setCurrentPage(Math.max(1, safePage - 1))}
            aria-label="Página anterior"
            className="min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 px-2.5 inline-flex items-center justify-center gap-1 rounded-md border border-border-light bg-surface-white hover:bg-surface-secondary disabled:opacity-45 font-semibold text-brand-slate cursor-pointer disabled:cursor-not-allowed"
          >
            <ChevronLeft size={14} aria-hidden="true" />
            <span className="hidden sm:inline">Anterior</span>
          </button>

          <span className="px-2 font-semibold text-brand-slate" aria-live="polite">
            {safePage} / {totalPages}
          </span>

          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => setCurrentPage(Math.min(totalPages, safePage + 1))}
            aria-label="Página siguiente"
            className="min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 px-2.5 inline-flex items-center justify-center gap-1 rounded-md border border-border-light bg-surface-white hover:bg-surface-secondary disabled:opacity-45 font-semibold text-brand-slate cursor-pointer disabled:cursor-not-allowed"
          >
            <span className="hidden sm:inline">Siguiente</span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </nav>
  ) : null;

  // En móvil renderiza tarjetas táctiles paginadas con `content-visibility: auto`
  if (formFactor === 'mobile') {
    return (
      <div className="min-w-0 space-y-3">
        {visibleItems.map((item) => (
          <article
            key={getKey(item)}
            className="perf-list-card min-w-0 p-3 sm:p-4 rounded-xl border border-border-light bg-surface-white shadow-sm space-y-2.5"
          >
            <div className="flex min-w-0 items-start justify-between gap-2 border-b border-border-light pb-2">
              <div className="min-w-0 flex-1 wrap-anywhere text-[14px] font-bold text-brand-slate">
                {renderCardHeader(item)}
              </div>
              {renderCardActions && <div className="shrink-0">{renderCardActions(item)}</div>}
            </div>

            <dl className="grid grid-cols-1 gap-1.5 text-[12px]">
              {cardColumns.map((col) => (
                <div key={col.key} className="flex min-w-0 items-start justify-between gap-3">
                  <dt className="min-w-0 wrap-anywhere text-brand-slate/75 font-medium">{col.header}</dt>
                  <dd className="min-w-0 wrap-anywhere text-right font-semibold text-brand-slate">
                    {col.renderCell(item)}
                  </dd>
                </div>
              ))}
            </dl>
          </article>
        ))}
        {paginationControls}
      </div>
    );
  }

  // En tableta y escritorio renderiza tabla paginada con foco y contraste accesible
  return (
    <div className="min-w-0 space-y-3">
      <div className="overflow-x-auto rounded-xl border border-border-light bg-surface-white shadow-sm" tabIndex={0} role="region" aria-label="Tabla de registros">
        <table className="w-full text-left border-collapse text-[13px]">
          <thead>
            <tr className="bg-surface-secondary/70 border-b border-border-light text-brand-slate/80">
              {tableColumns.map((col) => (
                <th key={col.key} className="py-3 px-4 font-bold">
                  {col.header}
                </th>
              ))}
              {renderCardActions && <th className="py-3 px-4 font-bold text-right">Acciones</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border-light">
            {visibleItems.map((item) => (
              <tr
                key={getKey(item)}
                className="hover:bg-surface-secondary/40 transition-colors"
              >
                {tableColumns.map((col) => (
                  <td key={col.key} className="py-3 px-4 text-brand-slate">
                    {col.renderCell(item)}
                  </td>
                ))}
                {renderCardActions && (
                  <td className="py-3 px-4 text-right">{renderCardActions(item)}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {paginationControls}
    </div>
  );
}
