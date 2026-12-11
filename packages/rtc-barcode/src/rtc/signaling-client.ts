// Cliente WebSocket de sinalizacao WebRTC e relay leve (Cloudflare Worker + Durable Object).
// Reutiliza integralmente os contratos definidos em packages/rtc-barcode/src/types.ts.

import type {
  IsbnPayload,
  JoinPayload,
  PhotoPayload,
  SignalingMessage,
  SignalingMessageType,
} from "../types";
import { normalizeSignalingUrl, validateSessionId } from "./qr-pairing";

export const DEFAULT_SIGNALING_URL = "wss://marc-scanner-signaling.workers.dev";

export type PeerRole = JoinPayload["role"];

export type SignalingConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed"
  | "error";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface SignalingClientOptions {
  /** URL base do Cloudflare Worker de sinalizacao (ex.: wss://...). */
  signalingUrl?: string;
  /** Identificador unico da sala de pareamento. */
  sessionId: string;
  /** Papel do cliente na sessao ("mobile" ou "desktop"). */
  role: PeerRole;
  /** Reconexao automatica em caso de queda involuntaria (padrao: true). */
  autoReconnect?: boolean;
  /** Atraso inicial da reconexao exponencial em ms (padrao: 1000ms). */
  initialReconnectDelayMs?: number;
  /** Atraso maximo entre tentativas de reconexao em ms (padrao: 15000ms). */
  maxReconnectDelayMs?: number;
  /** Numero maximo de tentativas consecutivas de reconexao (padrao: 10). */
  maxReconnectAttempts?: number;
  /** Limite maximo da fila de mensagens enquanto o WebSocket abre (padrao: 32). */
  maxQueuedMessages?: number;
  /** Fabrica injetavel de WebSocket (facilita testes unitarios sem rede). */
  webSocketFactory?: WebSocketFactory;
  onStateChange?: (state: SignalingConnectionState, detail?: string) => void;
  onMessage?: (message: SignalingMessage) => void;
  onError?: (error: Error) => void;
}

const WS_OPEN_STATE = 1;

const VALID_SIGNALING_TYPES: ReadonlySet<SignalingMessageType> = new Set([
  "join",
  "joined",
  "offer",
  "answer",
  "ice-candidate",
  "isbn",
  "photo",
  "error",
]);

function isSignalingMessageType(value: unknown): value is SignalingMessageType {
  return typeof value === "string" && VALID_SIGNALING_TYPES.has(value as SignalingMessageType);
}

/**
 * Monta a URL WebSocket completa para conectar a sala do Durable Object.
 * Suporta template `{session_id}` no caminho ou parametros de query `session_id` e `role`.
 */
export function buildSignalingWebSocketUrl(
  baseUrl: string,
  sessionId: string,
  role: PeerRole,
): string {
  const validation = validateSessionId(sessionId);
  if (!validation.valid || !validation.sessionId) {
    throw new Error(validation.error ?? "Código de sessão inválido.");
  }

  const hasTemplate = baseUrl.includes("{session_id}");
  const expanded = hasTemplate
    ? baseUrl.replaceAll("{session_id}", encodeURIComponent(validation.sessionId))
    : baseUrl;

  const normalized = normalizeSignalingUrl(expanded);
  if (!normalized) {
    throw new Error(
      "URL do servidor de sinalização inválida. Use um endereço wss://, ws://, https:// ou http://.",
    );
  }

  const parsed = new URL(normalized);
  if (!hasTemplate && (parsed.pathname === "" || parsed.pathname === "/")) {
    parsed.pathname = "/ws";
  }

  parsed.searchParams.set("session_id", validation.sessionId);
  parsed.searchParams.set("role", role);
  return parsed.toString();
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  if (typeof WebSocket === "undefined") {
    throw new Error(
      "API WebSocket indisponível neste ambiente. Verifique o suporte do navegador.",
    );
  }
  return new WebSocket(url) as unknown as WebSocketLike;
}

/**
 * Cliente WebSocket responsavel pelo handshake SDP/ICE e pelo relay leve
 * de ISBN e foto comprimida da capa quando o WebRTC P2P esta bloqueado.
 */
export class SignalingClient {
  private readonly signalingBaseUrl: string;
  private readonly sessionId: string;
  private readonly role: PeerRole;
  private readonly autoReconnect: boolean;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly maxQueuedMessages: number;
  private readonly webSocketFactory: WebSocketFactory;

  private readonly onStateChange?: (state: SignalingConnectionState, detail?: string) => void;
  private readonly onMessage?: (message: SignalingMessage) => void;
  private readonly onError?: (error: Error) => void;

  private readonly messageListeners = new Set<(message: SignalingMessage) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState, detail?: string) => void>();

  private socket: WebSocketLike | null = null;
  private state: SignalingConnectionState = "idle";
  private manualClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outgoingQueue: SignalingMessage[] = [];

  constructor(options: SignalingClientOptions) {
    const validation = validateSessionId(options.sessionId);
    if (!validation.valid || !validation.sessionId) {
      throw new Error(validation.error ?? "Código de sessão inválido.");
    }

    this.signalingBaseUrl = options.signalingUrl?.trim() || DEFAULT_SIGNALING_URL;
    this.sessionId = validation.sessionId;
    this.role = options.role;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 10;
    this.maxQueuedMessages = options.maxQueuedMessages ?? 32;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.onStateChange = options.onStateChange;
    this.onMessage = options.onMessage;
    this.onError = options.onError;
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public getRole(): PeerRole {
    return this.role;
  }

  public getState(): SignalingConnectionState {
    return this.state;
  }

  public isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN_STATE;
  }

  public getWebSocketUrl(): string {
    return buildSignalingWebSocketUrl(
      this.signalingBaseUrl,
      this.sessionId,
      this.role,
    );
  }

  public subscribeMessage(listener: (message: SignalingMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  public subscribeState(
    listener: (state: SignalingConnectionState, detail?: string) => void,
  ): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: SignalingConnectionState, detail?: string): void {
    this.state = next;
    this.onStateChange?.(next, detail);
    for (const listener of this.stateListeners) {
      listener(next, detail);
    }
  }

  private emitError(error: Error): void {
    this.onError?.(error);
  }

  public connect(): void {
    this.manualClose = false;
    this.clearReconnectTimer();

    if (this.socket && this.socket.readyState === WS_OPEN_STATE) {
      return;
    }

    this.closeSocketOnly();
    this.setState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");

    let wsUrl: string;
    try {
      wsUrl = this.getWebSocketUrl();
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Não foi possível montar a URL de sinalização.");
      this.setState("error", error.message);
      this.emitError(error);
      return;
    }

    let ws: WebSocketLike;
    try {
      ws = this.webSocketFactory(wsUrl);
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao abrir conexão WebSocket com o servidor de sinalização.");
      this.setState("error", error.message);
      this.emitError(error);
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      this.reconnectAttempts = 0;
      this.setState("connected");

      // Handshake obrigatorio de entrada na sala
      const joinPayload: JoinPayload = {
        session_id: this.sessionId,
        role: this.role,
      };
      this.sendImmediate({
        type: "join",
        session_id: this.sessionId,
        payload: joinPayload,
      });

      this.flushQueue();
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.handleRawMessage(event.data);
    };

    ws.onerror = () => {
      if (this.socket !== ws) {
        return;
      }
      const err = new Error(
        "Erro na conexão WebSocket com o servidor de sinalização.",
      );
      this.emitError(err);
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;

      if (this.manualClose) {
        this.setState("closed", "Conexão encerrada pelo usuário.");
        return;
      }

      const closeReason = event.reason
        ? `Conexão encerrada (${event.code ?? 1006}: ${event.reason}).`
        : `Conexão encerrada inesperadamente (código ${event.code ?? 1006}).`;

      if (this.autoReconnect && this.reconnectAttempts < this.maxReconnectAttempts) {
        this.scheduleReconnect(closeReason);
      } else {
        this.setState("closed", closeReason);
      }
    };
  }

  public disconnect(code = 1000, reason = "Encerramento normal"): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.outgoingQueue.length = 0;
    this.closeSocketOnly(code, reason);
    this.setState("closed", reason);
  }

  public sendMessage(
    type: SignalingMessageType,
    payload: unknown,
    to?: string,
  ): boolean {
    const message: SignalingMessage = {
      type,
      session_id: this.sessionId,
      payload,
      ...(to ? { to } : {}),
    };

    if (this.isConnected()) {
      return this.sendImmediate(message);
    }

    if (this.manualClose) {
      return false;
    }

    if (this.outgoingQueue.length >= this.maxQueuedMessages) {
      this.outgoingQueue.shift();
    }
    this.outgoingQueue.push(message);
    return true;
  }

  public sendOffer(description: RTCSessionDescriptionInit, to?: string): boolean {
    return this.sendMessage("offer", description, to);
  }

  public sendAnswer(description: RTCSessionDescriptionInit, to?: string): boolean {
    return this.sendMessage("answer", description, to);
  }

  public sendIceCandidate(candidate: RTCIceCandidateInit, to?: string): boolean {
    return this.sendMessage("ice-candidate", candidate, to);
  }

  public sendIsbn(payload: IsbnPayload, to?: string): boolean {
    return this.sendMessage("isbn", payload, to);
  }

  public sendPhoto(payload: PhotoPayload, to?: string): boolean {
    return this.sendMessage("photo", payload, to);
  }

  private sendImmediate(message: SignalingMessage): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN_STATE) {
      return false;
    }
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao enviar mensagem pelo WebSocket de sinalização.");
      this.emitError(error);
      return false;
    }
  }

  private flushQueue(): void {
    while (this.outgoingQueue.length > 0 && this.isConnected()) {
      const next = this.outgoingQueue.shift();
      if (next) {
        this.sendImmediate(next);
      }
    }
  }

  private handleRawMessage(rawData: unknown): void {
    if (typeof rawData !== "string") {
      this.emitError(
        new Error("Mensagem binária inesperada recebida do servidor de sinalização."),
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      this.emitError(
        new Error("Mensagem JSON inválida recebida do servidor de sinalização."),
      );
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      return;
    }

    const record = parsed as Record<string, unknown>;
    if (!isSignalingMessageType(record.type)) {
      return;
    }

    const message: SignalingMessage = {
      type: record.type,
      session_id:
        typeof record.session_id === "string" ? record.session_id : this.sessionId,
      payload: record.payload,
      ...(typeof record.to === "string" ? { to: record.to } : {}),
    };

    if (message.type === "error") {
      const errorText = extractSignalingErrorMessage(message.payload);
      this.emitError(new Error(errorText));
    }

    this.onMessage?.(message);
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  private scheduleReconnect(reason: string): void {
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const delay = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * Math.pow(2, this.reconnectAttempts - 1),
    );
    this.setState(
      "reconnecting",
      `${reason} Nova tentativa ${this.reconnectAttempts}/${this.maxReconnectAttempts} em ${(delay / 1000).toFixed(1)}s.`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose) {
        this.connect();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocketOnly(code?: number, reason?: string): void {
    if (!this.socket) {
      return;
    }
    const ws = this.socket;
    this.socket = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(code, reason);
    } catch {
      // Ignora erro caso o socket ja esteja fechado
    }
  }
}

function extractSignalingErrorMessage(payload: unknown): string {
  if (typeof payload === "string" && payload.trim()) {
    return payload.trim();
  }
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.error.trim();
    }
  }
  return "O servidor de sinalização retornou um erro inesperado.";
}
