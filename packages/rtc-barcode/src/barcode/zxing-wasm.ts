// Wrapper de leitura de codigo de barras em tempo real para webcam e imagens estaticas
// baseado em zxing-wasm (carregado via CDN ESM com suporte a modulo injetado)
// e fallback automatico para a API nativa BarcodeDetector quando disponivel.

import type { IsbnPayload } from "../types";
import {
  normalizeIsbn,
  toIsbnPayload,
  type NormalizedIsbn,
} from "./isbn-ui";

export type SupportedBarcodeFormat =
  | "EAN-13"
  | "EAN-8"
  | "UPC-A"
  | "UPC-E"
  | "Code128";

export type BarcodeEngineName = "zxing-wasm" | "barcode-detector";

export type ScannerStatus =
  | "idle"
  | "loading-engine"
  | "requesting-camera"
  | "scanning"
  | "paused"
  | "error";

export interface BarcodePoint {
  x: number;
  y: number;
}

export interface BarcodePosition {
  topLeft: BarcodePoint;
  topRight: BarcodePoint;
  bottomRight: BarcodePoint;
  bottomLeft: BarcodePoint;
}

export interface ZxingReadResult {
  isValid?: boolean;
  text: string;
  format: string;
  position?: BarcodePosition;
}

export interface ZxingReaderOptions {
  formats?: SupportedBarcodeFormat[];
  tryHarder?: boolean;
  tryRotate?: boolean;
  tryInvert?: boolean;
  tryDownscale?: boolean;
  maxNumberOfSymbols?: number;
}

export interface ZxingPrepareOptions {
  overrides?: {
    locateFile?: (path: string, prefix: string) => string;
  };
  fireImmediately?: boolean;
}

/**
 * Interface minima compativel com zxing-wasm/reader (v2+).
 */
export interface ZxingReaderModule {
  readBarcodes?: (
    input: Blob | ImageData,
    options?: ZxingReaderOptions,
  ) => Promise<ZxingReadResult[]>;
  readBarcodesFromImageData?: (
    imageData: ImageData,
    options?: ZxingReaderOptions,
  ) => Promise<ZxingReadResult[]>;
  prepareZXingModule?: (options?: ZxingPrepareOptions) => unknown;
}

export interface ZxingLoadOptions {
  /** URL ESM do modulo reader do zxing-wasm. */
  moduleUrl?: string;
  /** URLs alternativas caso a primeira CDN falhe. */
  fallbackModuleUrls?: string[];
  /** URL explicita para o binario zxing_reader.wasm (opcional). */
  wasmUrl?: string;
  /** Modulo pre-carregado (util em testes unitarios ou bundles locais). */
  readerModule?: ZxingReaderModule;
}

export interface DecodeBarcodeOptions extends ZxingLoadOptions {
  formats?: SupportedBarcodeFormat[];
  tryHarder?: boolean;
  allowNonBookEan?: boolean;
}

export interface BarcodeDetection {
  rawText: string;
  format: string;
  normalized: NormalizedIsbn;
  payload: IsbnPayload;
  timestamp: number;
  engine: BarcodeEngineName;
  position?: BarcodePosition;
}

export interface CameraDeviceInfo {
  deviceId: string;
  label: string;
}

export interface WebcamScannerOptions extends DecodeBarcodeOptions {
  videoElement: HTMLVideoElement;
  onDetect: (detection: BarcodeDetection) => void;
  onError?: (error: Error) => void;
  onStatusChange?: (status: ScannerStatus, engine: BarcodeEngineName | null) => void;
  /** Intervalo minimo entre leituras de frames em ms (padrao: 66ms ≈ 15 FPS). */
  scanIntervalMs?: number;
  /** Janela de deduplicacao do mesmo ISBN em ms (padrao: 2500ms). */
  dedupeWindowMs?: number;
  /** ID de camera especifica selecionada pelo usuario. */
  deviceId?: string;
  /** Preferencia de camera quando deviceId nao e informado. */
  facingMode?: "environment" | "user";
}

interface NativeBarcodeDetectorResult {
  rawValue: string;
  format: string;
  cornerPoints?: BarcodePoint[];
}

interface NativeBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<NativeBarcodeDetectorResult[]>;
}

interface NativeBarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): NativeBarcodeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}

const DEFAULT_ZXING_MODULE_URL =
  "https://cdn.jsdelivr.net/npm/zxing-wasm@2.1.0/dist/es/reader/index.js";

const DEFAULT_FALLBACK_MODULE_URLS = [
  "https://esm.sh/zxing-wasm@2.1.0/reader",
  "https://unpkg.com/zxing-wasm@2.1.0/dist/es/reader/index.js",
];

const DEFAULT_FORMATS: SupportedBarcodeFormat[] = ["EAN-13", "EAN-8", "UPC-A"];

let cachedZxingPromise: Promise<ZxingReaderModule> | null = null;
let cachedModuleKey: string | null = null;

function isZxingReaderModule(candidate: unknown): candidate is ZxingReaderModule {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const mod = candidate as Record<string, unknown>;
  return (
    typeof mod.readBarcodes === "function" ||
    typeof mod.readBarcodesFromImageData === "function"
  );
}

function getNativeBarcodeDetectorCtor(): NativeBarcodeDetectorConstructor | null {
  if (typeof globalThis === "undefined") {
    return null;
  }
  const candidate = (
    globalThis as unknown as { BarcodeDetector?: NativeBarcodeDetectorConstructor }
  ).BarcodeDetector;
  return typeof candidate === "function" ? candidate : null;
}

function mapNativeFormatName(format: string): string {
  switch (format.toLowerCase()) {
    case "ean_13":
      return "EAN-13";
    case "ean_8":
      return "EAN-8";
    case "upc_a":
      return "UPC-A";
    case "upc_e":
      return "UPC-E";
    case "code_128":
      return "Code128";
    default:
      return format.toUpperCase();
  }
}

function mapFormatsToNative(formats: SupportedBarcodeFormat[]): string[] {
  return formats.map((fmt) => {
    switch (fmt) {
      case "EAN-13":
        return "ean_13";
      case "EAN-8":
        return "ean_8";
      case "UPC-A":
        return "upc_a";
      case "UPC-E":
        return "upc_e";
      case "Code128":
        return "code_128";
    }
  });
}

function buildCameraErrorMessage(err: unknown): Error {
  if (err instanceof DOMException) {
    switch (err.name) {
      case "NotAllowedError":
      case "PermissionDeniedError":
        return new Error(
          "Permissão de câmera negada. Autorize o acesso à webcam nas configurações do sistema ou navegador.",
        );
      case "NotFoundError":
      case "DevicesNotFoundError":
        return new Error(
          "Nenhuma webcam encontrada neste dispositivo. Use a entrada manual de ISBN ou envie uma foto do código de barras.",
        );
      case "NotReadableError":
      case "TrackStartError":
        return new Error(
          "A câmera está sendo usada por outro aplicativo. Feche outros programas de vídeo e tente novamente.",
        );
      case "OverconstrainedError":
        return new Error(
          "A câmera selecionada não suporta a resolução solicitada. Selecione outro dispositivo de vídeo.",
        );
      case "SecurityError":
        return new Error(
          "Acesso à câmera bloqueado por contexto inseguro. Execute o aplicativo pelo Tauri ou em localhost/HTTPS.",
        );
      default:
        return new Error(`Falha ao iniciar a webcam (${err.name}): ${err.message}`);
    }
  }
  if (err instanceof Error) {
    return err;
  }
  return new Error("Erro desconhecido ao acessar a câmera local.");
}

/**
 * Carrega dinamicamente o modulo reader do zxing-wasm (via CDN ESM ou modulo injetado).
 */
export async function loadZxingReader(
  options: ZxingLoadOptions = {},
): Promise<ZxingReaderModule> {
  if (options.readerModule) {
    return options.readerModule;
  }

  const urls = [
    options.moduleUrl ?? DEFAULT_ZXING_MODULE_URL,
    ...(options.fallbackModuleUrls ?? DEFAULT_FALLBACK_MODULE_URLS),
  ];
  const cacheKey = `${urls.join("|")}::${options.wasmUrl ?? ""}`;

  if (cachedZxingPromise && cachedModuleKey === cacheKey) {
    return cachedZxingPromise;
  }

  const loaderPromise = (async () => {
    const errors: string[] = [];

    for (const url of urls) {
      try {
        const imported: unknown = await import(/* @vite-ignore */ url);
        if (!isZxingReaderModule(imported)) {
          errors.push(`${url}: módulo não expõe readBarcodes`);
          continue;
        }

        if (options.wasmUrl && typeof imported.prepareZXingModule === "function") {
          const customWasmUrl = options.wasmUrl;
          imported.prepareZXingModule({
            overrides: {
              locateFile: (path: string, prefix: string) =>
                path.endsWith(".wasm") ? customWasmUrl : `${prefix}${path}`,
            },
          });
        }

        return imported;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${url}: ${message}`);
      }
    }

    cachedZxingPromise = null;
    cachedModuleKey = null;
    throw new Error(
      `Não foi possível carregar zxing-wasm pelas CDNs configuradas (${errors.join("; ")}).`,
    );
  })();

  cachedZxingPromise = loaderPromise;
  cachedModuleKey = cacheKey;
  return loaderPromise;
}

/**
 * Limpa o cache em memoria do modulo zxing-wasm (util em testes ou troca de URL).
 */
export function resetZxingLoaderCache(): void {
  cachedZxingPromise = null;
  cachedModuleKey = null;
}

function filterValidDetections(
  rawResults: Array<{
    text: string;
    format: string;
    position?: BarcodePosition;
  }>,
  engine: BarcodeEngineName,
  allowNonBookEan: boolean,
): BarcodeDetection[] {
  const detections: BarcodeDetection[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (const item of rawResults) {
    if (!item.text) {
      continue;
    }
    const normalized = normalizeIsbn(item.text, { allowNonBookEan });
    const payload = toIsbnPayload(item.text, { allowNonBookEan });
    if (!normalized || !payload) {
      continue;
    }
    if (seen.has(normalized.isbn13)) {
      continue;
    }
    seen.add(normalized.isbn13);

    detections.push({
      rawText: item.text,
      format: item.format,
      normalized,
      payload,
      timestamp: now,
      engine,
      position: item.position,
    });
  }

  return detections;
}

async function decodeWithNativeDetector(
  source: ImageBitmapSource,
  formats: SupportedBarcodeFormat[],
  allowNonBookEan: boolean,
): Promise<BarcodeDetection[]> {
  const Ctor = getNativeBarcodeDetectorCtor();
  if (!Ctor) {
    return [];
  }

  const detector = new Ctor({ formats: mapFormatsToNative(formats) });
  const results = await detector.detect(source);
  const mapped = results.map((entry) => {
    const corners = entry.cornerPoints;
    const position: BarcodePosition | undefined =
      corners && corners.length >= 4
        ? {
            topLeft: corners[0],
            topRight: corners[1],
            bottomRight: corners[2],
            bottomLeft: corners[3],
          }
        : undefined;
    return {
      text: entry.rawValue,
      format: mapNativeFormatName(entry.format),
      position,
    };
  });

  return filterValidDetections(mapped, "barcode-detector", allowNonBookEan);
}

/**
 * Decodifica codigos de barras ISBN/EAN a partir de um ImageData.
 * Prioriza zxing-wasm e utiliza BarcodeDetector nativo como fallback offline.
 */
export async function decodeImageDataWithZxing(
  imageData: ImageData,
  options: DecodeBarcodeOptions = {},
): Promise<BarcodeDetection[]> {
  const formats = options.formats ?? DEFAULT_FORMATS;
  const allowNonBookEan = options.allowNonBookEan ?? false;
  const readerOpts: ZxingReaderOptions = {
    formats,
    tryHarder: options.tryHarder ?? true,
    tryRotate: true,
    tryInvert: false,
    tryDownscale: true,
    maxNumberOfSymbols: 4,
  };

  try {
    const zxing = await loadZxingReader(options);
    const raw =
      typeof zxing.readBarcodes === "function"
        ? await zxing.readBarcodes(imageData, readerOpts)
        : zxing.readBarcodesFromImageData
          ? await zxing.readBarcodesFromImageData(imageData, readerOpts)
          : [];

    const validRaw = raw.filter((item) => item.isValid !== false);
    return filterValidDetections(validRaw, "zxing-wasm", allowNonBookEan);
  } catch (err) {
    if (getNativeBarcodeDetectorCtor()) {
      return decodeWithNativeDetector(imageData, formats, allowNonBookEan);
    }
    throw err;
  }
}

/**
 * Decodifica codigos de barras ISBN/EAN a partir de um arquivo/Blob de imagem.
 */
export async function decodeBlobWithZxing(
  blob: Blob,
  options: DecodeBarcodeOptions = {},
): Promise<BarcodeDetection[]> {
  const formats = options.formats ?? DEFAULT_FORMATS;
  const allowNonBookEan = options.allowNonBookEan ?? false;
  const readerOpts: ZxingReaderOptions = {
    formats,
    tryHarder: options.tryHarder ?? true,
    tryRotate: true,
    tryInvert: true,
    tryDownscale: true,
    maxNumberOfSymbols: 4,
  };

  try {
    const zxing = await loadZxingReader(options);
    if (typeof zxing.readBarcodes === "function") {
      const raw = await zxing.readBarcodes(blob, readerOpts);
      const validRaw = raw.filter((item) => item.isValid !== false);
      return filterValidDetections(validRaw, "zxing-wasm", allowNonBookEan);
    }
  } catch (err) {
    if (!getNativeBarcodeDetectorCtor()) {
      // Tenta extrair ImageData abaixo apenas se houver canvas disponivel
      if (typeof createImageBitmap !== "function" && typeof document === "undefined") {
        throw err;
      }
    }
  }

  // Conversao de Blob para ImageData (suporta readBarcodesFromImageData ou BarcodeDetector)
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para decodificar a imagem.");
    }
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return decodeImageDataWithZxing(imageData, options);
  } finally {
    bitmap.close();
  }
}

/**
 * Lista as cameras de video disponiveis no computador.
 */
export async function listVideoInputDevices(): Promise<CameraDeviceInfo[]> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== "function"
  ) {
    return [];
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === "videoinput")
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label.trim() || `Câmera ${index + 1}`,
    }));
}

/**
 * Controlador de leitura de codigo de barras em tempo real pela webcam.
 * Mantem canvas reutilizavel para evitar alocacoes por frame e aplica janela de deduplicacao.
 */
export class WebcamBarcodeScanner {
  private readonly options: WebcamScannerOptions;
  private stream: MediaStream | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private status: ScannerStatus = "idle";
  private activeEngine: BarcodeEngineName | null = null;
  private zxingModule: ZxingReaderModule | null = null;
  private nativeDetector: NativeBarcodeDetector | null = null;
  private isDecoding = false;
  private lastScanAt = 0;
  private lastDetectedIsbn: string | null = null;
  private lastDetectedAt = 0;
  private currentDeviceId: string | undefined;
  private allowNonBookEan: boolean;

  constructor(options: WebcamScannerOptions) {
    this.options = options;
    this.currentDeviceId = options.deviceId;
    this.allowNonBookEan = options.allowNonBookEan ?? false;
  }

  public getStatus(): ScannerStatus {
    return this.status;
  }

  public getActiveEngine(): BarcodeEngineName | null {
    return this.activeEngine;
  }

  public setAllowNonBookEan(allow: boolean): void {
    this.allowNonBookEan = allow;
  }

  private setStatus(next: ScannerStatus): void {
    this.status = next;
    this.options.onStatusChange?.(next, this.activeEngine);
  }

  private async ensureEngine(): Promise<void> {
    if (this.zxingModule || this.nativeDetector) {
      return;
    }

    this.setStatus("loading-engine");
    const formats = this.options.formats ?? DEFAULT_FORMATS;

    try {
      this.zxingModule = await loadZxingReader(this.options);
      this.activeEngine = "zxing-wasm";
      return;
    } catch (zxingErr) {
      const NativeCtor = getNativeBarcodeDetectorCtor();
      if (NativeCtor) {
        this.nativeDetector = new NativeCtor({
          formats: mapFormatsToNative(formats),
        });
        this.activeEngine = "barcode-detector";
        return;
      }
      throw zxingErr instanceof Error
        ? zxingErr
        : new Error("Não foi possível inicializar o motor de leitura de código de barras.");
    }
  }

  public async start(deviceId?: string): Promise<void> {
    if (deviceId !== undefined) {
      this.currentDeviceId = deviceId;
    }

    this.stopStreamOnly();

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      const err = new Error(
        "API de câmera (getUserMedia) indisponível neste ambiente. Use a entrada manual de ISBN.",
      );
      this.setStatus("error");
      this.options.onError?.(err);
      throw err;
    }

    try {
      await this.ensureEngine();
      this.setStatus("requesting-camera");

      const videoConstraints: MediaTrackConstraints = {
        width: { ideal: 1280 },
        height: { ideal: 720 },
      };

      if (this.currentDeviceId) {
        videoConstraints.deviceId = { exact: this.currentDeviceId };
      } else {
        videoConstraints.facingMode = {
          ideal: this.options.facingMode ?? "environment",
        };
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });

      this.stream = stream;
      const video = this.options.videoElement;
      video.srcObject = stream;
      video.setAttribute("playsinline", "true");
      video.muted = true;
      await video.play();

      this.setStatus("scanning");
      this.scheduleNextTick();
    } catch (err) {
      const friendly = buildCameraErrorMessage(err);
      this.stopStreamOnly();
      this.setStatus("error");
      this.options.onError?.(friendly);
      throw friendly;
    }
  }

  public pause(): void {
    if (this.status !== "scanning") {
      return;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.setStatus("paused");
  }

  public resume(): void {
    if (this.status !== "paused" || !this.stream) {
      return;
    }
    this.setStatus("scanning");
    this.scheduleNextTick();
  }

  public async switchDevice(deviceId: string): Promise<void> {
    this.currentDeviceId = deviceId;
    await this.start(deviceId);
  }

  public stop(): void {
    this.stopStreamOnly();
    this.lastDetectedIsbn = null;
    this.lastDetectedAt = 0;
    this.setStatus("idle");
  }

  /**
   * Captura um snapshot JPEG do frame atual da webcam (util para futura analise de capa).
   */
  public async captureSnapshotBlob(quality = 0.88): Promise<Blob | null> {
    const video = this.options.videoElement;
    if (!this.stream || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const canvas = this.ensureCanvas(video.videoWidth, video.videoHeight);
    const ctx = this.ctx;
    if (!ctx) {
      return null;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    return new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
    });
  }

  private stopStreamOnly(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    const video = this.options.videoElement;
    if (video.srcObject) {
      video.srcObject = null;
    }
    this.isDecoding = false;
  }

  private ensureCanvas(width: number, height: number): HTMLCanvasElement {
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
    }
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!this.ctx) {
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    return this.canvas;
  }

  private scheduleNextTick(): void {
    if (this.status !== "scanning") {
      return;
    }
    this.rafId = requestAnimationFrame((now) => {
      void this.tick(now);
    });
  }

  private async tick(now: number): Promise<void> {
    if (this.status !== "scanning") {
      return;
    }

    const intervalMs = this.options.scanIntervalMs ?? 66;
    const video = this.options.videoElement;

    if (
      !this.isDecoding &&
      now - this.lastScanAt >= intervalMs &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      this.lastScanAt = now;
      this.isDecoding = true;
      try {
        await this.scanCurrentFrame(video);
      } catch (err) {
        const error =
          err instanceof Error
            ? err
            : new Error("Erro durante a decodificação do frame de vídeo.");
        this.options.onError?.(error);
      } finally {
        this.isDecoding = false;
      }
    }

    this.scheduleNextTick();
  }

  private async scanCurrentFrame(video: HTMLVideoElement): Promise<void> {
    const canvas = this.ensureCanvas(video.videoWidth, video.videoHeight);
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const formats = this.options.formats ?? DEFAULT_FORMATS;
    let detections: BarcodeDetection[] = [];

    if (this.zxingModule) {
      const readerOpts: ZxingReaderOptions = {
        formats,
        tryHarder: this.options.tryHarder ?? true,
        tryRotate: true,
        tryInvert: false,
        tryDownscale: true,
        maxNumberOfSymbols: 2,
      };
      const raw =
        typeof this.zxingModule.readBarcodes === "function"
          ? await this.zxingModule.readBarcodes(imageData, readerOpts)
          : this.zxingModule.readBarcodesFromImageData
            ? await this.zxingModule.readBarcodesFromImageData(imageData, readerOpts)
            : [];
      detections = filterValidDetections(
        raw.filter((item) => item.isValid !== false),
        "zxing-wasm",
        this.allowNonBookEan,
      );
    } else if (this.nativeDetector) {
      detections = await decodeWithNativeDetector(
        canvas,
        formats,
        this.allowNonBookEan,
      );
    }

    if (detections.length === 0) {
      return;
    }

    const first = detections[0];
    const dedupeWindowMs = this.options.dedupeWindowMs ?? 2500;
    const timestamp = Date.now();

    if (
      this.lastDetectedIsbn === first.normalized.isbn13 &&
      timestamp - this.lastDetectedAt < dedupeWindowMs
    ) {
      return;
    }

    this.lastDetectedIsbn = first.normalized.isbn13;
    this.lastDetectedAt = timestamp;
    this.options.onDetect(first);
  }
}
