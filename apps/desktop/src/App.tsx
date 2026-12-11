import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookMarked,
  Camera,
  CheckCircle2,
  Keyboard,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  BarcodeDetection,
  CatalogLookupRequest,
  CatalogLookupResponse,
  HealthResponse,
  IsbnPayload,
  MarcFieldProvenance,
} from "@/lib/contracts";
import {
  addBatchItem,
  checkSidecarHealth,
  deleteBatchItem,
  listBatchItems,
  loadSidecarConfig,
  lookupCatalog,
  saveSidecarConfig,
  type BatchQueueItem,
  type SidecarConnectionConfig,
} from "@/lib/api";
import {
  buildSourceSummary,
  extractBookSummary,
  parseMrkRecord,
  toPymarcJson,
  type ParsedMarcRecord,
} from "@/lib/marc-parser";
import { Scanner } from "@/components/Scanner";
import { IsbnInput } from "@/components/IsbnInput";
import { MarcReviewer } from "@/components/MarcReviewer";
import { BatchQueue } from "@/components/BatchQueue";
import { ExportDialog } from "@/components/ExportDialog";

type InputTab = "scanner" | "manual";

interface ToastMessage {
  id: number;
  tone: "success" | "error" | "info";
  text: string;
}

export default function App() {
  const [sidecarConfig, setSidecarConfig] = useState<SidecarConnectionConfig>(
    () => loadSidecarConfig(),
  );
  const [portDraft, setPortDraft] = useState<string>(String(sidecarConfig.port));
  const [tokenDraft, setTokenDraft] = useState<string>(sidecarConfig.token);
  const [showConnectionPanel, setShowConnectionPanel] = useState<boolean>(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [isCheckingHealth, setIsCheckingHealth] = useState<boolean>(false);

  const [inputTab, setInputTab] = useState<InputTab>("scanner");
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [recentIsbns, setRecentIsbns] = useState<string[]>([]);

  const [isLookingUp, setIsLookingUp] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] =
    useState<CatalogLookupResponse | null>(null);
  const [currentRecord, setCurrentRecord] = useState<ParsedMarcRecord | null>(
    null,
  );
  const [currentProvenance, setCurrentProvenance] = useState<
    MarcFieldProvenance[]
  >([]);

  const [batchItems, setBatchItems] = useState<BatchQueueItem[]>([]);
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [isLoadingBatch, setIsLoadingBatch] = useState<boolean>(false);
  const [isAddingToBatch, setIsAddingToBatch] = useState<boolean>(false);
  const [removingBatchId, setRemovingBatchId] = useState<string | null>(null);

  const [exportDialogOpen, setExportDialogOpen] = useState<boolean>(false);
  const [exportTargetIds, setExportTargetIds] = useState<string[]>([]);

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lookupAbortRef = useRef<AbortController | null>(null);

  const pushToast = useCallback(
    (text: string, tone: ToastMessage["tone"] = "info") => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ id: Date.now(), tone, text });
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
      }, 4200);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      lookupAbortRef.current?.abort();
    };
  }, []);

  const refreshHealth = useCallback(
    async (config: SidecarConnectionConfig) => {
      setIsCheckingHealth(true);
      try {
        const result = await checkSidecarHealth(config);
        setHealth(result);
        setHealthError(null);
        return true;
      } catch (err) {
        setHealth(null);
        setHealthError(
          err instanceof Error
            ? err.message
            : "Sidecar Python local indisponível.",
        );
        return false;
      } finally {
        setIsCheckingHealth(false);
      }
    },
    [],
  );

  const refreshBatchQueue = useCallback(
    async (config: SidecarConnectionConfig) => {
      setIsLoadingBatch(true);
      try {
        const items = await listBatchItems(config);
        setBatchItems(items);
        setSelectedBatchIds((prev) =>
          prev.filter((id) => items.some((item) => item.id === id)),
        );
      } catch {
        // Mantem estado atual caso o sidecar ainda nao esteja iniciado
      } finally {
        setIsLoadingBatch(false);
      }
    },
    [],
  );

  useEffect(() => {
    void (async () => {
      const ok = await refreshHealth(sidecarConfig);
      if (ok) {
        await refreshBatchQueue(sidecarConfig);
      }
    })();
  }, [sidecarConfig, refreshHealth, refreshBatchQueue]);

  const handleSaveConnection = () => {
    const parsedPort = Number.parseInt(portDraft, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      pushToast("Informe uma porta local válida (1 a 65535).", "error");
      return;
    }
    const nextConfig: SidecarConnectionConfig = {
      port: parsedPort,
      token: tokenDraft.trim(),
    };
    saveSidecarConfig(nextConfig);
    setSidecarConfig(nextConfig);
    setShowConnectionPanel(false);
    pushToast(
      `Conexão local atualizada para 127.0.0.1:${nextConfig.port}.`,
      "info",
    );
  };

  const executeLookup = useCallback(
    async (request: CatalogLookupRequest) => {
      lookupAbortRef.current?.abort();
      const controller = new AbortController();
      lookupAbortRef.current = controller;

      setIsLookingUp(true);
      setLookupError(null);

      try {
        const response = await lookupCatalog(
          sidecarConfig,
          request,
          controller.signal,
        );
        const parsed = parseMrkRecord(response.merged_record_mrk);

        setLookupResult(response);
        setCurrentRecord(parsed);
        setCurrentProvenance(response.marc_fields_with_provenance);

        if (request.isbn) {
          const isbnValue = request.isbn;
          setRecentIsbns((prev) =>
            [isbnValue, ...prev.filter((item) => item !== isbnValue)].slice(
              0,
              8,
            ),
          );
        }

        const summary = extractBookSummary(parsed);
        pushToast(`Registro MARC 21 carregado: ${summary.title}`, "success");
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : "Falha ao consultar as bases bibliográficas.";
        setLookupError(message);
        pushToast(message, "error");
      } finally {
        if (!controller.signal.aborted) {
          setIsLookingUp(false);
        }
      }
    },
    [sidecarConfig, pushToast],
  );

  const handleIsbnDetected = useCallback(
    (payload: IsbnPayload, detection: BarcodeDetection) => {
      pushToast(
        `Código ${detection.format} detectado: ${detection.normalized.formatted13}`,
        "info",
      );
      void executeLookup({
        isbn: payload.normalized_isbn13 ?? payload.isbn,
        sources: selectedSources.length > 0 ? selectedSources : undefined,
      });
    },
    [executeLookup, pushToast, selectedSources],
  );

  const handleAddCurrentToBatch = useCallback(async (): Promise<string | null> => {
    if (!currentRecord) {
      return null;
    }
    setIsAddingToBatch(true);
    try {
      const summary = extractBookSummary(currentRecord);
      const sourceSummary = buildSourceSummary(currentProvenance);
      const response = await addBatchItem(sidecarConfig, {
        record_json: toPymarcJson(currentRecord),
        isbn: summary.isbn,
        title: summary.title,
        source_summary: sourceSummary,
      });

      await refreshBatchQueue(sidecarConfig);
      pushToast(
        `Adicionado à fila em lote (${response.batch_count} ${
          response.batch_count === 1 ? "item" : "itens"
        }).`,
        "success",
      );
      return response.item_id;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Não foi possível adicionar o registro à fila em lote.";
      pushToast(message, "error");
      throw err;
    } finally {
      setIsAddingToBatch(false);
    }
  }, [currentRecord, currentProvenance, sidecarConfig, refreshBatchQueue, pushToast]);

  const handleRemoveBatchItem = useCallback(
    async (itemId: string) => {
      setRemovingBatchId(itemId);
      try {
        await deleteBatchItem(sidecarConfig, itemId);
        setBatchItems((prev) => prev.filter((item) => item.id !== itemId));
        setSelectedBatchIds((prev) => prev.filter((id) => id !== itemId));
        pushToast("Registro removido da fila em lote.", "info");
      } catch (err) {
        pushToast(
          err instanceof Error
            ? err.message
            : "Erro ao remover item da fila em lote.",
          "error",
        );
      } finally {
        setRemovingBatchId(null);
      }
    },
    [sidecarConfig, pushToast],
  );

  const handleToggleSelectBatch = useCallback((itemId: string) => {
    setSelectedBatchIds((prev) =>
      prev.includes(itemId)
        ? prev.filter((id) => id !== itemId)
        : [...prev, itemId],
    );
  }, []);

  const handleToggleSelectAllBatch = useCallback(() => {
    setSelectedBatchIds((prev) =>
      prev.length === batchItems.length
        ? []
        : batchItems.map((item) => item.id),
    );
  }, [batchItems]);

  const handleCopyMrk = useCallback(
    async (mrkText: string) => {
      try {
        await navigator.clipboard.writeText(mrkText);
        pushToast(
          "Registro .mrk copiado para a área de transferência.",
          "success",
        );
      } catch {
        pushToast(
          "Não foi possível acessar a área de transferência neste ambiente.",
          "error",
        );
      }
    },
    [pushToast],
  );

  const handleInspectBatchItem = useCallback(
    (item: BatchQueueItem) => {
      if (item.marc_mrk) {
        setCurrentRecord(parseMrkRecord(item.marc_mrk));
        setCurrentProvenance([]);
        setLookupResult(null);
        pushToast(`Visualizando item da fila: ${item.title}`, "info");
      } else if (item.isbn) {
        void executeLookup({ isbn: item.isbn });
      }
    },
    [executeLookup, pushToast],
  );

  const activeModules = health
    ? Object.entries(health.modules)
        .filter(([, ready]) => ready)
        .map(([name]) => name)
    : [];

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Cabecalho superior */}
      <header className="sticky top-0 z-30 border-b border-border bg-white/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
              <BookMarked className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold leading-tight tracking-tight text-foreground">
                MARC Scanner
              </h1>
              <p className="text-xs text-muted-foreground">
                Leitura de ISBN e geração automatizada de registros MARC 21
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Indicador de saude do sidecar local */}
            <button
              type="button"
              onClick={() => void refreshHealth(sidecarConfig)}
              title={
                health
                  ? `Sidecar v${health.version} ativo em 127.0.0.1:${sidecarConfig.port}. Módulos: ${activeModules.join(", ") || "básico"}`
                  : healthError ?? "Clique para verificar conexão com o sidecar local"
              }
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                health
                  ? "border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                  : "border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  health ? "bg-emerald-500" : "bg-amber-500"
                }`}
              />
              <Server className="h-3.5 w-3.5" />
              <span>
                {isCheckingHealth
                  ? "Verificando sidecar…"
                  : health
                    ? `Sidecar local (${health.version})`
                    : `Sidecar offline (:${sidecarConfig.port})`}
              </span>
              <RefreshCw
                className={`h-3 w-3 ${isCheckingHealth ? "animate-spin" : ""}`}
              />
            </button>

            <button
              type="button"
              onClick={() => setShowConnectionPanel((prev) => !prev)}
              className="btn-secondary px-2.5 py-1.5 text-xs"
              title="Configurar porta e token local do sidecar (127.0.0.1)"
            >
              <Settings2 className="h-3.5 w-3.5" />
              Conexão local
            </button>
          </div>
        </div>

        {/* Painel retratil de configuracao da conexao local 127.0.0.1 */}
        {showConnectionPanel && (
          <div className="border-t border-border bg-slate-50/95 px-4 py-3 sm:px-6">
            <div className="mx-auto flex max-w-[1440px] flex-wrap items-end gap-3">
              <div className="w-36">
                <label
                  htmlFor="sidecar-port-input"
                  className="mb-1 block text-[11px] font-medium text-foreground"
                >
                  Porta (127.0.0.1)
                </label>
                <input
                  id="sidecar-port-input"
                  type="number"
                  min={1}
                  max={65535}
                  value={portDraft}
                  onChange={(e) => setPortDraft(e.target.value)}
                  className="input-field marc-mono py-1.5 text-xs"
                />
              </div>

              <div className="min-w-[240px] flex-1">
                <label
                  htmlFor="sidecar-token-input"
                  className="mb-1 block text-[11px] font-medium text-foreground"
                >
                  Token local efêmero (cabeçalho X-Local-Token)
                </label>
                <input
                  id="sidecar-token-input"
                  type="password"
                  value={tokenDraft}
                  onChange={(e) => setTokenDraft(e.target.value)}
                  placeholder="Gerado automaticamente pelo Tauri ou informado em dev"
                  className="input-field marc-mono py-1.5 text-xs"
                />
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveConnection}
                  className="btn-primary py-1.5 text-xs"
                >
                  Aplicar conexão
                </button>
                <button
                  type="button"
                  onClick={() => setShowConnectionPanel(false)}
                  className="btn-ghost py-1.5 text-xs"
                >
                  Fechar
                </button>
              </div>

              <p className="flex w-full items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />
                Comunicação restrita a 127.0.0.1. Chaves de modelos VLM nunca
                são armazenadas na interface (permanecem exclusivamente no cofre
                do sistema operacional).
              </p>
            </div>
          </div>
        )}
      </header>

      {/* Conteudo principal */}
      <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {/* Aviso quando o sidecar nao esta acessivel */}
        {healthError && (
          <div
            role="status"
            className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/90 px-4 py-3 text-xs text-amber-950"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <p className="font-semibold">
                  Sidecar Python local não detectado em 127.0.0.1:
                  {sidecarConfig.port}
                </p>
                <p className="mt-0.5 text-amber-900/80">
                  {healthError} A leitura de código de barras pela webcam
                  (zxing-wasm) continua funcionando localmente; inicie o backend
                  FastAPI para consultar os catálogos e gerar arquivos .mrc.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void refreshHealth(sidecarConfig)}
              className="btn-secondary py-1.5 text-xs"
            >
              Tentar reconectar
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* Coluna esquerda: Scanner + Entrada Manual + Fila em Lote */}
          <aside className="space-y-5 lg:col-span-4 xl:col-span-4">
            <section className="surface-card overflow-hidden">
              <div className="grid grid-cols-2 border-b border-border bg-muted/40 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setInputTab("scanner")}
                  className={`flex items-center justify-center gap-2 border-b-2 px-3 py-3 transition-colors ${
                    inputTab === "scanner"
                      ? "border-primary bg-card text-primary"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Camera className="h-4 w-4" />
                  Scanner Webcam
                </button>
                <button
                  type="button"
                  onClick={() => setInputTab("manual")}
                  className={`flex items-center justify-center gap-2 border-b-2 px-3 py-3 transition-colors ${
                    inputTab === "manual"
                      ? "border-primary bg-card text-primary"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Keyboard className="h-4 w-4" />
                  ISBN Manual
                </button>
              </div>

              <div className="p-4">
                {inputTab === "scanner" ? (
                  <Scanner
                    onIsbnDetected={handleIsbnDetected}
                    isLookingUp={isLookingUp}
                  />
                ) : (
                  <IsbnInput
                    onLookup={(req) => void executeLookup(req)}
                    isLoading={isLookingUp}
                    recentIsbns={recentIsbns}
                    selectedSources={selectedSources}
                    onSourcesChange={setSelectedSources}
                  />
                )}
              </div>
            </section>

            <BatchQueue
              items={batchItems}
              selectedIds={selectedBatchIds}
              onToggleSelect={handleToggleSelectBatch}
              onToggleSelectAll={handleToggleSelectAllBatch}
              onRemoveItem={handleRemoveBatchItem}
              onRefresh={() => refreshBatchQueue(sidecarConfig)}
              onOpenExport={(ids) => {
                setExportTargetIds(ids);
                setExportDialogOpen(true);
              }}
              onInspectItem={handleInspectBatchItem}
              isLoading={isLoadingBatch}
              removingId={removingBatchId}
            />
          </aside>

          {/* Coluna principal: Revisor Visual MARC 21 */}
          <div className="space-y-4 lg:col-span-8 xl:col-span-8">
            {lookupError && (
              <div
                role="alert"
                className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                  <div>
                    <p className="font-semibold">Erro na consulta de catálogo</p>
                    <p className="mt-0.5 text-red-800">{lookupError}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setLookupError(null)}
                  className="btn-ghost p-1 text-red-700"
                  aria-label="Fechar aviso de erro"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <MarcReviewer
              lookupResult={lookupResult}
              record={currentRecord}
              provenance={currentProvenance}
              onRecordChange={(nextRecord, nextProvenance) => {
                setCurrentRecord(nextRecord);
                setCurrentProvenance(nextProvenance);
              }}
              onAddToBatch={async () => {
                await handleAddCurrentToBatch();
              }}
              onOpenExportSingle={() => {
                setExportTargetIds([]);
                setExportDialogOpen(true);
              }}
              onCopyMrk={handleCopyMrk}
              isLoading={isLookingUp}
              isAddingToBatch={isAddingToBatch}
            />
          </div>
        </div>
      </main>

      {/* Modal de exportacao (.mrc / .xml / .mrk) */}
      <ExportDialog
        open={exportDialogOpen}
        onClose={() => setExportDialogOpen(false)}
        sidecarConfig={sidecarConfig}
        itemIds={exportTargetIds}
        currentRecord={currentRecord}
        ensureCurrentItemInBatch={handleAddCurrentToBatch}
        onExportSuccess={(msg) => pushToast(msg, "success")}
      />

      {/* Toast flutuante */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 flex max-w-md items-center gap-2.5 rounded-lg border px-4 py-3 text-xs font-medium shadow-lg ${
            toast.tone === "success"
              ? "border-emerald-200 bg-emerald-950 text-emerald-50"
              : toast.tone === "error"
                ? "border-red-300 bg-red-950 text-red-50"
                : "border-slate-700 bg-slate-900 text-slate-50"
          }`}
        >
          {toast.tone === "error" ? (
            <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          )}
          <span>{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="ml-2 rounded p-0.5 opacity-70 hover:opacity-100"
            aria-label="Fechar notificação"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
