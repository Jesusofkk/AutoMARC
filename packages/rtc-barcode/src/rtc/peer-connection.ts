// Cliente WebRTC P2P completo (RTCPeerConnection + MediaStream + RTCDataChannel)
// com timeout ICE (~5s) e transicao automatica para relay WebSocket (AP Isolation).
// Suporta ambos os papeis ("mobile" e "desktop") e reutiliza os contratos de types.ts.

import type {
  IsbnPayload,
  PhotoPayload,
  SignalingMessage,
} from "../types";
import {
  DEFAULT_ICE_SERVERS,
  DEFAULT_ICE_TIMEOUT_MS,
  IceFallbackController,
  type IceFallbackSnapshot,
  type TransportMode,
} from "./ice-fallback";
import {
  SignalingClient,
  type PeerRole,
  type SignalingConnectionState,
  type WebSocketFactory,
} from "./signaling-client";

export const DATA_CHANNEL_LABEL = "marc-scanner-data";
const DATA_CHANNEL_CHUNK_SIZE = 14 * 1024; // 14 KB (limite seguro SCTP entre navegadores)

export interface RtcDataChannelLike {
  readonly label: string;
  readonly readyState: RTCDataChannelState;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface RtcSenderLike {
  readonly track: MediaStreamTrack | null;
}

export interface RtcPeerConnectionLike {
  readonly iceConnectionState: RTCIceConnectionState;
  readonly signalingState: RTCSignalingState;
  readonly remoteDescription: RTCSessionDescription | RTCSessionDescriptionInit | null;
  createDataChannel(label: string, init?: RTCDataChannelInit): RtcDataChannelLike;
  createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit>;
  createAnswer(options?: RTCAnswerOptions): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
  addTrack?(track: MediaStreamTrack, ...streams: MediaStream[]): RtcSenderLike;
  removeTrack?(sender: RtcSenderLike): void;
  getSenders?(): RtcSenderLike[];
  close(): void;
  onicecandidate: ((event: { candidate: RTCIceCandidate | RTCIceCandidateInit | null }) => void) | null;
  oniceconnectionstatechange: ((event: unknown) => void) | null;
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null;
  ontrack: ((event: { streams?: readonly MediaStream[]; track?: MediaStreamTrack }) => void) | null;
  onnegotiationneeded?: ((event: unknown) => void) | null;
}

export type PeerConnectionFactory = (config: RTCConfiguration) => RtcPeerConnectionLike;

export interface DeliveryReceipt {
  deliveredVia: "p2p" | "ws-relay";
  bytes: number;
  timestamp: number;
}

export interface MarcRtcPeerOptions {
  /** Identificador da sala de pareamento. */
  sessionId: string;
  /** Papel deste ponto na comunicacao ("mobile" ou "desktop"). */
  role: PeerRole;
  /** URL do Cloudflare Worker de sinalizacao. */
  signalingUrl?: string;
  /** Papel responsavel por iniciar a oferta SDP (padrao: "mobile"). */
  initiatorRole?: PeerRole;
  /** Lista customizada de servidores ICE/STUN. */
  iceServers?: RTCIceServer[];
  /** Timeout de negociacao ICE antes do fallback WebSocket (padrao: 5000ms). */
  iceTimeoutMs?: number;
  /** Tolerancia para iceConnectionState === 'disconnected' (padrao: 2500ms). */
  iceDisconnectGraceMs?: number;
  /** Permite reconexao automatica do WebSocket de sinalizacao (padrao: true). */
  autoReconnectSignaling?: boolean;
  /** Fabrica de RTCPeerConnection injetavel para testes unitarios. */
  peerConnectionFactory?: PeerConnectionFactory;
  /** Fabrica de WebSocket injetavel para testes unitarios. */
  webSocketFactory?: WebSocketFactory;
  onTransportChange?: (snapshot: IceFallbackSnapshot) => void;
  onSignalingStateChange?: (state: SignalingConnectionState, detail?: string) => void;
  onRemoteStream?: (stream: MediaStream) => void;
  onIsbnReceived?: (payload: IsbnPayload, via: "p2p" | "ws-relay") => void;
  onPhotoReceived?: (payload: PhotoPayload, via: "p2p" | "ws-relay") => void;
  onPeerJoined?: (info: unknown) => void;
  onError?: (error: Error) => void;
}

interface ChunkEnvelope {
  __marc_chunk__: 1;
  id: string;
  index: number;
  total: number;
  data: string;
}

interface ChunkAssembly {
  total: number;
  received: number;
  parts: string[];
  createdAt: number;
}

export interface CoverCompressionOptions {
  /** Maior dimensao permitida (largura ou altura) em pixels (padrao: 1280). */
  maxDimension?: number;
  /** Qualidade JPEG inicial entre 0.3 e 0.95 (padrao: 0.78). */
  quality?: number;
  /** Tamanho alvo maximo do data URL em bytes para envio leve (padrao: 280000). */
  maxBytes?: number;
}

export interface CompressedPhotoResult {
  payload: PhotoPayload;
  estimatedBytes: number;
}

function defaultPeerConnectionFactory(config: RTCConfiguration): RtcPeerConnectionLike {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("RTCPeerConnection indisponível neste navegador.");
  }
  return new RTCPeerConnection(config) as unknown as RtcPeerConnectionLike;
}

function isChunkEnvelope(value: unknown): value is ChunkEnvelope {
  if (!value || typeof value !== "object") {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec.__marc_chunk__ === 1 &&
    typeof rec.id === "string" &&
    typeof rec.index === "number" &&
    typeof rec.total === "number" &&
    typeof rec.data === "string"
  );
}

function normalizeSdpPayload(payload: unknown): RTCSessionDescriptionInit | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  if (typeof rec.type === "string" && typeof rec.sdp === "string") {
    return {
      type: rec.type as RTCSdpType,
      sdp: rec.sdp,
    };
  }
  if (rec.description && typeof rec.description === "object") {
    return normalizeSdpPayload(rec.description);
  }
  return null;
}

function normalizeIcePayload(payload: unknown): RTCIceCandidateInit | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  if (typeof rec.candidate === "string") {
    return {
      candidate: rec.candidate,
      sdpMid: typeof rec.sdpMid === "string" ? rec.sdpMid : undefined,
      sdpMLineIndex:
        typeof rec.sdpMLineIndex === "number" ? rec.sdpMLineIndex : undefined,
      usernameFragment:
        typeof rec.usernameFragment === "string" ? rec.usernameFragment : undefined,
    };
  }
  if (rec.candidate && typeof rec.candidate === "object") {
    return normalizeIcePayload(rec.candidate);
  }
  return null;
}

function isIsbnPayload(payload: unknown): payload is IsbnPayload {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const rec = payload as Record<string, unknown>;
  return typeof rec.isbn === "string" && rec.isbn.trim().length > 0;
}

function isPhotoPayload(payload: unknown): payload is PhotoPayload {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const rec = payload as Record<string, unknown>;
  return (
    typeof rec.image_url === "string" &&
    rec.image_url.length > 0 &&
    typeof rec.width === "number" &&
    typeof rec.height === "number"
  );
}

function estimateUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  return Math.floor((base64.length * 3) / 4);
}

/**
 * Redimensiona e comprime um canvas em JPEG leve para envio via DataChannel ou relay WS.
 */
export function compressCanvasToPhotoPayload(
  sourceCanvas: HTMLCanvasElement,
  options: CoverCompressionOptions = {},
): CompressedPhotoResult {
  const maxDimension = options.maxDimension ?? 1280;
  const maxBytes = options.maxBytes ?? 280_000;
  let quality = Math.max(0.3, Math.min(0.95, options.quality ?? 0.78));

  const srcWidth = sourceCanvas.width;
  const srcHeight = sourceCanvas.height;
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error("O quadro capturado está vazio e não pode ser comprimido.");
  }

  const scale = Math.min(1, maxDimension / Math.max(srcWidth, srcHeight));
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  let workingCanvas = sourceCanvas;
  if (targetWidth !== srcWidth || targetHeight !== srcHeight) {
    workingCanvas = document.createElement("canvas");
    workingCanvas.width = targetWidth;
    workingCanvas.height = targetHeight;
    const ctx = workingCanvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para comprimir a foto da capa.");
    }
    ctx.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
  }

  let dataUrl = workingCanvas.toDataURL("image/jpeg", quality);
  let bytes = estimateDataUrlBytes(dataUrl);

  // Reduz qualidade gradualmente para caber no limite de trafego leve do relay WS
  while (bytes > maxBytes && quality > 0.36) {
    quality = Math.max(0.32, Number((quality - 0.12).toFixed(2)));
    dataUrl = workingCanvas.toDataURL("image/jpeg", quality);
    bytes = estimateDataUrlBytes(dataUrl);
  }

  return {
    payload: {
      image_url: dataUrl,
      width: targetWidth,
      height: targetHeight,
    },
    estimatedBytes: bytes,
  };
}

/**
 * Captura o quadro atual de um elemento <video> e devolve um PhotoPayload JPEG comprimido.
 */
export function compressVideoFrameToPhotoPayload(
  video: HTMLVideoElement,
  options: CoverCompressionOptions = {},
): CompressedPhotoResult {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    throw new Error("A câmera ainda não forneceu um quadro válido para captura.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Contexto 2D indisponível para capturar o quadro da câmera.");
  }
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return compressCanvasToPhotoPayload(canvas, options);
}

/**
 * Comprime um Blob/File de imagem em PhotoPayload JPEG pronto para transmissao.
 */
export async function compressBlobToPhotoPayload(
  blob: Blob,
  options: CoverCompressionOptions = {},
): Promise<CompressedPhotoResult> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para processar a imagem selecionada.");
    }
    ctx.drawImage(bitmap, 0, 0);
    return compressCanvasToPhotoPayload(canvas, options);
  } finally {
    bitmap.close();
  }
}

/**
 * Cliente WebRTC P2P completo com negociacao SDP/ICE, streaming opcional de MediaStream,
 * DataChannel com fragmentacao segura e fallback automatico para relay WebSocket.
 */
export class MarcRtcPeer {
  private readonly options: MarcRtcPeerOptions;
  private readonly initiatorRole: PeerRole;
  private readonly iceServers: RTCIceServer[];
  private readonly peerConnectionFactory: PeerConnectionFactory;
  private readonly signaling: SignalingClient;
  private readonly fallback: IceFallbackController;

  private pc: RtcPeerConnectionLike | null = null;
  private dataChannel: RtcDataChannelLike | null = null;
  private localStream: MediaStream | null = null;
  private readonly attachedSenders: RtcSenderLike[] = [];
  private readonly pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly chunkAssemblies = new Map<string, ChunkAssembly>();
  private hasStartedOffer = false;
  private isMakingOffer = false;
  private isDisposed = false;
  private chunkCounter = 0;

  constructor(options: MarcRtcPeerOptions) {
    this.options = options;
    this.initiatorRole = options.initiatorRole ?? "mobile";
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.peerConnectionFactory =
      options.peerConnectionFactory ?? defaultPeerConnectionFactory;

    this.fallback = new IceFallbackController({
      timeoutMs: options.iceTimeoutMs ?? DEFAULT_ICE_TIMEOUT_MS,
      disconnectGraceMs: options.iceDisconnectGraceMs,
      onModeChange: (snapshot) => {
        this.options.onTransportChange?.(snapshot);
      },
      onFallbackTriggered: () => {
        // Arquitetura Secao 8: no modo relay WS nao trafega streaming de video,
        // apenas ISBN validado e foto comprimida da capa.
        this.detachTracksFromPeerConnection();
      },
    });

    this.signaling = new SignalingClient({
      signalingUrl: options.signalingUrl,
      sessionId: options.sessionId,
      role: options.role,
      autoReconnect: options.autoReconnectSignaling ?? true,
      webSocketFactory: options.webSocketFactory,
      onStateChange: (state, detail) => {
        this.options.onSignalingStateChange?.(state, detail);
      },
      onMessage: (message) => {
        void this.handleSignalingMessage(message);
      },
      onError: (err) => {
        this.options.onError?.(err);
      },
    });
  }

  public getSessionId(): string {
    return this.signaling.getSessionId();
  }

  public getRole(): PeerRole {
    return this.signaling.getRole();
  }

  public getTransportMode(): TransportMode {
    return this.fallback.getSnapshot().mode;
  }

  public getTransportSnapshot(): IceFallbackSnapshot {
    return this.fallback.getSnapshot();
  }

  public getSignalingState(): SignalingConnectionState {
    return this.signaling.getState();
  }

  public isDataChannelOpen(): boolean {
    return this.dataChannel !== null && this.dataChannel.readyState === "open";
  }

  /**
   * Conecta ao servidor de sinalizacao e prepara o peer WebRTC.
   */
  public connect(): void {
    this.isDisposed = false;
    this.hasStartedOffer = false;
    this.ensurePeerConnection();
    this.signaling.connect();
  }

  /**
   * Inicia explicitamente a negociacao SDP enviando uma oferta ao par remoto.
   */
  public async startOffer(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    const pc = this.ensurePeerConnection();
    if (!pc) {
      return;
    }

    if (!this.dataChannel) {
      const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, {
        ordered: true,
      });
      this.bindDataChannel(channel);
    }

    if (this.isMakingOffer) {
      return;
    }

    this.isMakingOffer = true;
    this.hasStartedOffer = true;
    this.fallback.startNegotiation();

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.signaling.sendOffer(offer);
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao gerar oferta WebRTC (SDP).");
      this.options.onError?.(error);
      this.fallback.forceFallback("ice-failed", error.message);
    } finally {
      this.isMakingOffer = false;
    }
  }

  /**
   * Anexa um MediaStream local (ex.: camera traseira) para streaming de baixa latencia em P2P.
   * No modo relay WS, o video nao e enviado ao servidor.
   */
  public attachLocalStream(stream: MediaStream): void {
    this.localStream = stream;
    if (!this.pc || this.getTransportMode() === "ws-relay") {
      return;
    }
    this.attachStreamTracksToPeerConnection(this.pc, stream);
  }

  /**
   * Remove as faixas locais da conexao P2P sem interromper a camera local.
   */
  public detachLocalStream(): void {
    this.localStream = null;
    this.detachTracksFromPeerConnection();
  }

  /**
   * Forca imediatamente a operacao via relay WebSocket (sem video).
   */
  public forceWebSocketRelay(reason?: string): void {
    this.fallback.forceFallback("manual", reason);
  }

  /**
   * Envia um ISBN validado para o par remoto.
   * Prioriza o DataChannel P2P aberto; cai automaticamente para relay WebSocket caso contrario.
   */
  public sendIsbn(payload: IsbnPayload): DeliveryReceipt {
    const message: SignalingMessage = {
      type: "isbn",
      session_id: this.getSessionId(),
      payload,
    };

    if (this.canSendViaP2P()) {
      const bytes = this.sendOverDataChannel(message);
      return {
        deliveredVia: "p2p",
        bytes,
        timestamp: Date.now(),
      };
    }

    const serialized = JSON.stringify(message);
    const queued = this.signaling.sendIsbn(payload);
    if (!queued) {
      throw new Error(
        "Não foi possível enviar o ISBN: conexão com o servidor de sinalização está fechada.",
      );
    }

    return {
      deliveredVia: "ws-relay",
      bytes: estimateUtf8Bytes(serialized),
      timestamp: Date.now(),
    };
  }

  /**
   * Envia a foto comprimida da capa para o par remoto.
   * Prioriza o DataChannel P2P (com fragmentacao segura) e usa relay WebSocket no fallback.
   */
  public sendPhoto(payload: PhotoPayload): DeliveryReceipt {
    const message: SignalingMessage = {
      type: "photo",
      session_id: this.getSessionId(),
      payload,
    };

    if (this.canSendViaP2P()) {
      const bytes = this.sendOverDataChannel(message);
      return {
        deliveredVia: "p2p",
        bytes,
        timestamp: Date.now(),
      };
    }

    const serialized = JSON.stringify(message);
    const queued = this.signaling.sendPhoto(payload);
    if (!queued) {
      throw new Error(
        "Não foi possível enviar a foto da capa: conexão com o servidor de sinalização está fechada.",
      );
    }

    return {
      deliveredVia: "ws-relay",
      bytes: estimateUtf8Bytes(serialized),
      timestamp: Date.now(),
    };
  }

  /**
   * Encerra a RTCPeerConnection, DataChannel, temporizadores ICE e WebSocket.
   */
  public close(): void {
    this.isDisposed = true;
    this.fallback.dispose();
    this.fallback.reset();
    this.chunkAssemblies.clear();
    this.pendingRemoteCandidates.length = 0;

    if (this.dataChannel) {
      const dc = this.dataChannel;
      this.dataChannel = null;
      dc.onopen = null;
      dc.onclose = null;
      dc.onerror = null;
      dc.onmessage = null;
      try {
        dc.close();
      } catch {
        // Ignora erro caso o canal ja esteja fechado
      }
    }

    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.ontrack = null;
      try {
        pc.close();
      } catch {
        // Ignora erro caso o peer ja esteja fechado
      }
    }

    this.attachedSenders.length = 0;
    this.signaling.disconnect();
  }

  private canSendViaP2P(): boolean {
    return (
      this.getTransportMode() === "p2p" &&
      this.dataChannel !== null &&
      this.dataChannel.readyState === "open"
    );
  }

  private ensurePeerConnection(): RtcPeerConnectionLike | null {
    if (this.pc) {
      return this.pc;
    }

    let pc: RtcPeerConnectionLike;
    try {
      pc = this.peerConnectionFactory({ iceServers: this.iceServers });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "WebRTC indisponível neste dispositivo.";
      this.fallback.forceFallback("webrtc-unavailable", msg);
      return null;
    }

    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        return;
      }
      const candidateInit: RTCIceCandidateInit =
        typeof (event.candidate as RTCIceCandidate).toJSON === "function"
          ? (event.candidate as RTCIceCandidate).toJSON()
          : (event.candidate as RTCIceCandidateInit);

      this.signaling.sendIceCandidate(candidateInit);
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) {
        return;
      }
      this.fallback.notifyIceConnectionState(pc.iceConnectionState);
    };

    pc.ondatachannel = (event) => {
      if (this.pc !== pc) {
        return;
      }
      this.bindDataChannel(event.channel);
    };

    pc.ontrack = (event) => {
      if (this.pc !== pc) {
        return;
      }
      if (event.streams && event.streams.length > 0) {
        this.options.onRemoteStream?.(event.streams[0]);
      } else if (event.track && typeof MediaStream !== "undefined") {
        this.options.onRemoteStream?.(new MediaStream([event.track]));
      }
    };

    if (this.localStream && this.getTransportMode() !== "ws-relay") {
      this.attachStreamTracksToPeerConnection(pc, this.localStream);
    }

    return pc;
  }

  private attachStreamTracksToPeerConnection(
    pc: RtcPeerConnectionLike,
    stream: MediaStream,
  ): void {
    if (typeof pc.addTrack !== "function") {
      return;
    }
    this.detachTracksFromPeerConnection();

    for (const track of stream.getTracks()) {
      const sender = pc.addTrack(track, stream);
      this.attachedSenders.push(sender);
    }
  }

  private detachTracksFromPeerConnection(): void {
    if (!this.pc || typeof this.pc.removeTrack !== "function") {
      this.attachedSenders.length = 0;
      return;
    }
    for (const sender of this.attachedSenders) {
      try {
        this.pc.removeTrack(sender);
      } catch {
        // Ignora se a conexao ja estiver fechada
      }
    }
    this.attachedSenders.length = 0;
  }

  private bindDataChannel(channel: RtcDataChannelLike): void {
    this.dataChannel = channel;

    channel.onopen = () => {
      if (this.dataChannel !== channel) {
        return;
      }
      this.fallback.notifyDataChannelState("open");
    };

    channel.onclose = () => {
      if (this.dataChannel !== channel) {
        return;
      }
      this.fallback.notifyDataChannelState("closed");
    };

    channel.onerror = () => {
      if (this.dataChannel !== channel) {
        return;
      }
      this.options.onError?.(
        new Error("Erro no canal de dados WebRTC (RTCDataChannel)."),
      );
    };

    channel.onmessage = (event) => {
      if (this.dataChannel !== channel) {
        return;
      }
      this.handleDataChannelPayload(event.data);
    };

    if (channel.readyState === "open") {
      this.fallback.notifyDataChannelState("open");
    }
  }

  private sendOverDataChannel(message: SignalingMessage): number {
    if (!this.dataChannel || this.dataChannel.readyState !== "open") {
      throw new Error("Canal de dados WebRTC não está aberto.");
    }

    const serialized = JSON.stringify(message);
    const totalBytes = estimateUtf8Bytes(serialized);

    if (serialized.length <= DATA_CHANNEL_CHUNK_SIZE) {
      this.dataChannel.send(serialized);
      return totalBytes;
    }

    // Fragmenta mensagens maiores (ex.: foto comprimida da capa) para respeitar limites SCTP
    this.chunkCounter += 1;
    const chunkId = `${this.getRole()}-${Date.now()}-${this.chunkCounter}`;
    const total = Math.ceil(serialized.length / DATA_CHANNEL_CHUNK_SIZE);

    for (let index = 0; index < total; index += 1) {
      const start = index * DATA_CHANNEL_CHUNK_SIZE;
      const slice = serialized.slice(start, start + DATA_CHANNEL_CHUNK_SIZE);
      const envelope: ChunkEnvelope = {
        __marc_chunk__: 1,
        id: chunkId,
        index,
        total,
        data: slice,
      };
      this.dataChannel.send(JSON.stringify(envelope));
    }

    return totalBytes;
  }

  private handleDataChannelPayload(raw: unknown): void {
    if (typeof raw !== "string") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.options.onError?.(
        new Error("Mensagem inválida recebida pelo canal de dados WebRTC."),
      );
      return;
    }

    if (isChunkEnvelope(parsed)) {
      const assembled = this.collectChunk(parsed);
      if (!assembled) {
        return;
      }
      try {
        parsed = JSON.parse(assembled);
      } catch {
        this.options.onError?.(
          new Error("Falha ao remontar mensagem fragmentada recebida via P2P."),
        );
        return;
      }
    }

    if (!parsed || typeof parsed !== "object") {
      return;
    }

    const msg = parsed as Partial<SignalingMessage>;
    if (msg.type === "isbn" && isIsbnPayload(msg.payload)) {
      this.options.onIsbnReceived?.(msg.payload, "p2p");
    } else if (msg.type === "photo" && isPhotoPayload(msg.payload)) {
      this.options.onPhotoReceived?.(msg.payload, "p2p");
    }
  }

  private collectChunk(chunk: ChunkEnvelope): string | null {
    if (chunk.total <= 0 || chunk.index < 0 || chunk.index >= chunk.total) {
      return null;
    }

    // Limpa montagens antigas incompletas (> 30s) para evitar vazamento de memoria
    const now = Date.now();
    for (const [id, entry] of this.chunkAssemblies.entries()) {
      if (now - entry.createdAt > 30_000) {
        this.chunkAssemblies.delete(id);
      }
    }

    let assembly = this.chunkAssemblies.get(chunk.id);
    if (!assembly) {
      assembly = {
        total: chunk.total,
        received: 0,
        parts: new Array<string>(chunk.total),
        createdAt: now,
      };
      this.chunkAssemblies.set(chunk.id, assembly);
    }

    if (assembly.parts[chunk.index] === undefined) {
      assembly.parts[chunk.index] = chunk.data;
      assembly.received += 1;
    }

    if (assembly.received < assembly.total) {
      return null;
    }

    this.chunkAssemblies.delete(chunk.id);
    return assembly.parts.join("");
  }

  private async handleSignalingMessage(message: SignalingMessage): Promise<void> {
    if (this.isDisposed) {
      return;
    }

    switch (message.type) {
      case "joined": {
        this.options.onPeerJoined?.(message.payload);
        if (this.shouldAutoInitiateOffer(message.payload)) {
          await this.startOffer();
        }
        return;
      }

      case "offer": {
        await this.handleRemoteOffer(message.payload);
        return;
      }

      case "answer": {
        await this.handleRemoteAnswer(message.payload);
        return;
      }

      case "ice-candidate": {
        await this.handleRemoteIceCandidate(message.payload);
        return;
      }

      case "isbn": {
        if (isIsbnPayload(message.payload)) {
          this.options.onIsbnReceived?.(message.payload, "ws-relay");
        }
        return;
      }

      case "photo": {
        if (isPhotoPayload(message.payload)) {
          this.options.onPhotoReceived?.(message.payload, "ws-relay");
        }
        return;
      }

      default:
        return;
    }
  }

  private shouldAutoInitiateOffer(joinedPayload: unknown): boolean {
    if (this.getRole() !== this.initiatorRole) {
      return false;
    }
    if (this.getTransportMode() === "p2p") {
      return false;
    }

    // Se o servidor informa lista ou contagem de pares e ambos estao presentes,
    // permite renegociar caso o segundo par tenha acabado de entrar.
    if (joinedPayload && typeof joinedPayload === "object") {
      const rec = joinedPayload as Record<string, unknown>;
      if (typeof rec.peer_count === "number" && rec.peer_count >= 2) {
        return !this.hasStartedOffer || this.getTransportMode() === "disconnected";
      }
      if (Array.isArray(rec.peers) && rec.peers.length >= 2) {
        return !this.hasStartedOffer || this.getTransportMode() === "disconnected";
      }
      if (typeof rec.role === "string" && rec.role !== this.getRole()) {
        return true;
      }
    }

    return !this.hasStartedOffer;
  }

  private async handleRemoteOffer(rawPayload: unknown): Promise<void> {
    const offer = normalizeSdpPayload(rawPayload);
    if (!offer) {
      this.options.onError?.(new Error("Oferta SDP recebida em formato inválido."));
      return;
    }

    const pc = this.ensurePeerConnection();
    if (!pc) {
      return;
    }

    // Resolucao de colisao (glare): o papel nao-iniciador e considerado "polite"
    const isPolite = this.getRole() !== this.initiatorRole;
    const offerCollision =
      this.isMakingOffer || pc.signalingState !== "stable";

    if (offerCollision && !isPolite) {
      return;
    }

    this.fallback.startNegotiation();

    try {
      await pc.setRemoteDescription(offer);
      await this.flushPendingIceCandidates(pc);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.signaling.sendAnswer(answer);
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao responder à oferta WebRTC (SDP).");
      this.options.onError?.(error);
      this.fallback.forceFallback("ice-failed", error.message);
    }
  }

  private async handleRemoteAnswer(rawPayload: unknown): Promise<void> {
    const answer = normalizeSdpPayload(rawPayload);
    if (!answer) {
      this.options.onError?.(new Error("Resposta SDP recebida em formato inválido."));
      return;
    }

    const pc = this.pc;
    if (!pc) {
      return;
    }

    try {
      await pc.setRemoteDescription(answer);
      await this.flushPendingIceCandidates(pc);
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao aplicar resposta SDP remota.");
      this.options.onError?.(error);
      this.fallback.forceFallback("ice-failed", error.message);
    }
  }

  private async handleRemoteIceCandidate(rawPayload: unknown): Promise<void> {
    const candidate = normalizeIcePayload(rawPayload);
    if (!candidate) {
      return;
    }

    const pc = this.ensurePeerConnection();
    if (!pc) {
      return;
    }

    if (!pc.remoteDescription) {
      this.pendingRemoteCandidates.push(candidate);
      return;
    }

    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error("Falha ao adicionar candidato ICE remoto.");
      this.options.onError?.(error);
    }
  }

  private async flushPendingIceCandidates(
    pc: RtcPeerConnectionLike,
  ): Promise<void> {
    while (this.pendingRemoteCandidates.length > 0) {
      const candidate = this.pendingRemoteCandidates.shift();
      if (candidate) {
        await pc.addIceCandidate(candidate);
      }
    }
  }
}
