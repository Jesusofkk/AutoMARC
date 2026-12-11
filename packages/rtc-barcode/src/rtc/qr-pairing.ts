// Utilitarios de pareamento via QR Code e URL para sessao celular <-> desktop.
// Gera, valida e extrai session_id e URL opcional de sinalizacao sem expor segredos.

export const DEFAULT_GITHUB_PAGES_URL =
  "https://marc-scanner.github.io/marc-scanner/";

/** Padrao seguro para session_id (compativel com URL e nomes de sala Durable Object). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;

/** Alfabeto sem caracteres visualmente ambiguos (0/O, 1/I/l) para digitacao manual. */
const SESSION_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export interface SessionIdValidationResult {
  valid: boolean;
  sessionId: string | null;
  error: string | null;
}

export interface BuildPairingUrlOptions {
  /** URL base da pagina estatica no GitHub Pages (HTTPS). */
  baseUrl?: string;
  /** Identificador unico da sala de pareamento. */
  sessionId: string;
  /** Endpoint opcional do Cloudflare Worker de sinalizacao (ws/wss/http/https). */
  signalingUrl?: string;
}

export interface ParsedPairingInfo {
  sessionId: string;
  signalingUrl?: string;
  source: "url" | "hash" | "query" | "json" | "code";
}

export interface LocationLike {
  href?: string;
  search?: string;
  hash?: string;
}

/**
 * Remove espacos nas pontas e normaliza o texto bruto de um session_id.
 */
export function sanitizeSessionId(raw: string): string {
  return raw.trim().replace(/\s+/g, "");
}

/**
 * Verifica se o session_id informado respeita o formato seguro permitido.
 */
export function isValidSessionId(raw: string): boolean {
  const cleaned = sanitizeSessionId(raw);
  return SESSION_ID_PATTERN.test(cleaned);
}

/**
 * Valida um session_id retornando mensagem de erro amigavel em portugues do Brasil.
 */
export function validateSessionId(raw: string): SessionIdValidationResult {
  const cleaned = sanitizeSessionId(raw);
  if (!cleaned) {
    return {
      valid: false,
      sessionId: null,
      error: "Informe o código de sessão exibido no computador ou leia o QR Code.",
    };
  }
  if (cleaned.length < 6) {
    return {
      valid: false,
      sessionId: null,
      error: "O código de sessão deve ter pelo menos 6 caracteres.",
    };
  }
  if (cleaned.length > 64) {
    return {
      valid: false,
      sessionId: null,
      error: "O código de sessão excede o limite de 64 caracteres.",
    };
  }
  if (!SESSION_ID_PATTERN.test(cleaned)) {
    return {
      valid: false,
      sessionId: null,
      error:
        "O código de sessão pode conter apenas letras, números, hífen (-) e sublinhado (_).",
    };
  }
  return {
    valid: true,
    sessionId: cleaned,
    error: null,
  };
}

/**
 * Gera um session_id criptograficamente aleatorio e seguro para URL/QR Code.
 */
export function generateSessionId(length = 12): string {
  const safeLength = Math.max(6, Math.min(64, Math.floor(length)));
  const bytes = new Uint8Array(safeLength);

  if (typeof globalThis !== "undefined" && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < safeLength; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  let output = "";
  for (let i = 0; i < safeLength; i += 1) {
    output += SESSION_ALPHABET[bytes[i] % SESSION_ALPHABET.length];
  }
  return output;
}

/**
 * Valida e normaliza uma URL de sinalizacao para o esquema ws:// ou wss://.
 * Rejeita esquemas inseguros ou invalidos.
 */
export function normalizeSignalingUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      parsed.protocol = "wss:";
    } else if (parsed.protocol === "http:") {
      parsed.protocol = "ws:";
    } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Monta a URL completa do GitHub Pages embutida no QR Code exibido pelo app desktop.
 */
export function buildPairingUrl(options: BuildPairingUrlOptions): string {
  const validation = validateSessionId(options.sessionId);
  if (!validation.valid || !validation.sessionId) {
    throw new Error(validation.error ?? "Código de sessão inválido.");
  }

  const base = (options.baseUrl ?? DEFAULT_GITHUB_PAGES_URL).trim();
  const url = new URL(base);
  url.searchParams.set("session_id", validation.sessionId);

  if (options.signalingUrl) {
    const normalizedSig = normalizeSignalingUrl(options.signalingUrl);
    if (!normalizedSig) {
      throw new Error(
        "URL de sinalização inválida. Utilize um endereço ws://, wss://, http:// ou https://.",
      );
    }
    url.searchParams.set("sig", normalizedSig);
  }

  return url.toString();
}

function extractParamsFromSearchParams(
  params: URLSearchParams,
): { sessionId: string; signalingUrl?: string } | null {
  const candidate =
    params.get("session_id") ??
    params.get("session") ??
    params.get("s") ??
    params.get("room");

  if (!candidate) {
    return null;
  }

  const validation = validateSessionId(candidate);
  if (!validation.valid || !validation.sessionId) {
    return null;
  }

  const rawSig =
    params.get("sig") ??
    params.get("signaling") ??
    params.get("signaling_url");
  const normalizedSig = rawSig ? normalizeSignalingUrl(rawSig) ?? undefined : undefined;

  return {
    sessionId: validation.sessionId,
    signalingUrl: normalizedSig,
  };
}

/**
 * Interpreta o conteudo de um QR Code, URL completa, fragmento de query, JSON
 * ou codigo de sessao digitado manualmente.
 */
export function parsePairingInput(rawInput: string): ParsedPairingInfo | null {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Tenta interpretar como JSON estruturado (ex.: QR em formato JSON)
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawId =
        typeof parsed.session_id === "string"
          ? parsed.session_id
          : typeof parsed.sessionId === "string"
            ? parsed.sessionId
            : typeof parsed.session === "string"
              ? parsed.session
              : null;

      if (rawId && isValidSessionId(rawId)) {
        const rawSig =
          typeof parsed.signaling_url === "string"
            ? parsed.signaling_url
            : typeof parsed.signalingUrl === "string"
              ? parsed.signalingUrl
              : typeof parsed.sig === "string"
                ? parsed.sig
                : undefined;

        return {
          sessionId: sanitizeSessionId(rawId),
          signalingUrl: rawSig ? normalizeSignalingUrl(rawSig) ?? undefined : undefined,
          source: "json",
        };
      }
    } catch {
      // Nao e JSON valido; continua para os demais formatos
    }
  }

  // 2. Tenta interpretar como URL completa (http/https/marc-scanner)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const fromQuery = extractParamsFromSearchParams(url.searchParams);
      if (fromQuery) {
        return { ...fromQuery, source: "url" };
      }

      if (url.hash) {
        const hashBody = url.hash.replace(/^#\/?\??/, "");
        const fromHash = extractParamsFromSearchParams(new URLSearchParams(hashBody));
        if (fromHash) {
          return { ...fromHash, source: "hash" };
        }
      }

      // Fallback para URLs do tipo /session/<session_id>
      const pathMatch = url.pathname.match(/\/(?:session|room|s)\/([A-Za-z0-9_-]{6,64})\/?$/);
      if (pathMatch && isValidSessionId(pathMatch[1])) {
        return {
          sessionId: pathMatch[1],
          source: "url",
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  // 3. Tenta interpretar como query string ou hash isolado (?session_id=... ou #session_id=...)
  if (trimmed.includes("=")) {
    const isHash = trimmed.startsWith("#");
    const cleaned = trimmed.replace(/^[?#]+/, "");
    const fromParams = extractParamsFromSearchParams(new URLSearchParams(cleaned));
    if (fromParams) {
      return {
        ...fromParams,
        source: isHash ? "hash" : "query",
      };
    }
    return null;
  }

  // 4. Tenta interpretar como codigo de sessao direto
  if (isValidSessionId(trimmed)) {
    return {
      sessionId: sanitizeSessionId(trimmed),
      source: "code",
    };
  }

  return null;
}

/**
 * Extrai session_id e URL de sinalizacao diretamente de window.location (ou objeto compativel).
 */
export function extractPairingFromLocation(
  locationLike?: LocationLike | null,
): ParsedPairingInfo | null {
  const loc =
    locationLike ??
    (typeof window !== "undefined" ? window.location : null);

  if (!loc) {
    return null;
  }

  if (loc.search) {
    const parsedQuery = parsePairingInput(loc.search);
    if (parsedQuery) {
      return { ...parsedQuery, source: "url" };
    }
  }

  if (loc.hash) {
    const parsedHash = parsePairingInput(loc.hash);
    if (parsedHash) {
      return { ...parsedHash, source: "hash" };
    }
  }

  if (loc.href) {
    return parsePairingInput(loc.href);
  }

  return null;
}
