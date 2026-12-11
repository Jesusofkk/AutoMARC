import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  FileArchive,
  FileCode2,
  FileText,
  Loader2,
  X,
} from "lucide-react";
import type { BatchExportRequest } from "@/lib/contracts";
import {
  exportBatch,
  triggerFileDownload,
  type SidecarConnectionConfig,
} from "@/lib/api";
import {
  serializeMarcXmlPreview,
  serializeMrkRecord,
  type ParsedMarcRecord,
} from "@/lib/marc-parser";

export type ExportFormat = BatchExportRequest["format"];

export interface ExportDialogProps {
  open: boolean;
  onClose: () => void;
  sidecarConfig: SidecarConnectionConfig;
  /** IDs ja salvos na fila em lote (vazio quando exportando apenas o registro atual). */
  itemIds: string[];
  /** Registro atual em memoria (usado para registro unitario ou previa local). */
  currentRecord: ParsedMarcRecord | null;
  /** Registra o registro atual no backend antes de chamar /batch/export quando itemIds estiver vazio. */
  ensureCurrentItemInBatch?: () => Promise<string | null>;
  onExportSuccess?: (message: string) => void;
}

interface FormatOption {
  id: ExportFormat;
  title: string;
  extension: string;
  description: string;
  supportsClipboard: boolean;
}

const FORMAT_OPTIONS: FormatOption[] = [
  {
    id: "mrc",
    title: "MARC 21 Binário (ISO 2709)",
    extension: ".mrc",
    description:
      "Padrão oficial de importação em lote no Koha, Biblivre, Pergamum e Aleph (UTF-8).",
    supportsClipboard: false,
  },
  {
    id: "xml",
    title: "MARCXML (Library of Congress)",
    extension: ".xml",
    description:
      "Formato XML estruturado compatível com repositórios digitais e integrações SRU.",
    supportsClipboard: true,
  },
  {
    id: "mrk",
    title: "Texto MarcEdit",
    extension: ".mrk",
    description:
      "Formato textual legível para conferência humana, revisão e cópia rápida.",
    supportsClipboard: true,
  },
];

export function ExportDialog({
  open,
  onClose,
  sidecarConfig,
  itemIds,
  currentRecord,
  ensureCurrentItemInBatch,
  onExportSuccess,
}: ExportDialogProps) {
  const [format, setFormat] = useState<ExportFormat>("mrc");
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setErrorMessage(null);
    setPreviewText(null);
    setCopied(false);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const selectedOption =
    FORMAT_OPTIONS.find((opt) => opt.id === format) ?? FORMAT_OPTIONS[0];
  const recordCount = itemIds.length > 0 ? itemIds.length : currentRecord ? 1 : 0;

  const resolveExportItemIds = async (): Promise<string[]> => {
    if (itemIds.length > 0) {
      return itemIds;
    }
    if (ensureCurrentItemInBatch) {
      const createdId = await ensureCurrentItemInBatch();
      if (createdId) {
        return [createdId];
      }
    }
    return [];
  };

  const handleDownload = async () => {
    setErrorMessage(null);
    setIsExporting(true);
    try {
      const targetIds = await resolveExportItemIds();
      if (targetIds.length === 0) {
        throw new Error(
          "Nenhum registro disponível para exportar pelo sidecar local.",
        );
      }

      const result = await exportBatch(sidecarConfig, {
        item_ids: targetIds,
        format,
      });

      triggerFileDownload(result.blob, result.filename);
      if (result.textPreview) {
        setPreviewText(result.textPreview);
      }
      onExportSuccess?.(
        `Arquivo ${result.filename} gerado (${targetIds.length} ${
          targetIds.length === 1 ? "registro" : "registros"
        }).`,
      );
    } catch (err) {
      // Para .mrk e .xml de registro unitario, oferece geracao local caso o sidecar esteja indisponivel
      if (currentRecord && itemIds.length === 0 && format !== "mrc") {
        const localText =
          format === "mrk"
            ? serializeMrkRecord(currentRecord)
            : serializeMarcXmlPreview(currentRecord);
        const mime =
          format === "xml"
            ? "application/marcxml+xml;charset=utf-8"
            : "text/plain;charset=utf-8";
        const filename = `marc-scanner-${new Date().toISOString().slice(0, 10)}.${format}`;
        triggerFileDownload(new Blob([localText], { type: mime }), filename);
        setPreviewText(localText);
        onExportSuccess?.(
          `Arquivo ${filename} baixado localmente (sidecar offline).`,
        );
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Falha ao exportar registros MARC 21.",
        );
      }
    } finally {
      setIsExporting(false);
    }
  };

  const handleCopyText = async () => {
    if (!selectedOption.supportsClipboard) {
      return;
    }
    setErrorMessage(null);
    setIsExporting(true);
    try {
      let content = previewText;

      if (!content) {
        const targetIds = await resolveExportItemIds();
        if (targetIds.length > 0) {
          try {
            const result = await exportBatch(sidecarConfig, {
              item_ids: targetIds,
              format,
            });
            content = result.textPreview;
          } catch (sidecarErr) {
            if (currentRecord && itemIds.length === 0) {
              content =
                format === "mrk"
                  ? serializeMrkRecord(currentRecord)
                  : serializeMarcXmlPreview(currentRecord);
            } else {
              throw sidecarErr;
            }
          }
        } else if (currentRecord) {
          content =
            format === "mrk"
              ? serializeMrkRecord(currentRecord)
              : serializeMarcXmlPreview(currentRecord);
        }
      }

      if (!content) {
        throw new Error("Não há conteúdo textual disponível para cópia.");
      }

      setPreviewText(content);
      await navigator.clipboard.writeText(content);
      setCopied(true);
      onExportSuccess?.(
        `Conteúdo ${selectedOption.extension} copiado para a área de transferência.`,
      );
      window.setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Não foi possível copiar o conteúdo para a área de transferência.",
      );
    } finally {
      setIsExporting(false);
    }
  };

  const renderFormatIcon = (id: ExportFormat) => {
    switch (id) {
      case "mrc":
        return <FileArchive className="h-4 w-4 text-emerald-700" />;
      case "xml":
        return <FileCode2 className="h-4 w-4 text-indigo-700" />;
      case "mrk":
        return <FileText className="h-4 w-4 text-amber-700" />;
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2
              id="export-dialog-title"
              className="text-base font-semibold text-foreground"
            >
              Exportar registros MARC 21
            </h2>
            <p className="text-xs text-muted-foreground">
              {recordCount}{" "}
              {recordCount === 1
                ? "registro selecionado para exportação"
                : "registros selecionados para exportação em lote"}{" "}
              via <span className="font-mono">/batch/export</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost p-1.5"
            aria-label="Fechar janela de exportação"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Selecao de formato */}
          <div className="space-y-2">
            <p className="text-xs font-medium text-foreground">
              Escolha o formato de saída (UTF-8):
            </p>
            <div className="space-y-2">
              {FORMAT_OPTIONS.map((option) => {
                const active = format === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => {
                      setFormat(option.id);
                      setPreviewText(null);
                      setErrorMessage(null);
                    }}
                    className={`flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
                      active
                        ? "border-primary bg-emerald-50/50 ring-1 ring-primary"
                        : "border-border bg-white hover:bg-muted/40"
                    }`}
                  >
                    <div className="mt-0.5">{renderFormatIcon(option.id)}</div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {option.title}
                        </span>
                        <span className="marc-mono rounded bg-secondary px-1.5 py-0.5 text-[11px] font-semibold text-foreground">
                          {option.extension}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {option.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
              <span>{errorMessage}</span>
            </div>
          )}

          {previewText && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                Prévia gerada ({selectedOption.extension}):
              </p>
              <pre className="marc-mono max-h-44 overflow-auto rounded-lg border border-border bg-slate-950 p-3 text-[11px] leading-5 text-emerald-200">
                {previewText}
              </pre>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost text-xs"
          >
            Fechar
          </button>

          <div className="flex items-center gap-2">
            {selectedOption.supportsClipboard && (
              <button
                type="button"
                disabled={isExporting || recordCount === 0}
                onClick={() => void handleCopyText()}
                className="btn-secondary text-xs"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    Copiado
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copiar {selectedOption.extension}
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              disabled={isExporting || recordCount === 0}
              onClick={() => void handleDownload()}
              className="btn-primary text-xs"
            >
              {isExporting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Gerando arquivo…
                </>
              ) : (
                <>
                  <Download className="h-3.5 w-3.5" />
                  Baixar {selectedOption.extension}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
