// Leitor de QR Code em tempo real para pareamento quando o usuario abre o app
// diretamente pelo navegador sem o parametro ?session_id na URL.
// Reutiliza loadZxingReader de packages/rtc-barcode/src/barcode e parsePairingInput de rtc.

import {
  loadZxingReader,
  parsePairingInput,
  type ParsedPairingInfo,
  type SupportedBarcodeFormat,
  type ZxingReaderModule,
} from "@/lib/contracts";

interface NativeQrDetector {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue: string }>>;
}

interface NativeQrDetectorCtor {
  new (options?: { formats?: string[] }): NativeQrDetector;
}

export interface QrPairingScannerOptions {
  videoElement: HTMLVideoElement;
  onPairingDetected: (info: ParsedPairingInfo, rawText: string) => void;
  onError?: (error: Error) => void;
  scanIntervalMs?: number;
}

function getNativeQrDetectorCtor(): NativeQrDetectorCtor | null {
  const candidate = (
    globalThis as unknown as { BarcodeDetector?: NativeQrDetectorCtor }
  ).BarcodeDetector;
  return typeof candidate === "function" ? candidate : null;
}

/**
 * Controlador leve de leitura de QR Code de pareamento usando a camera traseira.
 */
export class QrPairingScanner {
  private readonly options: QrPairingScannerOptions;
  private stream: MediaStream | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private zxing: ZxingReaderModule | null = null;
  private nativeDetector: NativeQrDetector | null = null;
  private active = false;
  private decoding = false;
  private lastTickAt = 0;

  constructor(options: QrPairingScannerOptions) {
    this.options = options;
  }

  public async start(): Promise<void> {
    this.stop();

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new Error(
        "Câmera indisponível neste navegador. Digite ou cole o código de sessão manualmente.",
      );
    }

    try {
      this.zxing = await loadZxingReader();
    } catch {
      const NativeCtor = getNativeQrDetectorCtor();
      if (!NativeCtor) {
        throw new Error(
          "Motor de leitura de QR Code indisponível offline. Digite o código de sessão manualmente.",
        );
      }
      this.nativeDetector = new NativeCtor({ formats: ["qr_code"] });
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });

    this.stream = stream;
    const video = this.options.videoElement;
    video.srcObject = stream;
    video.setAttribute("playsinline", "true");
    video.muted = true;
    await video.play();

    this.active = true;
    this.scheduleNextTick();
  }

  public stop(): void {
    this.active = false;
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
    if (this.options.videoElement.srcObject) {
      this.options.videoElement.srcObject = null;
    }
    this.decoding = false;
  }

  private scheduleNextTick(): void {
    if (!this.active) {
      return;
    }
    this.rafId = requestAnimationFrame((now) => {
      void this.tick(now);
    });
  }

  private async tick(now: number): Promise<void> {
    if (!this.active) {
      return;
    }

    const intervalMs = this.options.scanIntervalMs ?? 120;
    const video = this.options.videoElement;

    if (
      !this.decoding &&
      now - this.lastTickAt >= intervalMs &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      this.lastTickAt = now;
      this.decoding = true;
      try {
        await this.decodeFrame(video);
      } catch (err) {
        const error =
          err instanceof Error
            ? err
            : new Error("Falha ao decodificar QR Code de pareamento.");
        this.options.onError?.(error);
      } finally {
        this.decoding = false;
      }
    }

    this.scheduleNextTick();
  }

  private async decodeFrame(video: HTMLVideoElement): Promise<void> {
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
    }
    if (
      this.canvas.width !== video.videoWidth ||
      this.canvas.height !== video.videoHeight
    ) {
      this.canvas.width = video.videoWidth;
      this.canvas.height = video.videoHeight;
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }

    ctx.drawImage(video, 0, 0, this.canvas.width, this.canvas.height);
    const texts: string[] = [];

    if (this.zxing) {
      const imageData = ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
      const qrFormats = ["QRCode"] as unknown as SupportedBarcodeFormat[];
      const opts = {
        formats: qrFormats,
        tryHarder: true,
        tryRotate: true,
        maxNumberOfSymbols: 2,
      };
      const results =
        typeof this.zxing.readBarcodes === "function"
          ? await this.zxing.readBarcodes(imageData, opts)
          : this.zxing.readBarcodesFromImageData
            ? await this.zxing.readBarcodesFromImageData(imageData, opts)
            : [];
      for (const item of results) {
        if (item.isValid !== false && item.text) {
          texts.push(item.text);
        }
      }
    } else if (this.nativeDetector) {
      const results = await this.nativeDetector.detect(this.canvas);
      for (const item of results) {
        if (item.rawValue) {
          texts.push(item.rawValue);
        }
      }
    }

    for (const rawText of texts) {
      const parsed = parsePairingInput(rawText);
      if (parsed) {
        this.stop();
        this.options.onPairingDetected(parsed, rawText);
        return;
      }
    }
  }
}
