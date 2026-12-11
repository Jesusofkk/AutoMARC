import { useMemo, useState, type FormEvent } from "react";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  History,
  Loader2,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import {
  formatIsbn13,
  validateIsbnInput,
  type CatalogLookupRequest,
} from "@/lib/contracts";
import { CATALOG_SOURCES } from "@/lib/marc-parser";

export interface IsbnInputProps {
  onLookup: (request: CatalogLookupRequest) => void;
  isLoading?: boolean;
  recentIsbns?: string[];
  selectedSources: string[];
  onSourcesChange: (sources: string[]) => void;
}

type SearchMode = "isbn" | "metadata";

export function IsbnInput({
  onLookup,
  isLoading = false,
  recentIsbns = [],
  selectedSources,
  onSourcesChange,
}: IsbnInputProps) {
  const [mode, setMode] = useState<SearchMode>("isbn");
  const [isbnRaw, setIsbnRaw] = useState<string>("");
  const [allowNonBookEan, setAllowNonBookEan] = useState<boolean>(false);
  const [title, setTitle] = useState<string>("");
  const [author, setAuthor] = useState<string>("");
  const [showSources, setShowSources] = useState<boolean>(false);
  const [submittedError, setSubmittedError] = useState<string | null>(null);

  const validation = useMemo(() => {
    if (!isbnRaw.trim()) {
      return null;
    }
    return validateIsbnInput(isbnRaw, { allowNonBookEan });
  }, [isbnRaw, allowNonBookEan]);

  const toggleSource = (sourceId: string) => {
    if (selectedSources.includes(sourceId)) {
      onSourcesChange(selectedSources.filter((id) => id !== sourceId));
    } else {
      onSourcesChange([...selectedSources, sourceId]);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmittedError(null);

    const sourcesPayload =
      selectedSources.length > 0 ? selectedSources : undefined;

    if (mode === "isbn") {
      const result = validateIsbnInput(isbnRaw, { allowNonBookEan });
      if (!result.valid || !result.normalized) {
        setSubmittedError(
          result.error ?? "Informe um ISBN-10 ou ISBN-13 válido.",
        );
        return;
      }
      onLookup({
        isbn: result.normalized.isbn13,
        sources: sourcesPayload,
      });
      return;
    }

    if (!title.trim() && !author.trim()) {
      setSubmittedError(
        "Informe pelo menos o título ou o autor para pesquisar sem ISBN.",
      );
      return;
    }

    onLookup({
      title: title.trim() || undefined,
      author: author.trim() || undefined,
      sources: sourcesPayload,
    });
  };

  return (
    <div className="space-y-3">
      {/* Alternancia entre busca por ISBN e por titulo/autor */}
      <div className="grid grid-cols-2 rounded-lg border border-border bg-muted/60 p-1 text-xs font-medium">
        <button
          type="button"
          onClick={() => {
            setMode("isbn");
            setSubmittedError(null);
          }}
          className={`rounded-md px-2.5 py-1.5 transition-colors ${
            mode === "isbn"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          ISBN-10 / ISBN-13
        </button>
        <button
          type="button"
          onClick={() => {
            setMode("metadata");
            setSubmittedError(null);
          }}
          className={`rounded-md px-2.5 py-1.5 transition-colors ${
            mode === "metadata"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Título / Autor
        </button>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        {mode === "isbn" ? (
          <div className="space-y-2">
            <label
              htmlFor="isbn-manual-input"
              className="block text-xs font-medium text-foreground"
            >
              Digite ou cole o ISBN (com ou sem hífens)
            </label>
            <div className="relative">
              <input
                id="isbn-manual-input"
                type="text"
                inputMode="text"
                autoComplete="off"
                placeholder="Ex.: 978-85-359-1484-9 ou 8535914846"
                value={isbnRaw}
                onChange={(e) => {
                  setIsbnRaw(e.target.value);
                  setSubmittedError(null);
                }}
                className="input-field marc-mono pr-9"
                disabled={isLoading}
              />
              {validation && (
                <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2">
                  {validation.valid ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  ) : (
                    <AlertCircle className="h-4 w-4 text-amber-500" />
                  )}
                </span>
              )}
            </div>

            {/* Previa de normalizacao bidirecional ISBN-13 <-> ISBN-10 */}
            {validation?.valid && validation.normalized && (
              <div className="rounded-md border border-emerald-200 bg-emerald-50/70 px-2.5 py-2 text-xs text-emerald-950">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium text-emerald-800">
                    ISBN-13 normalizado:
                  </span>
                  <span className="marc-mono font-semibold">
                    {validation.normalized.formatted13}
                  </span>
                </div>
                {validation.normalized.formatted10 && (
                  <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-emerald-800">
                    <span>Equivalente ISBN-10 (Z39.50 legado):</span>
                    <span className="marc-mono">
                      {validation.normalized.formatted10}
                    </span>
                  </div>
                )}
              </div>
            )}

            {validation && !validation.valid && !submittedError && (
              <p className="text-xs text-amber-700">{validation.error}</p>
            )}

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={allowNonBookEan}
                onChange={(e) => setAllowNonBookEan(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-input text-primary focus:ring-ring"
              />
              Permitir EAN-13 sem prefixo 978/979
            </label>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div>
              <label
                htmlFor="metadata-title-input"
                className="mb-1 block text-xs font-medium text-foreground"
              >
                Título da obra
              </label>
              <input
                id="metadata-title-input"
                type="text"
                placeholder="Ex.: Dom Casmurro"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setSubmittedError(null);
                }}
                className="input-field"
                disabled={isLoading}
              />
            </div>
            <div>
              <label
                htmlFor="metadata-author-input"
                className="mb-1 block text-xs font-medium text-foreground"
              >
                Autor (opcional)
              </label>
              <input
                id="metadata-author-input"
                type="text"
                placeholder="Ex.: Machado de Assis"
                value={author}
                onChange={(e) => {
                  setAuthor(e.target.value);
                  setSubmittedError(null);
                }}
                className="input-field"
                disabled={isLoading}
              />
            </div>
          </div>
        )}

        {/* Filtro de fontes bibliograficas */}
        <div className="rounded-lg border border-border bg-muted/35 p-2.5">
          <button
            type="button"
            onClick={() => setShowSources((prev) => !prev)}
            className="flex w-full items-center justify-between text-xs font-medium text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
              Fontes consultadas
            </span>
            <span className="text-[11px] text-muted-foreground">
              {selectedSources.length === 0
                ? "Todas habilitadas"
                : `${selectedSources.length} selecionada(s)`}
            </span>
          </button>

          {showSources && (
            <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border pt-2.5">
              {CATALOG_SOURCES.filter((src) => src.enabled).map((src) => {
                const active = selectedSources.includes(src.id);
                return (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => toggleSource(src.id)}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      active
                        ? "border-emerald-600 bg-emerald-600 text-white"
                        : "border-border bg-card text-muted-foreground hover:border-slate-400 hover:text-foreground"
                    }`}
                  >
                    {src.shortLabel}
                  </button>
                );
              })}
              {selectedSources.length > 0 && (
                <button
                  type="button"
                  onClick={() => onSourcesChange([])}
                  className="rounded-full px-2 py-1 text-[11px] text-muted-foreground underline hover:text-foreground"
                >
                  Limpar filtro
                </button>
              )}
            </div>
          )}
        </div>

        {submittedError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            <span>{submittedError}</span>
          </div>
        )}

        <button
          type="submit"
          disabled={isLoading}
          className="btn-primary w-full"
        >
          {isLoading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Consultando bases em paralelo…
            </>
          ) : (
            <>
              <Search className="h-4 w-4" />
              Consultar catálogos e gerar MARC 21
            </>
          )}
        </button>
      </form>

      {/* Historico recente da sessao */}
      {recentIsbns.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <p className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <History className="h-3.5 w-3.5" />
            Consultas recentes
          </p>
          <div className="flex flex-wrap gap-1.5">
            {recentIsbns.map((isbn) => (
              <button
                key={isbn}
                type="button"
                disabled={isLoading}
                onClick={() => {
                  setMode("isbn");
                  setIsbnRaw(isbn);
                  onLookup({
                    isbn,
                    sources:
                      selectedSources.length > 0 ? selectedSources : undefined,
                  });
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary/60 px-2 py-1 text-[11px] font-mono text-foreground transition-colors hover:bg-secondary"
              >
                <BookOpen className="h-3 w-3 text-emerald-700" />
                {formatIsbn13(isbn)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
