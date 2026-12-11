// Exportacoes publicas do submodulo WebRTC P2P, sinalizacao, fallback ICE e pareamento QR.

export {
  DEFAULT_GITHUB_PAGES_URL,
  SESSION_ID_PATTERN,
  sanitizeSessionId,
  isValidSessionId,
  validateSessionId,
  generateSessionId,
  normalizeSignalingUrl,
  buildPairingUrl,
  parsePairingInput,
  extractPairingFromLocation,
  type SessionIdValidationResult,
  type BuildPairingUrlOptions,
  type ParsedPairingInfo,
  type LocationLike,
} from "./qr-pairing";

export {
  DEFAULT_SIGNALING_URL,
  buildSignalingWebSocketUrl,
  SignalingClient,
  type PeerRole,
  type SignalingConnectionState,
  type WebSocketLike,
  type WebSocketFactory,
  type SignalingClientOptions,
} from "./signaling-client";

export {
  DEFAULT_ICE_TIMEOUT_MS,
  DEFAULT_ICE_DISCONNECT_GRACE_MS,
  DEFAULT_ICE_SERVERS,
  classifyIceState,
  IceFallbackController,
  type TransportMode,
  type FallbackReason,
  type IceFallbackSnapshot,
  type IceFallbackOptions,
} from "./ice-fallback";

export {
  DATA_CHANNEL_LABEL,
  compressCanvasToPhotoPayload,
  compressVideoFrameToPhotoPayload,
  compressBlobToPhotoPayload,
  MarcRtcPeer,
  type RtcDataChannelLike,
  type RtcSenderLike,
  type RtcPeerConnectionLike,
  type PeerConnectionFactory,
  type DeliveryReceipt,
  type MarcRtcPeerOptions,
  type CoverCompressionOptions,
  type CompressedPhotoResult,
} from "./peer-connection";

export type {
  SignalingMessage,
  SignalingMessageType,
  JoinPayload,
  IsbnPayload,
  PhotoPayload,
} from "../types";
