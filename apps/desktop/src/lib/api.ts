// Cliente HTTP para comunicacao exclusiva com o sidecar Python local em 127.0.0.1.
// Exige X-Local-Token em todas as requisicoes e bloqueia qualquer host nao-local.
// Nenhuma chave de API VLM ou segredo externo transita por este modulo.

import type {
  BatchExportRequest,
  BatchItemRequest,
  BatchItemResponse,
  CatalogLookupRequest,
  CatalogLookupResponse,
  HealthResponse,
} from "./contracts";

export interface SidecarConnectionConfig {
  /** Porta efemera do sidecar FastAPI escutando em 127.0.0.1. */
  port: number;
  /** Token efemero gerado na inicializacao enviado em X-Local-Token. */
  token: string;
}

export interface BatchQueueItem {
  id: string;
  session_id?: string;
  isbn: string;
  title: string;
  source_summary: string;
  created_at: number;
  /** Representacao opcional em .mrk ou JSON para visualizacao rapida na UI. */
  marc_mrk?: string;
  record_json?: unknown;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  format: BatchExportRequest["format"];
  textPreview: string | null;
}

export class SidecarApiError extends Error {
  public readonly status: number;
  public readonly detail: string;

  constructor(message: string, status: number, detail = "") {
    super(message);
    this.name = "SidecarApiError";
    this.status = status;
    this.detail = detail;
  }
}

interface InjectedDesktopConfig {
  sidecarPort?: number;
  sidecarToken?: string;
}

declare global {
  interface Window {
    __MARC_SCANNER_CONFIG__?: InjectedDesktopConfig;
  }
}

const STORAGE_KEY_PORT = "marc_scanner_sidecar_port";
const STORAGE_KEY_TOKEN = "marc_scanner_sidecar_token";
const DEFAULT_SIDECAR_PORT = 8765;

/**
 * Resolve a configuracao de conexao com o sidecar local (Tauri window config -> env -> storage).
 */
export function loadSidecarConfig(): SidecarConnectionConfig {
  const injected =
    typeof window !== "undefined" ? window.__MARC_SCANNER_CONFIG__ : undefined;

  const envPortRaw = import.meta.env.VITE_SIDECAR_PORT as string | undefined;
  const envToken = import.meta.env.VITE_SIDECAR_TOKEN as string | undefined;

  let storedPort: number | null = null;
  let storedToken = "";
  if (typeof window !== "undefined" && window.localStorage) {
    const rawPort = window.localStorage.getItem(STORAGE_KEY_PORT);
    if (rawPort) {
      const parsed = Number.parseInt(rawPort, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        storedPort = parsed;
      }
    }
    storedToken = window.localStorage.getItem(STORAGE_KEY_TOKEN) ?? "";
  }

  const envPort = envPortRaw ? Number.parseInt(envPortRaw, 10) : NaN;
  const port =
    injected?.sidecarPort && injected.sidecarPort > 0
      ? injected.sidecarPort
      : Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
        ? envPort
        : storedPort ?? DEFAULT_SIDECAR_PORT;

  const token =
    injected?.sidecarToken ??
    (envToken && envToken.length > 0 ? envToken : storedToken);

  return { port, token };
}

/**
 * Salva porta e token efemero local para sessoes de desenvolvimento sem Tauri.
 */
export function saveSidecarConfig(config: SidecarConnectionConfig): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  const safePort = sanitizePort(config.port);
  window.localStorage.setItem(STORAGE_KEY_PORT, String(safePort));
  window.localStorage.setItem(STORAGE_KEY_TOKEN, config.token.trim());
}

function sanitizePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SidecarApiError(
      "Porta do sidecar inválida. Informe um número inteiro entre 1 e 65535.",
      0,
    );
  }
  return port;
}

/**
 * Monta URL estritamente em 127.0.0.1 para impedir trafego para hosts externos.
 */
export function buildLocalSidecarUrl(
  config: SidecarConnectionConfig,
  path: string,
): string {
  const safePort = sanitizePort(config.port);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `http://127.0.0.1:${safePort}${normalizedPath}`;
}

function buildHeaders(
  config: SidecarConnectionConfig,
  contentType?: string,
): HeadersInit {
  const headers: Record<string, string> = {
    "X-Local-Token": config.token.trim(),
  };
  if (contentType) {
    headers["Content-Type"] = contentType;
  }
  return headers;
}

async function parseErrorResponse(response: Response): Promise<SidecarApiError> {
  let detail = "";
  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const data = (await response.json()) as { detail?: unknown; message?: unknown };
      if (typeof data.detail === "string") {
        detail = data.detail;
      } else if (typeof data.message === "string") {
        detail = data.message;
      } else if (data.detail) {
        detail = JSON.stringify(data.detail);
      }
    } else {
      detail = (await response.text()).trim();
    }
  } catch {
    detail = response.statusText;
  }

  if (response.status === 401 || response.status === 403) {
    return new SidecarApiError(
      "Autenticação recusada pelo sidecar local. Verifique o cabeçalho X-Local-Token nas configurações de conexão.",
      response.status,
      detail,
    );
  }

  if (response.status === 404) {
    return new SidecarApiError(
      detail || "Registro ou recurso não encontrado no catálogo local.",
      response.status,
      detail,
    );
  }

  return new SidecarApiError(
    detail || `Erro na API local do sidecar (HTTP ${response.status}).`,
    response.status,
    detail,
  );
}

async function fetchLocal(
  config: SidecarConnectionConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const url = buildLocalSidecarUrl(config, path);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...buildHeaders(config),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return response;
  } catch (err) {
    if (err instanceof SidecarApiError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new SidecarApiError("Requisição cancelada pelo usuário.", 0);
    }
    throw new SidecarApiError(
      `Não foi possível conectar ao sidecar local em 127.0.0.1:${config.port}. Verifique se o backend Python está em execução.`,
      0,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * GET /health — verifica prontidao do sidecar e modulos carregados.
 */
export async function checkSidecarHealth(
  config: SidecarConnectionConfig,
  signal?: AbortSignal,
): Promise<HealthResponse> {
  const response = await fetchLocal(config, "/health", {
    method: "GET",
    signal,
  });
  return (await response.json()) as HealthResponse;
}

/**
 * GET /catalog/lookup — consulta fontes bibliograficas em paralelo e retorna MARC 21 mesclado.
 */
export async function lookupCatalog(
  config: SidecarConnectionConfig,
  params: CatalogLookupRequest,
  signal?: AbortSignal,
): Promise<CatalogLookupResponse> {
  const search = new URLSearchParams();
  if (params.isbn && params.isbn.trim()) {
    search.set("isbn", params.isbn.trim());
  }
  if (params.title && params.title.trim()) {
    search.set("title", params.title.trim());
  }
  if (params.author && params.author.trim()) {
    search.set("author", params.author.trim());
  }
  if (params.sources && params.sources.length > 0) {
    for (const sourceId of params.sources) {
      search.append("sources", sourceId);
    }
  }

  const queryString = search.toString();
  const response = await fetchLocal(
    config,
    `/catalog/lookup${queryString ? `?${queryString}` : ""}`,
    {
      method: "GET",
      signal,
    },
  );
  return (await response.json()) as CatalogLookupResponse;
}

function normalizeQueueItem(raw: unknown): BatchQueueItem | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj.id === "string"
      ? obj.id
      : typeof obj.item_id === "string"
        ? obj.item_id
        : null;
  if (!id) {
    return null;
  }

  const createdRaw = obj.created_at;
  let createdAt = Date.now();
  if (typeof createdRaw === "number") {
    createdAt = createdRaw < 1e12 ? createdRaw * 1000 : createdRaw;
  } else if (typeof createdRaw === "string") {
    const parsed = Date.parse(createdRaw);
    if (!Number.isNaN(parsed)) {
      createdAt = parsed;
    }
  }

  const sourceSummary =
    typeof obj.source_summary === "string"
      ? obj.source_summary
      : typeof obj.provenance_summary === "string"
        ? obj.provenance_summary
        : "Catálogo mesclado";

  return {
    id,
    session_id: typeof obj.session_id === "string" ? obj.session_id : undefined,
    isbn: typeof obj.isbn === "string" ? obj.isbn : "",
    title: typeof obj.title === "string" ? obj.title : "Registro sem título",
    source_summary: sourceSummary,
    created_at: createdAt,
    marc_mrk: typeof obj.marc_mrk === "string" ? obj.marc_mrk : undefined,
    record_json: obj.record_json ?? obj.marc_json,
  };
}

/**
 * GET /batch/items — lista registros acumulados na fila de lote da sessao.
 */
export async function listBatchItems(
  config: SidecarConnectionConfig,
  sessionId?: string,
  signal?: AbortSignal,
): Promise<BatchQueueItem[]> {
  const path = sessionId
    ? `/batch/items?session_id=${encodeURIComponent(sessionId)}`
    : "/batch/items";
  const response = await fetchLocal(config, path, {
    method: "GET",
    signal,
  });
  const payload: unknown = await response.json();

  let rawList: unknown[] = [];
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (
    payload &&
    typeof payload === "object" &&
    Array.isArray((payload as { items?: unknown[] }).items)
  ) {
    rawList = (payload as { items: unknown[] }).items;
  }

  const normalized: BatchQueueItem[] = [];
  for (const entry of rawList) {
    const item = normalizeQueueItem(entry);
    if (item) {
      normalized.push(item);
    }
  }
  return normalized;
}

/**
 * POST /batch/items — adiciona um registro MARC 21 revisado a fila de lote.
 */
export async function addBatchItem(
  config: SidecarConnectionConfig,
  body: BatchItemRequest,
): Promise<BatchItemResponse> {
  const response = await fetchLocal(config, "/batch/items", {
    method: "POST",
    headers: buildHeaders(config, "application/json"),
    body: JSON.stringify(body),
  });
  return (await response.json()) as BatchItemResponse;
}

/**
 * DELETE /batch/items/{id} — remove um item da fila de lote.
 */
export async function deleteBatchItem(
  config: SidecarConnectionConfig,
  itemId: string,
): Promise<{ ok: boolean }> {
  const response = await fetchLocal(
    config,
    `/batch/items/${encodeURIComponent(itemId)}`,
    {
      method: "DELETE",
    },
  );
  return (await response.json()) as { ok: boolean };
}

function extractFilenameFromHeader(
  disposition: string | null,
  fallbackFormat: BatchExportRequest["format"],
): string {
  if (disposition) {
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim());
      } catch {
        // segue para o fallback abaixo
      }
    }
    const basicMatch = disposition.match(/filename="?([^";]+)"?/i);
    if (basicMatch?.[1]) {
      return basicMatch[1].trim();
    }
  }
  const stamp = new Date().toISOString().slice(0, 10);
  return `marc-scanner-${stamp}.${fallbackFormat}`;
}

/**
 * POST /batch/export — solicita geracao de stream .mrc, .xml ou .mrk pelo sidecar pymarc.
 */
export async function exportBatch(
  config: SidecarConnectionConfig,
  body: BatchExportRequest,
): Promise<ExportResult> {
  const response = await fetchLocal(config, "/batch/export", {
    method: "POST",
    headers: buildHeaders(config, "application/json"),
    body: JSON.stringify(body),
  });

  const blob = await response.blob();
  const filename = extractFilenameFromHeader(
    response.headers.get("content-disposition"),
    body.format,
  );
  const textPreview =
    body.format === "mrk" || body.format === "xml" ? await blob.text() : null;

  return {
    blob,
    filename,
    format: body.format,
    textPreview,
  };
}

/**
 * Dispara o download de um Blob como arquivo local no navegador/WebView Tauri.
 */
export function triggerFileDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type VisionStageUsed = "barcode" | "ocr" | "vlm" | "none";
export type VlmProviderId = "gemini" | "openai" | "ollama";

export interface VisionOcrQuery {
  title: string | null;
  author: string | null;
  publisher: string | null;
  raw_text: string;
  mean_confidence: number;
  is_sufficient: boolean;
  isbn_candidates: string[];
}

export interface VisionVlmMetadata {
  title: string | null;
  subtitle: string | null;
  authors: string[];
  publisher: string | null;
  edition: string | null;
  isbn: string | null;
  confidence: number;
}

export interface VisionAnalyzeResponse {
  isbn_candidates: string[];
  ocr_query: VisionOcrQuery | null;
  vlm_metadata: VisionVlmMetadata | null;
  stage_used: VisionStageUsed;
  sharpness_score?: number | null;
  is_blurry?: boolean;
  warnings?: string[];
}

export interface VisionAnalyzeOptions {
  useVlm?: boolean;
  vlmProvider?: VlmProviderId;
  vlmModel?: string;
  vlmBaseUrl?: string;
  filename?: string;
  signal?: AbortSignal;
}

export interface VlmProviderStatusResponse {
  provider: VlmProviderId;
  configured: boolean;
  requires_key: boolean;
}

export interface VlmKeySaveRequest {
  provider: VlmProviderId;
  api_key: string;
}

export interface VlmConnectionTestRequest {
  provider: VlmProviderId;
  model?: string;
  base_url?: string;
}

export interface VlmConnectionTestResponse {
  ok: boolean;
  provider: VlmProviderId;
  model: string;
  message: string;
  latency_ms?: number | null;
}

/**
 * POST /vision/analyze — executa a cascata de visão (barcode -> RapidOCR -> VLM opcional).
 */
export async function analyzeVisionImage(
  config: SidecarConnectionConfig,
  image: Blob | File,
  options: VisionAnalyzeOptions = {},
): Promise<VisionAnalyzeResponse> {
  const formData = new FormData();
  const filename =
    options.filename ??
    (image instanceof File && image.name ? image.name : "capa.jpg");
  formData.append("image", image, filename);
  formData.append("use_vlm", options.useVlm ? "true" : "false");

  if (options.vlmProvider) {
    formData.append("vlm_provider", options.vlmProvider);
  }
  if (options.vlmModel && options.vlmModel.trim()) {
    formData.append("vlm_model", options.vlmModel.trim());
  }
  if (options.vlmBaseUrl && options.vlmBaseUrl.trim()) {
    formData.append("vlm_base_url", options.vlmBaseUrl.trim());
  }

  const response = await fetchLocal(config, "/vision/analyze", {
    method: "POST",
    body: formData,
    signal: options.signal,
  });
  return (await response.json()) as VisionAnalyzeResponse;
}

/**
 * GET /vision/vlm/status — consulta se há chave salva no cofre do SO (sem expor a chave).
 */
export async function getVlmProviderStatus(
  config: SidecarConnectionConfig,
  provider: VlmProviderId,
  signal?: AbortSignal,
): Promise<VlmProviderStatusResponse> {
  const response = await fetchLocal(
    config,
    `/vision/vlm/status?provider=${encodeURIComponent(provider)}`,
    {
      method: "GET",
      signal,
    },
  );
  return (await response.json()) as VlmProviderStatusResponse;
}

/**
 * POST /vision/vlm/config — grava a chave VLM no cofre do SO via sidecar local autenticado.
 */
export async function saveVlmApiKeyViaSidecar(
  config: SidecarConnectionConfig,
  body: VlmKeySaveRequest,
): Promise<VlmProviderStatusResponse> {
  const response = await fetchLocal(config, "/vision/vlm/config", {
    method: "POST",
    headers: buildHeaders(config, "application/json"),
    body: JSON.stringify(body),
  });
  return (await response.json()) as VlmProviderStatusResponse;
}

/**
 * DELETE /vision/vlm/config — remove a chave VLM do cofre do SO via sidecar local.
 */
export async function deleteVlmApiKeyViaSidecar(
  config: SidecarConnectionConfig,
  provider: VlmProviderId,
): Promise<VlmProviderStatusResponse> {
  const response = await fetchLocal(
    config,
    `/vision/vlm/config?provider=${encodeURIComponent(provider)}`,
    {
      method: "DELETE",
    },
  );
  return (await response.json()) as VlmProviderStatusResponse;
}

/**
 * POST /vision/vlm/test — valida conectividade com o provedor VLM usando a credencial do cofre.
 */
export async function testVlmConnection(
  config: SidecarConnectionConfig,
  body: VlmConnectionTestRequest,
  signal?: AbortSignal,
): Promise<VlmConnectionTestResponse> {
  const response = await fetchLocal(config, "/vision/vlm/test", {
    method: "POST",
    headers: buildHeaders(config, "application/json"),
    body: JSON.stringify(body),
    signal,
  });
  return (await response.json()) as VlmConnectionTestResponse;
}
