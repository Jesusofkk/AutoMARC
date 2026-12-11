import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  Camera,
  CameraOff,
  CheckCircle2,
  Flashlight,
  FlashlightOff,
  ImagePlus,
  Keyboard,
  Loader2,
  LogOut,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  ScanBarcode,
  Send,
  SwitchCamera,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  DEFAULT_ICE_TIMEOUT_MS,
  MarcRtcPeer,
  WebcamBarcodeScanner,
  compressBlobToPhotoPayload,
  compressVideoFrameToPhotoPayload,
  decodeBlobWithZxing,
  listVideoInputDevices,
  toIsbnPayload,
  validateIsbnInput,
  type BarcodeDetection,
  type BarcodeEngineName,
  type CameraDeviceInfo,
  type IceFallbackSnapshot,
  type IsbnPayload,
  type PhotoPayload,
  type ScannerStatus,
  type SignalingConnectionState,
  type TransportMode,
} from "@/lib/contracts";

export interface ScannerSessionViewProps {
  sessionId: string;
  signalingUrl: string;
  onDisconnectSession: () => void;
}

interface SentHistoryItem {
  id: string;
  kind: "isbn" | "photo";
  label: string;
  sublabel?: string;
  deliveredVia: "p2p" | "ws-relay";
  timestamp: number;
  isbnPayload?: IsbnPayload;
  photoPayload?: PhotoPayload;
}

const SCANNER_STATUS_LABELS: Record<ScannerStatus, string> = {
  idle: "Câmera desligada",
  "loading-engine": "Carregando zxing-wasm…",
  "requesting-camera": "Solicitando câmera traseira…",
  scanning: "Lendo ISBN em tempo real",
  paused: "Leitura pausada",
  error: "Erro na câmera",
};

const SIGNALING_LABELS: Record<SignalingConnectionState, string> = {
  idle: "Iniciando…",
  connecting: "Conectando à sala…",
  connected: "Sala conectada",
  reconnecting: "Reconectando…",
  closed: "Desconectado",
  error: "Erro de sinalização",
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatKb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function ScannerSessionView({
  sessionId,
  signalingUrl,
  onDisconnectSession,
}: ScannerSessionViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerRef = useRef<WebcamBarcodeScanner | null>(null);
  const peerRef = useRef<MarcRtcPeer | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [scannerStatus, setScannerStatus] = useState<ScannerStatus>("idle");
  const [barcodeEngine, setBarcodeEngine] = useState<BarcodeEngineName | null>(
    null,
  );
  const [devices, setDevices] = useState<CameraDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [allowNonBookEan, setAllowNonBookEan] = useState(false);

  const [signalingState, setSignalingState] =
    useState<SignalingConnectionState>("connecting");
  const [signalingDetail, setSignalingDetail] = useState<string | null>(null);
  const [transport, setTransport] = useState<IceFallbackSnapshot>({
    mode: "connecting",
    reason: null,
    message: "Conectando ao computador…",
    iceState: "new",
    dataChannelState: "none",
    elapsedMs: 0,
  });

  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [isCapturingCover, setIsCapturingCover] = useState(false);
  const [isProcessingFile, setIsProcessingFile] = useState(false);
  const [showManualIsbn, setShowManualIsbn] = useState(false);
  const [manualIsbnText, setManualIsbnText] = useState("");
  const [manualIsbnError, setManualIsbnError] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    title: string;
    detail: string;
    via: "p2p" | "ws-relay";
  } | null>(null);
  const [lastCoverPreview, setLastCoverPreview] = useState<{
    url: string;
    dimensions: string;
    sizeKb: string;
  } | null>(null);
  const [history, setHistory] = useState<SentHistoryItem[]>([]);

  const vibrate = useCallback((pattern: number | number[]) => {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(pattern);
    }
  }, []);

  const showTransientFeedback = useCallback(
    (title: string, detail: string, via: "p2p" | "ws-relay") => {
      setFeedbackBanner({ title, detail, via });
    },
    [],
  );

  useEffect(() => {
    if (!feedbackBanner) {
      return;
    }
    const timer = setTimeout(() => setFeedbackBanner(null), 4000);
    return () => clearTimeout(timer);
  }, [feedbackBanner]);

  const appendHistory = useCallback((item: SentHistoryItem) => {
    setHistory((prev) => [item, ...prev].slice(0, 25));
  }, []);

  const transmitIsbn = useCallback(
    (payload: IsbnPayload, label: string, sublabel?: string) => {
      const peer = peerRef.current;
      if (!peer) {
        setErrorMessage("Sessão WebRTC não inicializada.");
        return;
      }

      try {
        const receipt = peer.sendIsbn(payload);
        setErrorMessage(null);
        vibrate(60);
        showTransientFeedback(
          `ISBN enviado: ${label}`,
          receipt.deliveredVia === "p2p"
            ? "Entregue via WebRTC P2P"
            : "Entregue via relay WebSocket",
          receipt.deliveredVia,
        );
        appendHistory({
          id: `isbn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: "isbn",
          label,
          sublabel,
          deliveredVia: receipt.deliveredVia,
          timestamp: receipt.timestamp,
          isbnPayload: payload,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Falha ao transmitir o ISBN.",
        );
      }
    },
    [appendHistory, showTransientFeedback, vibrate],
  );

  const transmitPhoto = useCallback(
    (payload: PhotoPayload, estimatedBytes: number) => {
      const peer = peerRef.current;
      if (!peer) {
        setErrorMessage("Sessão WebRTC não inicializada.");
        return;
      }

      try {
        const receipt = peer.sendPhoto(payload);
        const sizeLabel = formatKb(estimatedBytes);
        const dimensions = `${payload.width}×${payload.height}`;

        setErrorMessage(null);
        setLastCoverPreview({
          url: payload.image_url,
          dimensions,
          sizeKb: sizeLabel,
        });
        vibrate([40, 35, 40]);
        showTransientFeedback(
          "Capa enviada para análise",
          `${dimensions} (${sizeLabel}) via ${
            receipt.deliveredVia === "p2p" ? "WebRTC P2P" : "relay WebSocket"
          }`,
          receipt.deliveredVia,
        );
        appendHistory({
          id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: "photo",
          label: `Capa capturada (${dimensions})`,
          sublabel: sizeLabel,
          deliveredVia: receipt.deliveredVia,
          timestamp: receipt.timestamp,
          photoPayload: payload,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Falha ao enviar a foto da capa.",
        );
      }
    },
    [appendHistory, showTransientFeedback, vibrate],
  );

  const inspectTorchCapability = useCallback(() => {
    const stream = videoRef.current?.srcObject as MediaStream | null;
    const videoTrack = stream?.getVideoTracks()[0];
    if (!videoTrack || typeof videoTrack.getCapabilities !== "function") {
      setTorchSupported(false);
      setTorchEnabled(false);
      return;
    }

    try {
      const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
        torch?: boolean;
      };
      setTorchSupported(Boolean(caps.torch));
      if (!caps.torch) {
        setTorchEnabled(false);
      }
    } catch {
      setTorchSupported(false);
      setTorchEnabled(false);
    }
  }, []);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await listVideoInputDevices();
      setDevices(list);
      setSelectedDeviceId((prev) => {
        if (prev && list.some((d) => d.deviceId === prev)) {
          return prev;
        }
        // Prefere camera traseira se identificada pelo rotulo do navegador
        const rear = list.find((d) =>
          /(back|rear|environment|traseira)/i.test(d.label),
        );
        return rear?.deviceId ?? list[0]?.deviceId ?? "";
      });
    } catch {
      // Enumeracao pode depender da permissao de camera
    }
  }, []);

  // Inicializa o cliente WebRTC P2P + fallback WS para a sessao pareada
  useEffect(() => {
    const peer = new MarcRtcPeer({
      sessionId,
      role: "mobile",
      signalingUrl,
      initiatorRole: "mobile",
      iceTimeoutMs: DEFAULT_ICE_TIMEOUT_MS,
      onSignalingStateChange: (nextState, detail) => {
        setSignalingState(nextState);
        setSignalingDetail(detail ?? null);
      },
      onTransportChange: (snapshot) => {
        setTransport(snapshot);
      },
      onError: (err) => {
        setErrorMessage(err.message);
      },
    });

    peerRef.current = peer;
    peer.connect();

    const activeStream = videoRef.current?.srcObject as MediaStream | null;
    if (activeStream) {
      peer.attachLocalStream(activeStream);
    }

    return () => {
      peer.close();
      peerRef.current = null;
    };
  }, [sessionId, signalingUrl]);

  const handleBarcodeDetect = useCallback(
    (detection: BarcodeDetection) => {
      transmitIsbn(
        detection.payload,
        detection.normalized.formatted13,
        detection.normalized.formatted10
          ? `ISBN-10: ${detection.normalized.formatted10} • ${detection.format}`
          : detection.format,
      );
    },
    [transmitIsbn],
  );

  const handleBarcodeDetectRef = useRef(handleBarcodeDetect);
  handleBarcodeDetectRef.current = handleBarcodeDetect;

  const startCamera = useCallback(
    async (explicitDeviceId?: string) => {
      const videoEl = videoRef.current;
      if (!videoEl) {
        return;
      }

      setErrorMessage(null);
      setTorchEnabled(false);

      if (!scannerRef.current) {
        scannerRef.current = new WebcamBarcodeScanner({
          videoElement: videoEl,
          facingMode: "environment",
          scanIntervalMs: 66,
          dedupeWindowMs: 2600,
          allowNonBookEan,
          deviceId: explicitDeviceId || undefined,
          onStatusChange: (status, engine) => {
            setScannerStatus(status);
            setBarcodeEngine(engine);
          },
          onError: (err) => {
            setErrorMessage(err.message);
          },
          onDetect: (detection) => {
            handleBarcodeDetectRef.current(detection);
          },
        });
      }

      try {
        await scannerRef.current.start(explicitDeviceId || undefined);
        const activeStream = videoEl.srcObject as MediaStream | null;
        if (activeStream) {
          peerRef.current?.attachLocalStream(activeStream);
        }
        inspectTorchCapability();
        await refreshDevices();
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Não foi possível ativar a câmera traseira.",
        );
      }
    },
    [allowNonBookEan, inspectTorchCapability, refreshDevices],
  );

  // Inicia automaticamente a camera traseira ao entrar na sessao
  useEffect(() => {
    void startCamera();
    return () => {
      scannerRef.current?.stop();
      scannerRef.current = null;
    };
    // Inicia apenas na montagem da sessao
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scannerRef.current?.setAllowNonBookEan(allowNonBookEan);
  }, [allowNonBookEan]);

  const handleStopCamera = useCallback(() => {
    peerRef.current?.detachLocalStream();
    scannerRef.current?.stop();
    setTorchEnabled(false);
    setTorchSupported(false);
  }, []);

  const handleTogglePause = useCallback(() => {
    const scanner = scannerRef.current;
    if (!scanner) {
      return;
    }
    if (scannerStatus === "scanning") {
      scanner.pause();
    } else if (scannerStatus === "paused") {
      scanner.resume();
    }
  }, [scannerStatus]);

  const handleCycleCamera = useCallback(async () => {
    if (devices.length < 2) {
      await refreshDevices();
      return;
    }
    const currentIndex = devices.findIndex(
      (d) => d.deviceId === selectedDeviceId,
    );
    const nextDevice = devices[(currentIndex + 1) % devices.length];
    if (!nextDevice) {
      return;
    }
    setSelectedDeviceId(nextDevice.deviceId);
    await startCamera(nextDevice.deviceId);
  }, [devices, refreshDevices, selectedDeviceId, startCamera]);

  const handleToggleTorch = useCallback(async () => {
    const stream = videoRef.current?.srcObject as MediaStream | null;
    const videoTrack = stream?.getVideoTracks()[0];
    if (!videoTrack) {
      return;
    }

    const next = !torchEnabled;
    try {
      await videoTrack.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchEnabled(next);
    } catch {
      setErrorMessage("A lanterna não é suportada por esta lente da câmera.");
      setTorchSupported(false);
    }
  }, [torchEnabled]);

  const handleCaptureCover = useCallback(async () => {
    const videoEl = videoRef.current;
    if (!videoEl || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) {
      setErrorMessage(
        "A câmera ainda não está pronta. Aguarde o preview ou envie uma foto da galeria.",
      );
      return;
    }

    setIsCapturingCover(true);
    setErrorMessage(null);
    try {
      const compressed = compressVideoFrameToPhotoPayload(videoEl, {
        maxDimension: 1280,
        quality: 0.78,
        maxBytes: 280_000,
      });
      transmitPhoto(compressed.payload, compressed.estimatedBytes);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Falha ao capturar e comprimir a foto da capa.",
      );
    } finally {
      setIsCapturingCover(false);
    }
  }, [transmitPhoto]);

  const handleImageUpload = useCallback(
    async (file: File | null) => {
      if (!file) {
        return;
      }
      setIsProcessingFile(true);
      setErrorMessage(null);
      try {
        // Primeiro tenta extrair codigo de barras ISBN localmente (Camada 1)
        const detections = await decodeBlobWithZxing(file, {
          allowNonBookEan,
          tryHarder: true,
        });
        if (detections.length > 0) {
          const first = detections[0];
          transmitIsbn(
            first.payload,
            first.normalized.formatted13,
            `Extraído da foto • ${first.format}`,
          );
          return;
        }

        // Sem codigo de barras: comprime e envia a foto como capa para OCR/VLM no desktop
        const compressed = await compressBlobToPhotoPayload(file, {
          maxDimension: 1280,
          quality: 0.78,
          maxBytes: 280_000,
        });
        transmitPhoto(compressed.payload, compressed.estimatedBytes);
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Não foi possível processar a imagem selecionada.",
        );
      } finally {
        setIsProcessingFile(false);
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      }
    },
    [allowNonBookEan, transmitIsbn, transmitPhoto],
  );

  const handleManualIsbnSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const validation = validateIsbnInput(manualIsbnText, { allowNonBookEan });
      if (!validation.valid || !validation.normalized) {
        setManualIsbnError(validation.error ?? "ISBN inválido.");
        return;
      }
      const payload = toIsbnPayload(manualIsbnText, { allowNonBookEan });
      if (!payload) {
        setManualIsbnError("Não foi possível converter o ISBN informado.");
        return;
      }
      setManualIsbnError(null);
      transmitIsbn(
        payload,
        validation.normalized.formatted13,
        validation.normalized.formatted10
          ? `Manual • ISBN-10: ${validation.normalized.formatted10}`
          : "Entrada manual",
      );
      setManualIsbnText("");
    },
    [allowNonBookEan, manualIsbnText, transmitIsbn],
  );

  const handleReconnect = useCallback(() => {
    setErrorMessage(null);
    peerRef.current?.connect();
    void peerRef.current?.startOffer();
  }, []);

  const transportBadge = useMemo(() => {
    const mode: TransportMode = transport.mode;
    switch (mode) {
      case "p2p":
        return {
          label: "P2P Direto",
          classes:
            "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
          icon: Wifi,
        };
      case "ws-relay":
        return {
          label: "Relay WebSocket",
          classes: "border-amber-500/40 bg-amber-500/15 text-amber-200",
          icon: Radio,
        };
      case "connecting":
        return {
          label: "Negociando P2P…",
          classes: "border-sky-500/40 bg-sky-500/15 text-sky-200",
          icon: Loader2,
        };
      case "disconnected":
        return {
          label: "Desconectado",
          classes: "border-slate-700 bg-slate-800 text-slate-300",
          icon: WifiOff,
        };
    }
  }, [transport.mode]);

  const TransportIcon = transportBadge.icon;
  const isCameraActive =
    scannerStatus === "scanning" || scannerStatus === "paused";
  const isCameraBusy =
    scannerStatus === "loading-engine" ||
    scannerStatus === "requesting-camera";

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Cabecalho compacto com estado da sessao e transporte */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-slate-950/92 backdrop-blur-md">
        <div className="mx-auto flex max-w-md items-center justify-between gap-2 px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold text-white">
                MARC Scanner
              </span>
              <span className="marc-mono rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[11px] text-slate-300">
                {sessionId}
              </span>
            </div>
            <p className="truncate text-[11px] text-slate-400">
              {SIGNALING_LABELS[signalingState]}
              {signalingDetail ? ` • ${signalingDetail}` : ""}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${transportBadge.classes}`}
            >
              <TransportIcon
                className={`h-3.5 w-3.5 ${
                  transport.mode === "connecting" ? "animate-spin" : ""
                }`}
              />
              {transportBadge.label}
            </span>

            <button
              type="button"
              onClick={onDisconnectSession}
              aria-label="Sair da sessão"
              title="Trocar sessão"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800 hover:text-white"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-md flex-col gap-3.5 px-3.5 py-3.5">
        {/* Aviso informativo quando o fallback automatico AP Isolation / Relay WS entra em acao */}
        {transport.mode === "ws-relay" && (
          <div className="flex items-start justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-950/35 px-3 py-2.5 text-xs text-amber-100">
            <div className="space-y-0.5">
              <p className="font-semibold text-amber-200">
                Modo Relay WebSocket ativo (sem vídeo P2P)
              </p>
              <p className="text-[11px] leading-relaxed text-amber-100/85">
                {transport.message} O envio de ISBNs e fotos da capa continua
                funcionando normalmente.
              </p>
            </div>
            <button
              type="button"
              onClick={handleReconnect}
              title="Tentar reconexão P2P"
              className="shrink-0 rounded-lg border border-amber-400/30 bg-amber-900/40 px-2.5 py-1.5 text-[11px] font-medium text-amber-100 hover:bg-amber-800/50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Visor principal da camera traseira */}
        <section className="relative overflow-hidden rounded-2xl border border-slate-800 bg-black shadow-2xl">
          <div className="relative aspect-[3/4] w-full max-h-[58vh] bg-slate-950">
            <video
              ref={videoRef}
              className={`h-full w-full object-cover transition-opacity duration-200 ${
                isCameraActive ? "opacity-100" : "opacity-0"
              }`}
              playsInline
              muted
            />

            {/* Estado ocioso / carregando */}
            {!isCameraActive && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-slate-800 bg-slate-900 text-emerald-400">
                  {isCameraBusy ? (
                    <Loader2 className="h-7 w-7 animate-spin" />
                  ) : (
                    <ScanBarcode className="h-7 w-7" />
                  )}
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-white">
                    {SCANNER_STATUS_LABELS[scannerStatus]}
                  </p>
                  <p className="max-w-xs text-xs text-slate-400">
                    Autorize a câmera traseira para ler o código de barras EAN-13
                    automaticamente ou fotografar a capa do livro.
                  </p>
                </div>
                {!isCameraBusy && (
                  <button
                    type="button"
                    onClick={() => void startCamera(selectedDeviceId)}
                    className="mobile-btn-primary mt-1"
                  >
                    <Camera className="h-4 w-4" />
                    Ativar câmera traseira
                  </button>
                )}
              </div>
            )}

            {/* Overlay de leitura ativa + controles rapidos no visor */}
            {isCameraActive && (
              <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-950/75 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-sm">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        scannerStatus === "scanning"
                          ? "animate-pulse bg-emerald-400"
                          : "bg-amber-400"
                      }`}
                    />
                    {SCANNER_STATUS_LABELS[scannerStatus]}
                  </span>

                  <div className="pointer-events-auto flex items-center gap-1.5">
                    {barcodeEngine && (
                      <span className="marc-mono rounded-full bg-slate-950/75 px-2 py-1 text-[10px] text-emerald-300 backdrop-blur-sm">
                        {barcodeEngine}
                      </span>
                    )}
                    {torchSupported && (
                      <button
                        type="button"
                        onClick={() => void handleToggleTorch()}
                        aria-label={
                          torchEnabled
                            ? "Desligar lanterna"
                            : "Ligar lanterna"
                        }
                        className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-950/75 text-white backdrop-blur-sm hover:bg-slate-900"
                      >
                        {torchEnabled ? (
                          <FlashlightOff className="h-4 w-4 text-amber-300" />
                        ) : (
                          <Flashlight className="h-4 w-4" />
                        )}
                      </button>
                    )}
                    {devices.length > 1 && (
                      <button
                        type="button"
                        onClick={() => void handleCycleCamera()}
                        aria-label="Alternar câmera"
                        title="Alternar lente/câmera"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-950/75 text-white backdrop-blur-sm hover:bg-slate-900"
                      >
                        <SwitchCamera className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Mira central de barcode */}
                <div className="relative mx-auto h-32 w-[84%] max-w-xs rounded-xl border-2 border-emerald-400/80 shadow-[0_0_0_9999px_rgba(2,6,23,0.36)]">
                  <span className="absolute -left-0.5 -top-0.5 h-5 w-5 rounded-tl-lg border-l-4 border-t-4 border-emerald-300" />
                  <span className="absolute -right-0.5 -top-0.5 h-5 w-5 rounded-tr-lg border-r-4 border-t-4 border-emerald-300" />
                  <span className="absolute -bottom-0.5 -left-0.5 h-5 w-5 rounded-bl-lg border-b-4 border-l-4 border-emerald-300" />
                  <span className="absolute -bottom-0.5 -right-0.5 h-5 w-5 rounded-br-lg border-b-4 border-r-4 border-emerald-300" />
                  {scannerStatus === "scanning" && (
                    <div className="absolute inset-x-2 top-2 bottom-2 overflow-hidden">
                      <div className="h-0.5 w-full animate-scan-sweep bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.95)]" />
                    </div>
                  )}
                </div>

                <div className="flex justify-center">
                  <span className="rounded-lg bg-slate-950/75 px-2.5 py-1 text-[11px] text-slate-200 backdrop-blur-sm">
                    Aponte o código ISBN ou toque em{" "}
                    <strong className="text-white">Capturar capa</strong>
                  </span>
                </div>
              </div>
            )}

            {/* Toast flutuante de confirmacao imediata */}
            {feedbackBanner && (
              <div className="absolute inset-x-3 bottom-3 z-20 flex items-center gap-2.5 rounded-xl border border-emerald-400/40 bg-emerald-950/92 px-3 py-2.5 text-xs text-emerald-50 shadow-lg backdrop-blur-md">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">
                    {feedbackBanner.title}
                  </p>
                  <p className="truncate text-[11px] text-emerald-200/85">
                    {feedbackBanner.detail}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Barra de acoes principais na zona do polegar */}
          <div className="space-y-2.5 border-t border-slate-800 bg-slate-900/90 p-3">
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <button
                type="button"
                onClick={() => void handleCaptureCover()}
                disabled={!isCameraActive || isCapturingCover}
                className="mobile-btn-primary w-full text-sm"
              >
                {isCapturingCover ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <Camera className="h-5 w-5" />
                )}
                {isCapturingCover ? "Comprimindo capa…" : "Capturar capa"}
              </button>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) =>
                  void handleImageUpload(e.target.files?.[0] ?? null)
                }
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isProcessingFile}
                title="Enviar foto da câmera ou galeria"
                className="mobile-btn-secondary px-3.5"
              >
                {isProcessingFile ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ImagePlus className="h-4 w-4" />
                )}
                Foto
              </button>
            </div>

            {/* Controles secundarios da camera */}
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={handleTogglePause}
                disabled={!isCameraActive}
                className="mobile-btn-secondary text-xs"
              >
                {scannerStatus === "scanning" ? (
                  <>
                    <Pause className="h-3.5 w-3.5" />
                    Pausar
                  </>
                ) : (
                  <>
                    <Play className="h-3.5 w-3.5" />
                    Retomar
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => setShowManualIsbn((prev) => !prev)}
                className={`mobile-btn-secondary text-xs ${
                  showManualIsbn
                    ? "border-emerald-500/50 bg-emerald-950/40 text-emerald-200"
                    : ""
                }`}
              >
                <Keyboard className="h-3.5 w-3.5" />
                Digitar ISBN
              </button>

              {isCameraActive ? (
                <button
                  type="button"
                  onClick={handleStopCamera}
                  className="mobile-btn-secondary border-red-500/30 text-xs text-red-200 hover:bg-red-950/40"
                >
                  <CameraOff className="h-3.5 w-3.5" />
                  Desligar
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void startCamera(selectedDeviceId)}
                  disabled={isCameraBusy}
                  className="mobile-btn-secondary text-xs text-emerald-200"
                >
                  <Camera className="h-3.5 w-3.5" />
                  Ligar
                </button>
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11px] text-slate-400">
              <input
                type="checkbox"
                checked={allowNonBookEan}
                onChange={(e) => setAllowNonBookEan(e.target.checked)}
                className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500"
              />
              Aceitar códigos EAN-13 sem prefixo de livro (fora de 978/979)
            </label>
          </div>
        </section>

        {/* Entrada manual de ISBN (quando o codigo esta danificado) */}
        {showManualIsbn && (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/75 p-3.5">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              Envio manual de ISBN
            </h2>
            <form onSubmit={handleManualIsbnSubmit} className="flex gap-2">
              <input
                type="text"
                inputMode="text"
                value={manualIsbnText}
                onChange={(e) => setManualIsbnText(e.target.value)}
                placeholder="978-85-359-1484-9"
                aria-label="Código ISBN manual"
                className="mobile-input marc-mono flex-1"
              />
              <button
                type="submit"
                disabled={!manualIsbnText.trim()}
                className="mobile-btn-primary shrink-0 px-4"
              >
                <Send className="h-4 w-4" />
                Enviar
              </button>
            </form>
            {manualIsbnError && (
              <p className="mt-2 text-xs text-red-300">{manualIsbnError}</p>
            )}
          </section>
        )}

        {/* Erro operacional */}
        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-950/50 p-3 text-xs text-red-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <span className="flex-1">{errorMessage}</span>
          </div>
        )}

        {/* Miniatura da ultima capa capturada */}
        {lastCoverPreview && (
          <section className="flex items-center gap-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-3">
            <img
              src={lastCoverPreview.url}
              alt="Última capa capturada"
              className="h-16 w-12 shrink-0 rounded-lg border border-slate-700 object-cover"
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-white">
                Última capa enviada
              </p>
              <p className="marc-mono text-[11px] text-slate-400">
                {lastCoverPreview.dimensions} • {lastCoverPreview.sizeKb}
              </p>
            </div>
          </section>
        )}

        {/* Historico de itens enviados na sessao */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Enviados ao computador ({history.length})
            </h2>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => setHistory([])}
                className="text-[11px] text-slate-400 hover:text-slate-200"
              >
                Limpar
              </button>
            )}
          </div>

          {history.length === 0 ? (
            <p className="py-3 text-center text-xs text-slate-500">
              Nenhum ISBN ou capa enviado ainda nesta sessão.
            </p>
          ) : (
            <ul className="space-y-2">
              {history.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-800/80 bg-slate-950/70 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="marc-mono truncate text-xs font-semibold text-slate-100">
                      {item.label}
                    </p>
                    <p className="truncate text-[11px] text-slate-400">
                      {formatTime(item.timestamp)}
                      {item.sublabel ? ` • ${item.sublabel}` : ""}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                        item.deliveredVia === "p2p"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-amber-500/15 text-amber-200"
                      }`}
                    >
                      {item.deliveredVia === "p2p" ? "P2P" : "WS"}
                    </span>
                    <button
                      type="button"
                      title="Reenviar ao computador"
                      aria-label="Reenviar item ao computador"
                      onClick={() => {
                        if (item.kind === "isbn" && item.isbnPayload) {
                          transmitIsbn(
                            item.isbnPayload,
                            item.label,
                            item.sublabel,
                          );
                        } else if (item.kind === "photo" && item.photoPayload) {
                          transmitPhoto(
                            item.photoPayload,
                            Math.floor((item.photoPayload.image_url.length * 3) / 4),
                          );
                        }
                      }}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
