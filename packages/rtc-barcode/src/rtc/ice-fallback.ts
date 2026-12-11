// Controlador de timeout ICE (~5s) e transicao automatica para relay WebSocket.
// Mitiga redes Wi-Fi escolares/publicas com AP Isolation (Arquitetura Secao 8).

export const DEFAULT_ICE_TIMEOUT_MS = 5000;
export const DEFAULT_ICE_DISCONNECT_GRACE_MS = 2500;

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

export type TransportMode =
  | "disconnected"
  | "connecting"
  | "p2p"
  | "ws-relay";

export type FallbackReason =
  | "ice-timeout"
  | "ice-failed"
  | "ice-disconnected"
  | "webrtc-unavailable"
  | "manual"
  | null;

export interface IceFallbackSnapshot {
  mode: TransportMode;
  reason: FallbackReason;
  message: string;
  iceState: RTCIceConnectionState;
  dataChannelState: RTCDataChannelState | "none";
  elapsedMs: number;
}

export interface IceFallbackOptions {
  /** Tempo maximo aguardando fechamento do canal P2P antes de cair para relay WS (padrao: 5000ms). */
  timeoutMs?: number;
  /** Tolerancia para estado ICE 'disconnected' antes de assumir queda definitiva (padrao: 2500ms). */
  disconnectGraceMs?: number;
  /** Permite promover de volta para P2P caso o DataChannel abra apos o timeout (padrao: true). */
  allowUpgradeToP2P?: boolean;
  onModeChange?: (snapshot: IceFallbackSnapshot) => void;
  onFallbackTriggered?: (snapshot: IceFallbackSnapshot) => void;
}

const FALLBACK_MESSAGES: Record<Exclude<FallbackReason, null>, string> = {
  "ice-timeout":
    "Tempo limite ICE (5s) excedido — provável isolamento de rede (AP Isolation). Alternado automaticamente para relay WebSocket.",
  "ice-failed":
    "Falha na negociação ICE P2P. Alternado automaticamente para relay WebSocket.",
  "ice-disconnected":
    "Conexão P2P interrompida sem recuperação. Alternado para relay WebSocket.",
  "webrtc-unavailable":
    "WebRTC indisponível neste navegador. Operando em modo relay WebSocket.",
  manual: "Modo relay WebSocket ativado manualmente.",
};

/**
 * Classifica um estado RTCIceConnectionState para diagnostico de rede.
 */
export function classifyIceState(
  state: RTCIceConnectionState,
): "pending" | "healthy" | "degraded" | "terminal" {
  switch (state) {
    case "new":
    case "checking":
      return "pending";
    case "connected":
    case "completed":
      return "healthy";
    case "disconnected":
      return "degraded";
    case "failed":
    case "closed":
      return "terminal";
  }
}

/**
 * Gerencia o ciclo de vida da negociacao ICE e aciona o fallback para relay WebSocket
 * caso a conexao P2P nao se estabeleca dentro do limite configurado (~5 segundos).
 */
export class IceFallbackController {
  private readonly timeoutMs: number;
  private readonly disconnectGraceMs: number;
  private readonly allowUpgradeToP2P: boolean;
  private readonly onModeChange?: (snapshot: IceFallbackSnapshot) => void;
  private readonly onFallbackTriggered?: (snapshot: IceFallbackSnapshot) => void;

  private mode: TransportMode = "disconnected";
  private reason: FallbackReason = null;
  private message = "Aguardando pareamento.";
  private iceState: RTCIceConnectionState = "new";
  private dataChannelState: RTCDataChannelState | "none" = "none";
  private negotiationStartedAt = 0;

  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: IceFallbackOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ICE_TIMEOUT_MS;
    this.disconnectGraceMs =
      options.disconnectGraceMs ?? DEFAULT_ICE_DISCONNECT_GRACE_MS;
    this.allowUpgradeToP2P = options.allowUpgradeToP2P ?? true;
    this.onModeChange = options.onModeChange;
    this.onFallbackTriggered = options.onFallbackTriggered;
  }

  public getTimeoutMs(): number {
    return this.timeoutMs;
  }

  public getSnapshot(): IceFallbackSnapshot {
    return {
      mode: this.mode,
      reason: this.reason,
      message: this.message,
      iceState: this.iceState,
      dataChannelState: this.dataChannelState,
      elapsedMs:
        this.negotiationStartedAt > 0
          ? Math.max(0, Date.now() - this.negotiationStartedAt)
          : 0,
    };
  }

  /**
   * Inicia o cronometro de negociacao ICE (~5s). Se o canal P2P nao abrir a tempo,
   * ativa automaticamente o modo relay WebSocket.
   */
  public startNegotiation(): void {
    this.clearTimers();
    this.negotiationStartedAt = Date.now();
    this.reason = null;
    this.iceState = "checking";

    if (this.dataChannelState === "open") {
      this.transitionTo("p2p", null, "Conexão WebRTC P2P ativa.");
      return;
    }

    this.transitionTo(
      "connecting",
      null,
      `Negociando conexão WebRTC P2P (timeout de ${(this.timeoutMs / 1000).toFixed(0)}s)…`,
    );

    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = null;
      if (this.mode === "connecting") {
        this.triggerFallback(
          "ice-timeout",
          `Tempo limite ICE (${(this.timeoutMs / 1000).toFixed(1).replace(".0", "")}s) excedido — provável isolamento de rede (AP Isolation). Alternado automaticamente para relay WebSocket.`,
        );
      }
    }, this.timeoutMs);
  }

  /**
   * Notifica mudancas no iceConnectionState da RTCPeerConnection.
   */
  public notifyIceConnectionState(nextState: RTCIceConnectionState): void {
    this.iceState = nextState;

    if (nextState === "connected" || nextState === "completed") {
      this.clearDisconnectTimer();
      if (this.dataChannelState === "open") {
        this.promoteToP2PIfAllowed();
      }
      return;
    }

    if (nextState === "failed") {
      this.clearTimers();
      if (this.mode !== "ws-relay") {
        this.triggerFallback("ice-failed");
      }
      return;
    }

    if (nextState === "disconnected") {
      if (this.mode === "p2p" || this.mode === "connecting") {
        this.armDisconnectGraceTimer();
      }
      return;
    }

    if (nextState === "closed") {
      this.clearTimers();
      if (this.mode !== "ws-relay") {
        this.transitionTo("disconnected", null, "Conexão P2P encerrada.");
      }
    }
  }

  /**
   * Notifica mudancas no estado do RTCDataChannel principal.
   */
  public notifyDataChannelState(nextState: RTCDataChannelState): void {
    this.dataChannelState = nextState;

    if (nextState === "open") {
      this.clearTimers();
      this.promoteToP2PIfAllowed();
      return;
    }

    if (nextState === "closed" && this.mode === "p2p") {
      this.triggerFallback("ice-disconnected");
    }
  }

  /**
   * Forca imediatamente a transicao para relay WebSocket.
   */
  public forceFallback(
    reason: Exclude<FallbackReason, null> = "manual",
    customMessage?: string,
  ): void {
    this.clearTimers();
    this.triggerFallback(reason, customMessage);
  }

  /**
   * Restaura o estado inicial e cancela temporizadores ativos.
   */
  public reset(): void {
    this.clearTimers();
    this.iceState = "new";
    this.dataChannelState = "none";
    this.negotiationStartedAt = 0;
    this.transitionTo("disconnected", null, "Aguardando pareamento.");
  }

  /**
   * Libera temporizadores no encerramento do cliente.
   */
  public dispose(): void {
    this.clearTimers();
  }

  private promoteToP2PIfAllowed(): void {
    if (this.mode === "ws-relay" && !this.allowUpgradeToP2P) {
      return;
    }
    this.clearTimers();
    this.transitionTo("p2p", null, "Conexão WebRTC P2P ativa (baixa latência).");
  }

  private armDisconnectGraceTimer(): void {
    if (this.disconnectTimer !== null) {
      return;
    }
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (this.iceState === "disconnected" && this.mode !== "ws-relay") {
        this.clearTimeoutTimer();
        this.triggerFallback("ice-disconnected");
      }
    }, this.disconnectGraceMs);
  }

  private triggerFallback(
    reason: Exclude<FallbackReason, null>,
    customMessage?: string,
  ): void {
    const alreadyRelay = this.mode === "ws-relay";
    const text = customMessage ?? FALLBACK_MESSAGES[reason];
    this.transitionTo("ws-relay", reason, text);
    if (!alreadyRelay) {
      this.onFallbackTriggered?.(this.getSnapshot());
    }
  }

  private transitionTo(
    nextMode: TransportMode,
    nextReason: FallbackReason,
    nextMessage: string,
  ): void {
    const changed =
      this.mode !== nextMode ||
      this.reason !== nextReason ||
      this.message !== nextMessage;

    this.mode = nextMode;
    this.reason = nextReason;
    this.message = nextMessage;

    if (changed) {
      this.onModeChange?.(this.getSnapshot());
    }
  }

  private clearTimeoutTimer(): void {
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearTimeoutTimer();
    this.clearDisconnectTimer();
  }
}
