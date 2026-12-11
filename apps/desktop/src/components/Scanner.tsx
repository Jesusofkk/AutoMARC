import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Camera,
  CameraOff,
  CheckCircle2,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ScanBarcode,
  Upload,
} from "lucide-react";
import {
  WebcamBarcodeScanner,
  decodeBlobWithZxing,
  listVideoInputDevices,
  type BarcodeDetection,
  type BarcodeEngineName,
  type CameraDeviceInfo,
  type IsbnPayload,
  type ScannerStatus,
} from "@/lib/contracts";

export interface ScannerProps {
  onIsbnDetected: (payload: IsbnPayload, detection: BarcodeDetection) => void;
  isLookingUp?: boolean;
}

const STATUS_LABELS: Record<ScannerStatus, string> = {
  idle: "Câmera desligada",
  "loading-engine": "Carregando zxing-wasm…",
  "requesting-camera": "Solicitando acesso à webcam…",
  scanning: "Lendo código de barras em tempo real",
  paused: "Leitura pausada",
  error: "Erro na câmera",
};

export function Scanner({ onIsbnDetected, isLookingUp = false }: ScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerRef = useRef<WebcamBarcodeScanner | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onIsbnDetectedRef = useRef(onIsbnDetected);
  onIsbnDetectedRef.current = onIsbnDetected;

  const [status, setStatus] = useState<ScannerStatus>("idle");
  const [engine, setEngine] = useState<BarcodeEngineName | null>(null);
  const [devices, setDevices] = useState<CameraDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [allowNonBookEan, setAllowNonBookEan] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastDetection, setLastDetection] = useState<BarcodeDetection | null>(null);
  const [isDecodingImage, setIsDecodingImage] = useState<boolean>(false);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await listVideoInputDevices();
      setDevices(list);
      setSelectedDeviceId((prev) => {
        if (prev && list.some((d) => d.deviceId === prev)) {
          return prev;
        }
        return list[0]?.deviceId ?? "";
      });
    } catch {
      // Navegador pode restringir enumeracao antes da permissao de camera
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    return () => {
      scannerRef.current?.stop();
      scannerRef.current = null;
    };
  }, [refreshDevices]);

  useEffect(() => {
    scannerRef.current?.setAllowNonBookEan(allowNonBookEan);
  }, [allowNonBookEan]);

  const handleStart = useCallback(
    async (explicitDeviceId?: string) => {
      const videoEl = videoRef.current;
      if (!videoEl) {
        return;
      }

      setErrorMessage(null);

      if (!scannerRef.current) {
        scannerRef.current = new WebcamBarcodeScanner({
          videoElement: videoEl,
          scanIntervalMs: 66,
          dedupeWindowMs: 2500,
          allowNonBookEan,
          deviceId: explicitDeviceId ?? (selectedDeviceId || undefined),
          onStatusChange: (nextStatus, activeEngine) => {
            setStatus(nextStatus);
            setEngine(activeEngine);
          },
          onError: (err) => {
            setErrorMessage(err.message);
          },
          onDetect: (detection) => {
            setLastDetection(detection);
            setErrorMessage(null);
            onIsbnDetectedRef.current(detection.payload, detection);
          },
        });
      }

      try {
        await scannerRef.current.start(
          explicitDeviceId ?? (selectedDeviceId || undefined),
        );
        await refreshDevices();
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Não foi possível ativar a webcam local.",
        );
      }
    },
    [allowNonBookEan, refreshDevices, selectedDeviceId],
  );

  const handleStop = useCallback(() => {
    scannerRef.current?.stop();
    setErrorMessage(null);
  }, []);

  const handleTogglePause = useCallback(() => {
    const instance = scannerRef.current;
    if (!instance) {
      return;
    }
    if (status === "scanning") {
      instance.pause();
    } else if (status === "paused") {
      instance.resume();
    }
  }, [status]);

  const handleDeviceChange = useCallback(
    async (nextDeviceId: string) => {
      setSelectedDeviceId(nextDeviceId);
      if (status === "scanning" || status === "paused") {
        setErrorMessage(null);
        try {
          await scannerRef.current?.switchDevice(nextDeviceId);
        } catch (err) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : "Falha ao alternar a câmera selecionada.",
          );
        }
      }
    },
    [status],
  );

  const handleImageFile = useCallback(
    async (file: File | null) => {
      if (!file) {
        return;
      }
      setErrorMessage(null);
      setIsDecodingImage(true);
      try {
        const detections = await decodeBlobWithZxing(file, {
          allowNonBookEan,
          tryHarder: true,
        });
        if (detections.length === 0) {
          setErrorMessage(
            "Nenhum código de barras ISBN (978/979) legível foi encontrado na imagem selecionada.",
          );
          return;
        }
        const first = detections[0];
        setLastDetection(first);
        setEngine(first.engine);
        onIsbnDetectedRef.current(first.payload, first);
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Não foi possível ler o código de barras a partir da imagem.",
        );
      } finally {
        setIsDecodingImage(false);
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      }
    },
    [allowNonBookEan],
  );

  const isActive = status === "scanning" || status === "paused";
  const isBusy =
    status === "loading-engine" || status === "requesting-camera";

  return (
    <div className="space-y-3">
      {/* Visor da webcam */}
      <div className="relative aspect-[16/10] w-full overflow-hidden rounded-lg border border-slate-800/80 bg-slate-950">
        <video
          ref={videoRef}
          className={`h-full w-full object-cover transition-opacity duration-200 ${
            isActive ? "opacity-100" : "opacity-0"
          }`}
          playsInline
          muted
        />

        {/* Overlay de estado ocioso */}
        {!isActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-5 text-center text-slate-300">
            <div className="flex h-12 w-12 items-center justify-center rounded-full border border-slate-700 bg-slate-900 text-emerald-400">
              {isBusy ? (
                <Loader2 className="h-6 w-6 animate-spin" />
              ) : (
                <ScanBarcode className="h-6 w-6" />
              )}
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-white">
                {STATUS_LABELS[status]}
              </p>
              <p className="max-w-xs text-xs text-slate-400">
                Aponte o código de barras EAN-13/ISBN da contracapa para a webcam
                local ou carregue uma imagem.
              </p>
            </div>
            {!isBusy && (
              <button
                type="button"
                onClick={() => void handleStart()}
                className="btn-primary mt-1"
              >
                <Camera className="h-4 w-4" />
                Ativar webcam
              </button>
            )}
          </div>
        )}

        {/* Mira de leitura ativa */}
        {isActive && (
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-950/75 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-sm">
                <span
                  className={`h-2 w-2 rounded-full ${
                    status === "scanning"
                      ? "animate-pulse bg-emerald-400"
                      : "bg-amber-400"
                  }`}
                />
                {STATUS_LABELS[status]}
              </span>
              {engine && (
                <span className="rounded-full bg-slate-950/75 px-2.5 py-1 text-[11px] font-mono text-emerald-300 backdrop-blur-sm">
                  {engine}
                </span>
              )}
            </div>

            <div className="relative mx-auto h-28 w-4/5 max-w-xs rounded-lg border-2 border-emerald-400/80 shadow-[0_0_0_9999px_rgba(2,6,23,0.38)]">
              <span className="absolute -left-0.5 -top-0.5 h-4 w-4 rounded-tl border-l-4 border-t-4 border-emerald-300" />
              <span className="absolute -right-0.5 -top-0.5 h-4 w-4 rounded-tr border-r-4 border-t-4 border-emerald-300" />
              <span className="absolute -bottom-0.5 -left-0.5 h-4 w-4 rounded-bl border-b-4 border-l-4 border-emerald-300" />
              <span className="absolute -bottom-0.5 -right-0.5 h-4 w-4 rounded-br border-b-4 border-r-4 border-emerald-300" />
              {status === "scanning" && (
                <div className="absolute inset-x-2 top-2 bottom-2 overflow-hidden">
                  <div className="h-0.5 w-full animate-scan-sweep bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.9)]" />
                </div>
              )}
            </div>

            <div className="flex justify-center">
              <span className="rounded bg-slate-950/75 px-2 py-0.5 text-[11px] text-slate-200 backdrop-blur-sm">
                Centralize o código EAN-13 (978 / 979) dentro da moldura
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Controles da camera e upload de imagem */}
      <div className="flex flex-wrap items-center gap-2">
        {!isActive ? (
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={isBusy}
            className="btn-primary flex-1"
          >
            {isBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Camera className="h-4 w-4" />
            )}
            Iniciar leitor
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={handleTogglePause}
              className="btn-secondary flex-1"
            >
              {status === "scanning" ? (
                <>
                  <Pause className="h-4 w-4" />
                  Pausar
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  Retomar
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleStop}
              className="btn-danger"
              title="Desligar câmera"
            >
              <CameraOff className="h-4 w-4" />
              Parar
            </button>
          </>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleImageFile(e.target.files?.[0] ?? null)}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isDecodingImage}
          className="btn-secondary"
          title="Ler código de barras de uma foto estática"
        >
          {isDecodingImage ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Upload className="h-4 w-4" />
          )}
          Foto
        </button>
      </div>

      {/* Seletor de dispositivo e opcao de EAN nao-livro */}
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-2.5">
        <div className="flex items-center gap-2">
          <select
            aria-label="Selecionar webcam"
            value={selectedDeviceId}
            onChange={(e) => void handleDeviceChange(e.target.value)}
            className="input-field py-1.5 text-xs"
            disabled={devices.length === 0}
          >
            {devices.length === 0 ? (
              <option value="">Câmera padrão do sistema</option>
            ) : (
              devices.map((device) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.label}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={() => void refreshDevices()}
            className="btn-ghost px-2 py-1.5"
            title="Atualizar lista de câmeras"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={allowNonBookEan}
            onChange={(e) => setAllowNonBookEan(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-input text-primary focus:ring-ring"
          />
          Aceitar EAN-13 sem prefixo de livro (fora de 978/979)
        </label>
      </div>

      {/* Ultimo ISBN detectado */}
      {lastDetection && (
        <div className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50/80 p-2.5 text-xs text-emerald-950">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">
                {isLookingUp ? "ISBN lido — consultando catálogos…" : "Último ISBN lido"}
              </span>
              <span className="rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[10px] text-emerald-800">
                {lastDetection.format}
              </span>
            </div>
            <p className="marc-mono text-sm font-semibold text-emerald-900">
              {lastDetection.normalized.formatted13}
            </p>
            {lastDetection.normalized.formatted10 && (
              <p className="marc-mono text-[11px] text-emerald-800/90">
                Equivalente ISBN-10: {lastDetection.normalized.formatted10}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Erro de camera ou leitura */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-800"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
          <span>{errorMessage}</span>
        </div>
      )}
    </div>
  );
}
