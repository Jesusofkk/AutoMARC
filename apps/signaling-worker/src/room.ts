// Durable Object responsável por gerenciar cada sala de pareamento (session_id):
// troca de SDP/ICE para WebRTC P2P, timeout de ICE (~5s) com transição automática
// para relay leve via WebSocket (ISBN validado e foto comprimida da capa, sem vídeo).

import type {
  JoinPayload,
  SignalingMessage,
} from "../../../packages/rtc-barcode/src/types";
import {
  createErrorMessage,
  DEFAULT_ICE_TIMEOUT_MS,
  DEFAULT_ROOM_TTL_MS,
  isPeerRole,
  isValidSessionId,
  MAX_BUFFERED_SIGNALS,
  parseAndValidateClientMessage,
  type PeerRole,
  PHOTO_RATE_LIMIT_MAX,
  PHOTO_RATE_LIMIT_WINDOW_MS,
} from "./protocol.ts";

export type RoomMode = "signaling" | "p2p" | "ws-relay";

export interface SignalingRoomEnv {
  ICE_TIMEOUT_MS?: string;
  ROOM_TTL_MS?: string;
}

export interface SignalingRoomOptions {
  now?: () => number;
  iceTimeoutMs?: number;
  roomTtlMs?: number;
}

export interface SignalingSocketMessageEvent {
  data: string | ArrayBuffer;
}

export interface SignalingSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message",
    listener: (event: SignalingSocketMessageEvent) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface RoomStatusSnapshot {
  session_id: string;
  peers: PeerRole[];
  mode: RoomMode;
  ice_timeout_ms: number;
  ice_started_at: number | null;
  relay_activated_at: number | null;
  expires_at: number | null;
}

interface PersistedRoomMetadata {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  mode: RoomMode;
  iceStartedAt: number | null;
  iceDeadlineAt: number | null;
  relayActivatedAt: number | null;
  expiresAt: number | null;
}

interface PeerConnection {
  id: string;
  socket: SignalingSocket;
  role: PeerRole | null;
  connectedAt: number;
  photoTimestamps: number[];
}

const META_STORAGE_KEY = "room_meta";
const CLOSE_CODE_EXPIRED = 4000;
const CLOSE_CODE_REPLACED = 4001;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function oppositeRole(role: PeerRole): PeerRole {
  return role === "desktop" ? "mobile" : "desktop";
}

export class SignalingRoom implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly now: () => number;
  private readonly iceTimeoutMs: number;
  private readonly roomTtlMs: number;

  private sessionId = "";
  private createdAt: number | null = null;
  private updatedAt: number | null = null;
  private mode: RoomMode = "signaling";
  private iceStartedAt: number | null = null;
  private iceDeadlineAt: number | null = null;
  private relayActivatedAt: number | null = null;
  private expiresAt: number | null = null;
  private metadataLoaded = false;

  private connectionSeq = 0;
  private pendingPersist: Promise<void> = Promise.resolve();
  private readonly connections = new Map<string, PeerConnection>();
  private readonly peersByRole = new Map<PeerRole, PeerConnection>();
  private readonly pendingSignals: Record<PeerRole, SignalingMessage[]> = {
    desktop: [],
    mobile: [],
  };

  constructor(
    state: DurableObjectState,
    env: SignalingRoomEnv = {},
    options: SignalingRoomOptions = {},
  ) {
    this.state = state;
    this.now = options.now ?? (() => Date.now());
    this.iceTimeoutMs =
      options.iceTimeoutMs ??
      parsePositiveInt(env.ICE_TIMEOUT_MS, DEFAULT_ICE_TIMEOUT_MS);
    this.roomTtlMs =
      options.roomTtlMs ?? parsePositiveInt(env.ROOM_TTL_MS, DEFAULT_ROOM_TTL_MS);
  }

  /**
   * Trata requisições internas roteadas pelo Worker principal para esta sala:
   * - POST /init: inicializa metadados e TTL da sessão
   * - GET /status: devolve estado leve da sala (sem dados sensíveis)
   * - GET /ws (Upgrade: websocket): conecta desktop ou celular na sala
   */
  async fetch(request: Request): Promise<Response> {
    await this.ensureMetadataLoaded();

    const url = new URL(request.url);
    const headerSessionId = request.headers.get("X-Session-Id");
    const querySessionId = url.searchParams.get("session_id");
    const candidateSessionId = headerSessionId ?? querySessionId ?? "";

    if (isValidSessionId(candidateSessionId)) {
      this.initializeRoomIfNeeded(candidateSessionId);
    }

    if (request.method === "POST" && url.pathname === "/init") {
      if (!isValidSessionId(this.sessionId)) {
        return new Response(
          JSON.stringify({
            error: "Identificador de sessão (session_id) inválido para inicialização.",
          }),
          { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }
      this.touchActivity();
      await this.persistMetadataAndAlarm();
      return new Response(JSON.stringify(this.getStatusSnapshot()), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      await this.evaluateDeadlines();
      return new Response(JSON.stringify(this.getStatusSnapshot()), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response(
        JSON.stringify({
          error: "Cabeçalho 'Upgrade: websocket' obrigatório para conectar na sala.",
        }),
        { status: 426, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    if (!isValidSessionId(this.sessionId)) {
      return new Response(
        JSON.stringify({
          error: "Identificador de sessão (session_id) ausente ou inválido.",
        }),
        { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    const rawRole = url.searchParams.get("role");
    const initialRole: PeerRole | undefined = isPeerRole(rawRole)
      ? rawRole
      : undefined;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.attachPeerSocket(server as unknown as SignalingSocket, initialRole);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  /**
   * Anexa um WebSocket já criado à sala (usado por fetch() e diretamente nos testes unitários).
   */
  attachPeerSocket(
    socket: SignalingSocket,
    initialRole?: PeerRole,
    sessionIdOverride?: string,
  ): string {
    if (sessionIdOverride && isValidSessionId(sessionIdOverride)) {
      this.initializeRoomIfNeeded(sessionIdOverride);
    }

    socket.accept();
    this.touchActivity();

    this.connectionSeq += 1;
    const connectionId = `conn_${this.connectionSeq}`;
    const conn: PeerConnection = {
      id: connectionId,
      socket,
      role: null,
      connectedAt: this.now(),
      photoTimestamps: [],
    };
    this.connections.set(connectionId, conn);

    socket.addEventListener("message", (event: SignalingSocketMessageEvent) => {
      this.handleRawMessage(connectionId, event.data);
    });
    socket.addEventListener("close", () => {
      this.handleDisconnect(connectionId);
    });
    socket.addEventListener("error", () => {
      this.handleDisconnect(connectionId);
    });

    if (initialRole) {
      this.assignPeerRole(conn, initialRole);
    } else {
      this.schedulePersistence();
    }

    return connectionId;
  }

  /**
   * Alarme do Durable Object: dispara a transição automática para relay WS
   * quando o timeout ICE (~5s) expira e limpa salas inativas após o TTL.
   */
  async alarm(): Promise<void> {
    await this.ensureMetadataLoaded();
    await this.evaluateDeadlines();
  }

  /**
   * Retorna o retrato atual e não sensível do estado da sala.
   */
  getStatusSnapshot(): RoomStatusSnapshot {
    const peers: PeerRole[] = [];
    if (this.peersByRole.has("desktop")) peers.push("desktop");
    if (this.peersByRole.has("mobile")) peers.push("mobile");

    return {
      session_id: this.sessionId,
      peers,
      mode: this.mode,
      ice_timeout_ms: this.iceTimeoutMs,
      ice_started_at: this.iceStartedAt,
      relay_activated_at: this.relayActivatedAt,
      expires_at: this.expiresAt,
    };
  }

  /**
   * Avalia vencimento do timeout ICE (~5s) e TTL de inatividade da sala.
   */
  async evaluateDeadlines(): Promise<void> {
    const currentTime = this.now();
    let changed = false;

    // Transição automática para relay WebSocket após timeout ICE (~5s)
    if (
      this.mode === "signaling" &&
      this.iceDeadlineAt !== null &&
      currentTime >= this.iceDeadlineAt
    ) {
      this.activateWsRelay("ice_timeout");
      changed = true;
    }

    // Expiração da sala por inatividade prolongada
    if (this.expiresAt !== null && currentTime >= this.expiresAt) {
      this.expireRoom();
      await this.state.storage.deleteAll();
      return;
    }

    if (changed) {
      await this.persistMetadataAndAlarm();
    } else {
      await this.scheduleNextAlarmOnly();
    }
  }

  private initializeRoomIfNeeded(sessionId: string): void {
    const currentTime = this.now();
    if (!this.sessionId) {
      this.sessionId = sessionId;
    }
    if (this.createdAt === null) {
      this.createdAt = currentTime;
    }
    if (this.expiresAt === null) {
      this.expiresAt = currentTime + this.roomTtlMs;
    }
  }

  private touchActivity(): void {
    const currentTime = this.now();
    if (this.createdAt === null) {
      this.createdAt = currentTime;
    }
    this.updatedAt = currentTime;
    this.expiresAt = currentTime + this.roomTtlMs;
  }

  private async ensureMetadataLoaded(): Promise<void> {
    if (this.metadataLoaded) {
      return;
    }
    this.metadataLoaded = true;

    const stored = await this.state.storage.get<PersistedRoomMetadata>(META_STORAGE_KEY);
    if (!stored) {
      return;
    }

    if (!this.sessionId && stored.sessionId) {
      this.sessionId = stored.sessionId;
    }
    this.createdAt = stored.createdAt;
    this.updatedAt = stored.updatedAt;
    this.mode = stored.mode;
    this.iceStartedAt = stored.iceStartedAt;
    this.iceDeadlineAt = stored.iceDeadlineAt;
    this.relayActivatedAt = stored.relayActivatedAt;
    this.expiresAt = stored.expiresAt;
  }

  private handleRawMessage(connectionId: string, rawData: string | ArrayBuffer): void {
    const conn = this.connections.get(connectionId);
    if (!conn) {
      return;
    }

    // Verifica timeout ICE antes de processar a nova mensagem para manter consistência temporal
    if (
      this.mode === "signaling" &&
      this.iceDeadlineAt !== null &&
      this.now() >= this.iceDeadlineAt
    ) {
      this.activateWsRelay("ice_timeout");
    }

    this.touchActivity();

    const parsed = parseAndValidateClientMessage(rawData, this.sessionId);
    if (!parsed.ok) {
      this.sendMessage(
        conn.socket,
        createErrorMessage(this.sessionId, parsed.code, parsed.error),
      );
      this.schedulePersistence();
      return;
    }

    const message = parsed.value;

    if (message.type === "join") {
      const joinPayload = message.payload as JoinPayload;
      this.assignPeerRole(conn, joinPayload.role);
      return;
    }

    if (conn.role === null) {
      this.sendMessage(
        conn.socket,
        createErrorMessage(
          this.sessionId,
          "NOT_JOINED",
          "Envie uma mensagem 'join' com seu papel ('desktop' ou 'mobile') antes de sinalizar ou enviar dados.",
        ),
      );
      this.schedulePersistence();
      return;
    }

    switch (message.type) {
      case "offer":
      case "answer":
      case "ice-candidate":
        this.handleWebRtcSignal(conn, message);
        break;
      case "isbn":
        this.handleRelayData(conn, message);
        break;
      case "photo":
        this.handlePhotoRelay(conn, message);
        break;
    }
  }

  private assignPeerRole(conn: PeerConnection, role: PeerRole): void {
    const existingForRole = this.peersByRole.get(role);
    if (existingForRole && existingForRole.id !== conn.id) {
      // Substitui conexão anterior do mesmo papel (ex.: recarregamento da página no celular)
      this.connections.delete(existingForRole.id);
      this.peersByRole.delete(role);
      this.safeClose(
        existingForRole.socket,
        CLOSE_CODE_REPLACED,
        "Sessão substituída por nova conexão do mesmo dispositivo.",
      );
      // Reinicia negociação ICE em caso de reconexão
      this.mode = "signaling";
      this.iceStartedAt = null;
      this.iceDeadlineAt = null;
      this.relayActivatedAt = null;
    }

    // Se a mesma conexão trocou de papel, limpa registro anterior
    if (conn.role && conn.role !== role && this.peersByRole.get(conn.role)?.id === conn.id) {
      this.peersByRole.delete(conn.role);
    }

    conn.role = role;
    this.peersByRole.set(role, conn);

    // Inicia cronômetro de timeout ICE (~5s) assim que ambos os pares estiverem na sala
    if (this.peersByRole.size === 2 && this.mode === "signaling") {
      this.startIceTimeoutIfNeeded();
    }

    const peers = this.getConnectedRoles();

    // Confirma entrada ao próprio par
    this.sendMessage(conn.socket, {
      type: "joined",
      session_id: this.sessionId,
      payload: {
        session_id: this.sessionId,
        role,
        peer_id: role,
        peers,
        mode: this.mode,
        ice_timeout_ms: this.iceTimeoutMs,
        relay_active: this.mode === "ws-relay",
      },
    });

    // Notifica o outro par da sala, caso já esteja conectado
    const peerRole = oppositeRole(role);
    const otherPeer = this.peersByRole.get(peerRole);
    if (otherPeer) {
      this.sendMessage(otherPeer.socket, {
        type: "joined",
        session_id: this.sessionId,
        payload: {
          session_id: this.sessionId,
          role,
          peer_id: role,
          peer_joined: role,
          peers,
          mode: this.mode,
          ice_timeout_ms: this.iceTimeoutMs,
          relay_active: this.mode === "ws-relay",
        },
      });
    }

    // Entrega imediatamente sinais SDP/ICE enfileirados antes da chegada deste par
    const queued = this.pendingSignals[role];
    if (queued.length > 0) {
      this.pendingSignals[role] = [];
      for (const bufferedMessage of queued) {
        this.sendMessage(conn.socket, bufferedMessage);
      }
    }

    this.schedulePersistence();
  }

  private handleWebRtcSignal(conn: PeerConnection, message: SignalingMessage): void {
    const senderRole = conn.role!;

    // Permite sinalização explícita de sucesso P2P via candidato ICE final
    if (
      message.type === "ice-candidate" &&
      typeof message.payload === "object" &&
      message.payload !== null &&
      (message.payload as Record<string, unknown>).p2p_connected === true
    ) {
      this.mode = "p2p";
      this.iceDeadlineAt = null;
    } else if (this.mode === "signaling") {
      this.startIceTimeoutIfNeeded();
    }

    const targetRole = this.resolveTargetRole(senderRole, message.to);
    const targetPeer = this.peersByRole.get(targetRole);

    if (targetPeer) {
      this.sendMessage(targetPeer.socket, message);
    } else {
      // Enfileira sinal de handshake com limite fixo para evitar corrida de entrada
      const queue = this.pendingSignals[targetRole];
      if (queue.length >= MAX_BUFFERED_SIGNALS) {
        queue.shift();
      }
      queue.push(message);
    }

    this.schedulePersistence();
  }

  private handlePhotoRelay(conn: PeerConnection, message: SignalingMessage): void {
    const currentTime = this.now();
    // Janela deslizante para impedir streaming contínuo de vídeo camuflado como fotos
    conn.photoTimestamps = conn.photoTimestamps.filter(
      (timestamp) => currentTime - timestamp < PHOTO_RATE_LIMIT_WINDOW_MS,
    );

    if (conn.photoTimestamps.length >= PHOTO_RATE_LIMIT_MAX) {
      this.sendMessage(
        conn.socket,
        createErrorMessage(
          this.sessionId,
          "RATE_LIMIT_EXCEEDED",
          "Limite de envio de fotos excedido. O relay WebSocket aceita apenas capturas pontuais de capa, sem streaming de vídeo.",
        ),
      );
      this.schedulePersistence();
      return;
    }

    conn.photoTimestamps.push(currentTime);
    this.handleRelayData(conn, message);
  }

  private handleRelayData(conn: PeerConnection, message: SignalingMessage): void {
    const senderRole = conn.role!;

    // Promove imediatamente para modo relay WS quando cliente aciona fallback (AP Isolation)
    if (this.mode === "signaling") {
      this.activateWsRelay("client_fallback");
    }

    const targetRole = this.resolveTargetRole(senderRole, message.to);
    const targetPeer = this.peersByRole.get(targetRole);

    if (!targetPeer) {
      this.sendMessage(
        conn.socket,
        createErrorMessage(
          this.sessionId,
          "PEER_NOT_CONNECTED",
          `Par de destino ('${targetRole}') não está conectado na sala para receber '${message.type}'.`,
        ),
      );
      this.schedulePersistence();
      return;
    }

    this.sendMessage(targetPeer.socket, message);
    this.schedulePersistence();
  }

  private resolveTargetRole(senderRole: PeerRole, explicitTo?: string): PeerRole {
    if (explicitTo && isPeerRole(explicitTo)) {
      return explicitTo;
    }
    return oppositeRole(senderRole);
  }

  private startIceTimeoutIfNeeded(): void {
    if (this.iceStartedAt !== null || this.mode !== "signaling") {
      return;
    }
    const currentTime = this.now();
    this.iceStartedAt = currentTime;
    this.iceDeadlineAt = currentTime + this.iceTimeoutMs;
  }

  private activateWsRelay(reason: "ice_timeout" | "client_fallback"): void {
    const currentTime = this.now();
    this.mode = "ws-relay";
    this.iceDeadlineAt = null;
    if (this.relayActivatedAt === null) {
      this.relayActivatedAt = currentTime;
    }

    const peers = this.getConnectedRoles();
    const notification: SignalingMessage = {
      type: "joined",
      session_id: this.sessionId,
      payload: {
        session_id: this.sessionId,
        peers,
        mode: "ws-relay",
        reason,
        ice_timeout_ms: this.iceTimeoutMs,
        relay_active: true,
      },
    };

    for (const peer of this.peersByRole.values()) {
      this.sendMessage(peer.socket, notification);
    }
  }

  private handleDisconnect(connectionId: string): void {
    const conn = this.connections.get(connectionId);
    if (!conn) {
      return;
    }

    this.connections.delete(connectionId);
    if (conn.role && this.peersByRole.get(conn.role)?.id === connectionId) {
      this.peersByRole.delete(conn.role);
    }

    if (this.peersByRole.size < 2 && this.mode === "signaling") {
      this.iceStartedAt = null;
      this.iceDeadlineAt = null;
    }

    this.touchActivity();
    this.schedulePersistence();
  }

  private expireRoom(): void {
    for (const conn of this.connections.values()) {
      this.safeClose(
        conn.socket,
        CLOSE_CODE_EXPIRED,
        "Sessão de pareamento expirada por inatividade.",
      );
    }
    this.connections.clear();
    this.peersByRole.clear();
    this.pendingSignals.desktop = [];
    this.pendingSignals.mobile = [];
    this.iceStartedAt = null;
    this.iceDeadlineAt = null;
    this.relayActivatedAt = null;
    this.expiresAt = null;
    this.mode = "signaling";
  }

  private getConnectedRoles(): PeerRole[] {
    const roles: PeerRole[] = [];
    if (this.peersByRole.has("desktop")) roles.push("desktop");
    if (this.peersByRole.has("mobile")) roles.push("mobile");
    return roles;
  }

  private sendMessage(socket: SignalingSocket, message: SignalingMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // Ignora falha de envio em socket já fechado pelo cliente
    }
  }

  private safeClose(socket: SignalingSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // Ignora erro caso o socket já esteja encerrado
    }
  }

  /**
   * Aguarda a conclusão de todas as gravações de metadados e agendamentos de alarme pendentes.
   */
  async flushPersistence(): Promise<void> {
    await this.pendingPersist;
  }

  private schedulePersistence(): void {
    // Serializa gravações de metadados para evitar corrida entre mensagens consecutivas
    this.pendingPersist = this.pendingPersist
      .then(() => this.persistMetadataAndAlarm())
      .catch(() => {
        // Evita rejeição não tratada caso o armazenamento temporário não esteja disponível
      });
  }

  private async persistMetadataAndAlarm(): Promise<void> {
    if (!this.sessionId) {
      return;
    }

    const metadata: PersistedRoomMetadata = {
      sessionId: this.sessionId,
      createdAt: this.createdAt ?? this.now(),
      updatedAt: this.updatedAt ?? this.now(),
      mode: this.mode,
      iceStartedAt: this.iceStartedAt,
      iceDeadlineAt: this.iceDeadlineAt,
      relayActivatedAt: this.relayActivatedAt,
      expiresAt: this.expiresAt,
    };

    await this.state.storage.put(META_STORAGE_KEY, metadata);
    await this.scheduleNextAlarmOnly();
  }

  private async scheduleNextAlarmOnly(): Promise<void> {
    const deadlines: number[] = [];
    if (this.mode === "signaling" && this.iceDeadlineAt !== null) {
      deadlines.push(this.iceDeadlineAt);
    }
    if (this.expiresAt !== null) {
      deadlines.push(this.expiresAt);
    }

    if (deadlines.length === 0) {
      return;
    }

    const nextAlarm = Math.min(...deadlines);
    await this.state.storage.setAlarm(nextAlarm);
  }
}
