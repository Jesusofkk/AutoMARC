// Validação e sanitização das mensagens de sinalização WebRTC e relay WebSocket.
// Reutiliza integralmente os contratos definidos em packages/rtc-barcode/src/types.ts.

import type {
  IsbnPayload,
  JoinPayload,
  PhotoPayload,
  SignalingMessage,
  SignalingMessageType,
} from "../../../packages/rtc-barcode/src/types";

export type PeerRole = JoinPayload["role"];

export type ClientSignalingMessageType = Exclude<
  SignalingMessageType,
  "joined" | "error"
>;

export type SignalingErrorCode =
  | "INVALID_JSON"
  | "INVALID_MESSAGE"
  | "UNKNOWN_TYPE"
  | "BINARY_NOT_ALLOWED"
  | "PAYLOAD_TOO_LARGE"
  | "FORBIDDEN_SECRET"
  | "SESSION_MISMATCH"
  | "INVALID_ROLE"
  | "NOT_JOINED"
  | "INVALID_SDP"
  | "INVALID_ICE"
  | "INVALID_ISBN"
  | "INVALID_PHOTO"
  | "RATE_LIMIT_EXCEEDED"
  | "PEER_NOT_CONNECTED";

export interface SignalingErrorPayload {
  code: SignalingErrorCode;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: SignalingErrorCode; error: string };

// Constantes de operação e limites de segurança
export const DEFAULT_ICE_TIMEOUT_MS = 5_000;
export const DEFAULT_ROOM_TTL_MS = 30 * 60 * 1_000;
export const MAX_SIGNALING_MESSAGE_BYTES = 64 * 1024;
export const MAX_PHOTO_MESSAGE_BYTES = 512 * 1024;
export const MAX_PHOTO_DIMENSION = 4_096;
export const MAX_BUFFERED_SIGNALS = 32;
export const PHOTO_RATE_LIMIT_MAX = 5;
export const PHOTO_RATE_LIMIT_WINDOW_MS = 2_000;

const SESSION_ID_REGEX = /^[A-Za-z0-9_-]{4,64}$/;
const ALLOWED_PHOTO_DATA_URI_REGEX =
  /^data:image\/(jpeg|jpg|webp|png);base64,[A-Za-z0-9+/=]+$/;

const CLIENT_ALLOWED_TYPES: ReadonlySet<string> = new Set<ClientSignalingMessageType>([
  "join",
  "offer",
  "answer",
  "ice-candidate",
  "isbn",
  "photo",
]);

// Chaves proibidas (Seção 8: chaves VLM e tokens locais nunca trafegam pelo worker)
const FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  "apikey",
  "vlmkey",
  "vlmconfig",
  "openaiapikey",
  "geminiapikey",
  "openrouterapikey",
  "groqapikey",
  "authorization",
  "xlocaltoken",
  "localtoken",
  "secrettoken",
  "accesstoken",
  "refreshtoken",
  "privatekey",
  "bearer",
]);

// Padrões conhecidos de credenciais/chaves de provedores VLM e headers Bearer
const FORBIDDEN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgsk_[A-Za-z0-9]{16,}\b/,
  /^\s*Bearer\s+\S+/i,
];

const textEncoder = new TextEncoder();

export function byteLengthUtf8(input: string): number {
  return textEncoder.encode(input).byteLength;
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_REGEX.test(value);
}

/**
 * Gera um identificador de sessão criptograficamente seguro em base64url (22 caracteres).
 */
export function generateSessionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function isPeerRole(value: unknown): value is PeerRole {
  return value === "desktop" || value === "mobile";
}

function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, "");
}

function isStaticImageDataUri(value: string): boolean {
  return (
    value.startsWith("data:image/jpeg;base64,") ||
    value.startsWith("data:image/jpg;base64,") ||
    value.startsWith("data:image/webp;base64,") ||
    value.startsWith("data:image/png;base64,")
  );
}

/**
 * Detecta chaves VLM, tokens locais ou cabeçalhos de autorização em payloads arbitrários.
 */
export function containsForbiddenSecret(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) {
    return false;
  }

  if (typeof value === "string") {
    // Evita falsos positivos sobre dados base64 legítimos de imagens estáticas
    if (isStaticImageDataUri(value)) {
      return false;
    }
    return FORBIDDEN_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsForbiddenSecret(item, depth + 1));
  }

  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(normalizeKeyName(key))) {
        return true;
      }
      if (containsForbiddenSecret(nested, depth + 1)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Verifica se headers ou query string de uma requisição HTTP contêm segredos proibidos.
 */
export function requestContainsForbiddenSecret(request: Request, url: URL): boolean {
  const forbiddenHeaders = [
    "authorization",
    "x-local-token",
    "x-api-key",
    "x-vlm-key",
    "x-gemini-api-key",
    "x-openai-api-key",
  ];
  for (const headerName of forbiddenHeaders) {
    const value = request.headers.get(headerName);
    if (value !== null && value.trim().length > 0) {
      return true;
    }
  }

  for (const [key, value] of url.searchParams.entries()) {
    if (FORBIDDEN_SECRET_KEYS.has(normalizeKeyName(key))) {
      return true;
    }
    if (containsForbiddenSecret(value)) {
      return true;
    }
  }

  return false;
}

/**
 * Normaliza entrada textual de ISBN removendo prefixo opcional, hífens e espaços.
 */
export function stripIsbn(raw: string): string {
  return raw
    .trim()
    .replace(/^isbn(?:-?(?:10|13))?[:\s]*/i, "")
    .replace(/[-\s]/g, "")
    .toUpperCase();
}

export function isValidIsbn10(raw: string): boolean {
  const clean = stripIsbn(raw);
  if (!/^\d{9}[\dX]$/.test(clean)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const char = clean[i];
    const digit = char === "X" ? 10 : Number(char);
    sum += digit * (10 - i);
  }
  return sum % 11 === 0;
}

export function isValidIsbn13(raw: string): boolean {
  const clean = stripIsbn(raw);
  if (!/^(?:978|979)\d{10}$/.test(clean)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const weight = i % 2 === 0 ? 1 : 3;
    sum += Number(clean[i]) * weight;
  }
  const expectedCheck = (10 - (sum % 10)) % 10;
  return expectedCheck === Number(clean[12]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateJoinPayload(
  payload: unknown,
  roomSessionId: string,
): ValidationResult<JoinPayload> {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: "INVALID_ROLE",
      error: "Payload de entrada (join) inválido: esperado objeto com session_id e role.",
    };
  }

  const role = payload.role;
  if (!isPeerRole(role)) {
    return {
      ok: false,
      code: "INVALID_ROLE",
      error: "Papel (role) inválido. Utilize 'desktop' ou 'mobile'.",
    };
  }

  const payloadSessionId =
    typeof payload.session_id === "string" && payload.session_id.length > 0
      ? payload.session_id
      : roomSessionId;

  if (payloadSessionId !== roomSessionId) {
    return {
      ok: false,
      code: "SESSION_MISMATCH",
      error: "O session_id informado no payload não corresponde à sala conectada.",
    };
  }

  return {
    ok: true,
    value: {
      session_id: payloadSessionId,
      role,
    },
  };
}

export function validateSdpPayload(
  expectedType: "offer" | "answer",
  payload: unknown,
): ValidationResult<Record<string, unknown>> {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: "INVALID_SDP",
      error: `Payload SDP (${expectedType}) inválido: esperado objeto com campo sdp.`,
    };
  }

  const sdp = payload.sdp;
  if (typeof sdp !== "string" || sdp.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_SDP",
      error: `Payload SDP (${expectedType}) deve conter uma string 'sdp' não vazia.`,
    };
  }

  if (payload.type !== undefined && payload.type !== expectedType) {
    return {
      ok: false,
      code: "INVALID_SDP",
      error: `Tipo interno do SDP divergente: esperado '${expectedType}'.`,
    };
  }

  return { ok: true, value: payload };
}

export function validateIceCandidatePayload(
  payload: unknown,
): ValidationResult<unknown> {
  // Permite null para sinalização explícita de fim de candidatos ICE
  if (payload === null) {
    return { ok: true, value: null };
  }

  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: "INVALID_ICE",
      error: "Candidato ICE inválido: esperado objeto RTCIceCandidateInit ou null.",
    };
  }

  if (
    payload.candidate !== undefined &&
    payload.candidate !== null &&
    typeof payload.candidate !== "string"
  ) {
    return {
      ok: false,
      code: "INVALID_ICE",
      error: "Campo 'candidate' do candidato ICE deve ser string ou null.",
    };
  }

  if (
    payload.sdpMid !== undefined &&
    payload.sdpMid !== null &&
    typeof payload.sdpMid !== "string"
  ) {
    return {
      ok: false,
      code: "INVALID_ICE",
      error: "Campo 'sdpMid' do candidato ICE deve ser string ou null.",
    };
  }

  if (
    payload.sdpMLineIndex !== undefined &&
    payload.sdpMLineIndex !== null &&
    (typeof payload.sdpMLineIndex !== "number" ||
      !Number.isInteger(payload.sdpMLineIndex) ||
      payload.sdpMLineIndex < 0)
  ) {
    return {
      ok: false,
      code: "INVALID_ICE",
      error: "Campo 'sdpMLineIndex' do candidato ICE deve ser inteiro não negativo ou null.",
    };
  }

  return { ok: true, value: payload };
}

export function validateIsbnPayload(payload: unknown): ValidationResult<IsbnPayload> {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: "INVALID_ISBN",
      error: "Payload de ISBN inválido: esperado objeto com campo 'isbn'.",
    };
  }

  const rawIsbn = payload.isbn;
  if (typeof rawIsbn !== "string" || rawIsbn.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_ISBN",
      error: "Campo 'isbn' é obrigatório e deve ser uma string não vazia.",
    };
  }

  const validMain = isValidIsbn13(rawIsbn) || isValidIsbn10(rawIsbn);
  if (!validMain) {
    return {
      ok: false,
      code: "INVALID_ISBN",
      error:
        "ISBN inválido ou não pertence a livro (exigido ISBN-10 ou ISBN-13 978/979 com dígito verificador válido).",
    };
  }

  let normalizedIsbn10: string | undefined;
  if (payload.normalized_isbn10 !== undefined) {
    if (
      typeof payload.normalized_isbn10 !== "string" ||
      !isValidIsbn10(payload.normalized_isbn10)
    ) {
      return {
        ok: false,
        code: "INVALID_ISBN",
        error: "Campo 'normalized_isbn10' contém um ISBN-10 inválido.",
      };
    }
    normalizedIsbn10 = stripIsbn(payload.normalized_isbn10);
  }

  let normalizedIsbn13: string | undefined;
  if (payload.normalized_isbn13 !== undefined) {
    if (
      typeof payload.normalized_isbn13 !== "string" ||
      !isValidIsbn13(payload.normalized_isbn13)
    ) {
      return {
        ok: false,
        code: "INVALID_ISBN",
        error: "Campo 'normalized_isbn13' contém um ISBN-13 inválido.",
      };
    }
    normalizedIsbn13 = stripIsbn(payload.normalized_isbn13);
  }

  const result: IsbnPayload = {
    isbn: rawIsbn.trim(),
    ...(normalizedIsbn10 !== undefined ? { normalized_isbn10: normalizedIsbn10 } : {}),
    ...(normalizedIsbn13 !== undefined ? { normalized_isbn13: normalizedIsbn13 } : {}),
  };

  return { ok: true, value: result };
}

export function validatePhotoPayload(payload: unknown): ValidationResult<PhotoPayload> {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: "INVALID_PHOTO",
      error: "Payload de foto inválido: esperado objeto com image_url, width e height.",
    };
  }

  const { image_url, width, height } = payload;

  if (typeof image_url !== "string" || image_url.length === 0) {
    return {
      ok: false,
      code: "INVALID_PHOTO",
      error: "Campo 'image_url' é obrigatório para envio da foto comprimida da capa.",
    };
  }

  if (image_url.startsWith("data:video/")) {
    return {
      ok: false,
      code: "INVALID_PHOTO",
      error:
        "Streaming ou envio de vídeo não é permitido no relay WebSocket; envie apenas foto estática comprimida (JPEG/WebP/PNG).",
    };
  }

  if (!ALLOWED_PHOTO_DATA_URI_REGEX.test(image_url)) {
    return {
      ok: false,
      code: "INVALID_PHOTO",
      error:
        "Formato de imagem não suportado no relay WebSocket. Use data URI base64 em JPEG, WebP ou PNG.",
    };
  }

  if (
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < 1 ||
    width > MAX_PHOTO_DIMENSION ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 1 ||
    height > MAX_PHOTO_DIMENSION
  ) {
    return {
      ok: false,
      code: "INVALID_PHOTO",
      error: `Dimensões da foto inválidas: width e height devem ser inteiros entre 1 e ${MAX_PHOTO_DIMENSION}.`,
    };
  }

  return {
    ok: true,
    value: {
      image_url,
      width,
      height,
    },
  };
}

export function createErrorMessage(
  sessionId: string,
  code: SignalingErrorCode,
  message: string,
): SignalingMessage {
  const payload: SignalingErrorPayload = { code, message };
  return {
    type: "error",
    session_id: sessionId,
    payload,
  };
}

/**
 * Faz o parse e validação completa de uma mensagem recebida via WebSocket.
 */
export function parseAndValidateClientMessage(
  rawData: string | ArrayBuffer,
  roomSessionId: string,
): ValidationResult<SignalingMessage> {
  if (typeof rawData !== "string") {
    return {
      ok: false,
      code: "BINARY_NOT_ALLOWED",
      error:
        "Streaming binário ou de vídeo não é permitido no relay WebSocket. Envie apenas JSON com sinalização, ISBN validado ou foto comprimida da capa.",
    };
  }

  const sizeBytes = byteLengthUtf8(rawData);
  if (sizeBytes > MAX_PHOTO_MESSAGE_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      error: `Mensagem excede o limite máximo de ${MAX_PHOTO_MESSAGE_BYTES} bytes do relay WebSocket.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      error: "Mensagem WebSocket não é um JSON válido.",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      error: "Mensagem de sinalização deve ser um objeto JSON.",
    };
  }

  const rawType = parsed.type;
  if (typeof rawType !== "string" || !CLIENT_ALLOWED_TYPES.has(rawType)) {
    return {
      ok: false,
      code: "UNKNOWN_TYPE",
      error:
        "Tipo de mensagem não permitido. Use apenas: join, offer, answer, ice-candidate, isbn ou photo.",
    };
  }

  const type = rawType as ClientSignalingMessageType;

  if (type !== "photo" && sizeBytes > MAX_SIGNALING_MESSAGE_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      error: `Mensagem do tipo '${type}' excede o limite máximo de ${MAX_SIGNALING_MESSAGE_BYTES} bytes.`,
    };
  }

  if (containsForbiddenSecret(parsed)) {
    return {
      ok: false,
      code: "FORBIDDEN_SECRET",
      error:
        "Chaves de API, segredos VLM e tokens locais não podem trafegar pelo servidor de sinalização.",
    };
  }

  const rawSessionId = parsed.session_id;
  if (rawSessionId !== undefined && rawSessionId !== roomSessionId) {
    return {
      ok: false,
      code: "SESSION_MISMATCH",
      error: "O session_id da mensagem não corresponde à sala atual.",
    };
  }

  const rawTo = parsed.to;
  if (rawTo !== undefined && (typeof rawTo !== "string" || rawTo.trim().length === 0)) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      error: "Campo opcional 'to' deve ser uma string não vazia quando informado.",
    };
  }

  const payload = parsed.payload;

  switch (type) {
    case "join": {
      const checked = validateJoinPayload(payload, roomSessionId);
      if (!checked.ok) return checked;
      return {
        ok: true,
        value: {
          type,
          session_id: roomSessionId,
          payload: checked.value,
          ...(rawTo !== undefined ? { to: rawTo } : {}),
        },
      };
    }

    case "offer":
    case "answer": {
      const checked = validateSdpPayload(type, payload);
      if (!checked.ok) return checked;
      return {
        ok: true,
        value: {
          type,
          session_id: roomSessionId,
          payload: checked.value,
          ...(rawTo !== undefined ? { to: rawTo } : {}),
        },
      };
    }

    case "ice-candidate": {
      const checked = validateIceCandidatePayload(payload);
      if (!checked.ok) return checked;
      return {
        ok: true,
        value: {
          type,
          session_id: roomSessionId,
          payload: checked.value,
          ...(rawTo !== undefined ? { to: rawTo } : {}),
        },
      };
    }

    case "isbn": {
      const checked = validateIsbnPayload(payload);
      if (!checked.ok) return checked;
      return {
        ok: true,
        value: {
          type,
          session_id: roomSessionId,
          payload: checked.value,
          ...(rawTo !== undefined ? { to: rawTo } : {}),
        },
      };
    }

    case "photo": {
      const checked = validatePhotoPayload(payload);
      if (!checked.ok) return checked;
      return {
        ok: true,
        value: {
          type,
          session_id: roomSessionId,
          payload: checked.value,
          ...(rawTo !== undefined ? { to: rawTo } : {}),
        },
      };
    }
  }
}
