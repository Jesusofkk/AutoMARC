import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Camera,
  CameraOff,
  Loader2,
  QrCode,
  Server,
  ShieldCheck,
} from "lucide-react";
import {
  normalizeSignalingUrl,
  parsePairingInput,
  validateSessionId,
  type ParsedPairingInfo,
} from "@/lib/contracts";
import { QrPairingScanner } from "@/lib/qr-camera";

export interface PairingViewProps {
  defaultSignalingUrl: string;
  onPaired: (sessionId: string, signalingUrl: string) => void;
}

export function PairingView({
  defaultSignalingUrl,
  onPaired,
}: PairingViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const qrScannerRef = useRef<QrPairingScanner | null>(null);

  const [inputValue, setInputValue] = useState("");
  const [signalingInput, setSignalingInput] = useState(defaultSignalingUrl);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [isScanningQr, setIsScanningQr] = useState(false);
  const [isStartingQr, setIsStartingQr] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const stopQrScanner = useCallback(() => {
    qrScannerRef.current?.stop();
    qrScannerRef.current = null;
    setIsScanningQr(false);
    setIsStartingQr(false);
  }, []);

  useEffect(() => {
    return () => {
      qrScannerRef.current?.stop();
      qrScannerRef.current = null;
    };
  }, []);

  const completePairing = useCallback(
    (info: ParsedPairingInfo) => {
      const candidateSig = info.signalingUrl ?? signalingInput;
      const normalizedSig = normalizeSignalingUrl(candidateSig);
      if (!normalizedSig) {
        setErrorMessage(
          "URL de sinalização inválida. Utilize um endereço wss://, ws://, https:// ou http://.",
        );
        return;
      }
      setErrorMessage(null);
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(50);
      }
      onPaired(info.sessionId, normalizedSig);
    },
    [onPaired, signalingInput],
  );

  const handleStartQrScan = useCallback(async () => {
    const videoEl = videoRef.current;
    if (!videoEl) {
      return;
    }

    setErrorMessage(null);
    setIsStartingQr(true);

    try {
      const scanner = new QrPairingScanner({
        videoElement: videoEl,
        onPairingDetected: (info) => {
          setIsScanningQr(false);
          setIsStartingQr(false);
          completePairing(info);
        },
        onError: (err) => {
          setErrorMessage(err.message);
        },
      });
      qrScannerRef.current = scanner;
      await scanner.start();
      setIsScanningQr(true);
    } catch (err) {
      stopQrScanner();
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Não foi possível abrir a câmera para leitura do QR Code.",
      );
    } finally {
      setIsStartingQr(false);
    }
  }, [completePairing, stopQrScanner]);

  const handleManualSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      setErrorMessage(null);

      const parsed = parsePairingInput(inputValue);
      if (parsed) {
        completePairing(parsed);
        return;
      }

      const validation = validateSessionId(inputValue);
      setErrorMessage(
        validation.error ??
          "Código ou link de pareamento inválido. Copie o link do QR Code ou o código da sessão.",
      );
    },
    [completePairing, inputValue],
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-md items-center gap-3 px-4 py-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600/20 text-emerald-400 ring-1 ring-emerald-500/30">
            <BookOpen className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-white">
              MARC Scanner — Celular
            </h1>
            <p className="text-xs text-slate-400">
              Pareie com o computador para ler ISBNs e capas
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-md flex-col gap-5 px-4 py-6">
        {/* Leitor de QR Code integrado */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 shadow-lg">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <QrCode className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">
                Ler QR Code do computador
              </h2>
            </div>
            {isScanningQr && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                Câmera ativa
              </span>
            )}
          </div>

          <div className="relative mb-3 aspect-square w-full overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
            <video
              ref={videoRef}
              className={`h-full w-full object-cover transition-opacity duration-200 ${
                isScanningQr ? "opacity-100" : "opacity-0"
              }`}
              playsInline
              muted
            />

            {!isScanningQr ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-slate-800 bg-slate-900 text-emerald-400">
                  {isStartingQr ? (
                    <Loader2 className="h-7 w-7 animate-spin" />
                  ) : (
                    <QrCode className="h-7 w-7" />
                  )}
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium text-slate-100">
                    Aponte para o QR Code na tela do PC
                  </p>
                  <p className="text-xs leading-relaxed text-slate-400">
                    Você também pode abrir a câmera nativa do celular e ler o QR Code
                    para conectar automaticamente.
                  </p>
                </div>
              </div>
            ) : (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-8">
                <div className="relative h-52 w-52 rounded-2xl border-2 border-emerald-400/80 shadow-[0_0_0_9999px_rgba(2,6,23,0.48)]">
                  <span className="absolute -left-0.5 -top-0.5 h-5 w-5 rounded-tl-lg border-l-4 border-t-4 border-emerald-300" />
                  <span className="absolute -right-0.5 -top-0.5 h-5 w-5 rounded-tr-lg border-r-4 border-t-4 border-emerald-300" />
                  <span className="absolute -bottom-0.5 -left-0.5 h-5 w-5 rounded-bl-lg border-b-4 border-l-4 border-emerald-300" />
                  <span className="absolute -bottom-0.5 -right-0.5 h-5 w-5 rounded-br-lg border-b-4 border-r-4 border-emerald-300" />
                </div>
              </div>
            )}
          </div>

          {!isScanningQr ? (
            <button
              type="button"
              onClick={() => void handleStartQrScan()}
              disabled={isStartingQr}
              className="mobile-btn-primary w-full"
            >
              {isStartingQr ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Camera className="h-4 w-4" />
              )}
              {isStartingQr ? "Abrindo câmera…" : "Escanear QR Code agora"}
            </button>
          ) : (
            <button
              type="button"
              onClick={stopQrScanner}
              className="mobile-btn-secondary w-full"
            >
              <CameraOff className="h-4 w-4" />
              Fechar leitor de QR
            </button>
          )}
        </section>

        {/* Entrada manual de codigo ou link */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <h2 className="mb-1 text-sm font-semibold text-white">
            Ou informe o código da sessão
          </h2>
          <p className="mb-3 text-xs text-slate-400">
            Cole o link completo do QR Code ou digite o código exibido no aplicativo desktop.
          </p>

          <form onSubmit={handleManualSubmit} className="space-y-3">
            <input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="Ex.: Ab3K9mPq2x7R ou URL de pareamento"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Código da sessão ou URL de pareamento"
              className="mobile-input marc-mono"
            />

            <button
              type="submit"
              disabled={!inputValue.trim()}
              className="mobile-btn-secondary w-full border-emerald-500/40 bg-emerald-950/40 text-emerald-200 hover:bg-emerald-900/50"
            >
              Conectar à sessão
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>

          {/* Configuracao avancada do servidor de sinalizacao (sem segredos) */}
          <div className="mt-4 border-t border-slate-800 pt-3">
            <button
              type="button"
              onClick={() => setShowAdvanced((prev) => !prev)}
              className="flex w-full items-center justify-between text-xs font-medium text-slate-400 hover:text-slate-200"
            >
              <span className="inline-flex items-center gap-1.5">
                <Server className="h-3.5 w-3.5" />
                Servidor de sinalização WebRTC
              </span>
              <span>{showAdvanced ? "Ocultar" : "Alterar"}</span>
            </button>

            {showAdvanced && (
              <div className="mt-2.5 space-y-1.5">
                <label
                  htmlFor="signaling-url-input"
                  className="block text-[11px] text-slate-400"
                >
                  Endpoint do Cloudflare Worker (usado apenas no handshake e fallback WS)
                </label>
                <input
                  id="signaling-url-input"
                  type="url"
                  value={signalingInput}
                  onChange={(e) => setSignalingInput(e.target.value)}
                  placeholder="wss://marc-scanner-signaling.workers.dev"
                  className="mobile-input marc-mono text-xs"
                />
              </div>
            )}
          </div>
        </section>

        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-950/50 p-3.5 text-xs text-red-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <span>{errorMessage}</span>
          </div>
        )}

        <footer className="flex items-start gap-2.5 rounded-xl border border-slate-800/80 bg-slate-900/40 p-3.5 text-[11px] leading-relaxed text-slate-400">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
          <p>
            Página estática HTTPS (GitHub Pages). Nenhuma chave de API ou credencial
            fica armazenada no celular; o vídeo e os dados vão direto ao seu PC via
            WebRTC P2P, com fallback automático via WebSocket em redes restritas.
          </p>
        </footer>
      </main>
    </div>
  );
}
