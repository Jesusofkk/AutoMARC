import { useMemo, useState } from "react";
import {
  Download,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { formatIsbn13 } from "@/lib/contracts";
import type { BatchQueueItem } from "@/lib/api";

export interface BatchQueueProps {
  items: BatchQueueItem[];
  selectedIds: string[];
  onToggleSelect: (itemId: string) => void;
  onToggleSelectAll: () => void;
  onRemoveItem: (itemId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onOpenExport: (itemIds: string[]) => void;
  onInspectItem?: (item: BatchQueueItem) => void;
  isLoading?: boolean;
  removingId?: string | null;
}

function formatTime(timestampMs: number): string {
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(timestampMs));
  } catch {
    return "";
  }
}

export function BatchQueue({
  items,
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  onRemoveItem,
  onRefresh,
  onOpenExport,
  onInspectItem,
  isLoading = false,
  removingId = null,
}: BatchQueueProps) {
  const [filterText, setFilterText] = useState<string>("");

  const filteredItems = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    if (!query) {
      return items;
    }
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(query) ||
        item.isbn.toLowerCase().includes(query) ||
        item.source_summary.toLowerCase().includes(query),
    );
  }, [items, filterText]);

  const allSelected =
    items.length > 0 && items.every((item) => selectedIds.includes(item.id));
  const exportTargetIds =
    selectedIds.length > 0 ? selectedIds : items.map((item) => item.id);

  return (
    <section className="surface-card flex flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Layers className="h-4 w-4 text-primary" />
          <h2 className="text-sm font-semibold text-foreground">
            Fila em lote
          </h2>
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800">
            {items.length}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={isLoading}
          className="btn-ghost px-2 py-1 text-xs"
          title="Sincronizar fila com o banco SQLite local"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
          />
          Atualizar
        </button>
      </div>

      {/* Barra de filtro e selecao */}
      {items.length > 0 && (
        <div className="space-y-2 border-b border-border bg-muted/30 px-3 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filtrar fila por título ou ISBN…"
              className="input-field py-1.5 pl-8 text-xs"
            />
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={onToggleSelectAll}
                className="h-3.5 w-3.5 rounded border-input text-primary focus:ring-ring"
              />
              Selecionar todos ({selectedIds.length}/{items.length})
            </label>
            <button
              type="button"
              disabled={exportTargetIds.length === 0}
              onClick={() => onOpenExport(exportTargetIds)}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" />
              Exportar ({exportTargetIds.length})
            </button>
          </div>
        </div>
      )}

      {/* Lista de registros */}
      <div className="max-h-72 overflow-y-auto divide-y divide-border">
        {items.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-xs font-medium text-foreground">
              Nenhum registro na fila de lote
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Revise um registro MARC 21 e clique em &ldquo;Adicionar à fila&rdquo;
              para acumular e exportar vários livros em um único arquivo{" "}
              <span className="font-mono">.mrc</span>.
            </p>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-muted-foreground">
            Nenhum item da fila corresponde ao filtro informado.
          </div>
        ) : (
          filteredItems.map((item) => {
            const checked = selectedIds.includes(item.id);
            const isRemoving = removingId === item.id;

            return (
              <div
                key={item.id}
                className={`flex items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-muted/40 ${
                  checked ? "bg-emerald-50/40" : ""
                }`}
              >
                <input
                  type="checkbox"
                  aria-label={`Selecionar ${item.title}`}
                  checked={checked}
                  onChange={() => onToggleSelect(item.id)}
                  className="mt-1 h-3.5 w-3.5 shrink-0 rounded border-input text-primary focus:ring-ring"
                />

                <div
                  className={`min-w-0 flex-1 ${
                    onInspectItem ? "cursor-pointer" : ""
                  }`}
                  onClick={() => onInspectItem?.(item)}
                >
                  <p
                    className="truncate text-xs font-medium text-foreground"
                    title={item.title}
                  >
                    {item.title}
                  </p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    {item.isbn && (
                      <span className="marc-mono text-slate-700">
                        {formatIsbn13(item.isbn)}
                      </span>
                    )}
                    <span className="rounded border border-border bg-secondary/70 px-1.5 py-0.2 text-[10px] text-slate-700">
                      {item.source_summary}
                    </span>
                    {item.created_at > 0 && (
                      <span className="text-[10px]">
                        {formatTime(item.created_at)}
                      </span>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isRemoving}
                  onClick={() => void onRemoveItem(item.id)}
                  className="btn-ghost p-1 text-muted-foreground hover:text-red-600"
                  title="Remover registro da fila"
                >
                  {isRemoving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Rodape com acao principal de exportacao em lote */}
      {items.length > 0 && (
        <div className="border-t border-border bg-muted/20 p-3">
          <button
            type="button"
            disabled={exportTargetIds.length === 0}
            onClick={() => onOpenExport(exportTargetIds)}
            className="btn-primary w-full"
          >
            <Download className="h-4 w-4" />
            Exportar lote ({exportTargetIds.length}{" "}
            {exportTargetIds.length === 1 ? "registro" : "registros"})
          </button>
        </div>
      )}
    </section>
  );
}
