// Cloudflare Worker principal do serviço de sinalização WebRTC do MARC Scanner.
// Roteia salas de pareamento por session_id para Durable Objects (SignalingRoom),
// sem nunca armazenar nem aceitar chaves de API VLM ou tokens locais.

import {
  DEFAULT_ICE_TIMEOUT_MS,
  DEFAULT_ROOM_TTL_MS,
  generateSessionId,
  isPeerRole,
  isValidSessionId,
  requestContainsForbiddenSecret,
} from "./protocol.ts";
import { SignalingRoom, type SignalingRoomEnv } from "./room.ts";

export { SignalingRoom };
export type { RoomMode, RoomStatusSnapshot, SignalingSocket } from "./room.ts";
export {
  DEFAULT_ICE_TIMEOUT_MS,
  DEFAULT_ROOM_TTL_MS,
  generateSessionId,
  isValidIsbn10,
  isValidIsbn13,
  isValidSessionId,
  parseAndValidateClientMessage,
} from "./protocol.ts";

export interface Env extends SignalingRoomEnv {
  SESSIONS: DurableObjectNamespace;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function buildCorsHeaders(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  headers.set("Access-Control-Allow-Origin", origin ?? "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  // Cabeçalhos mínimos de segurança (sem armazenar cache de respostas de sinalização)
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
): Response {
  const headers = buildCorsHeaders(request);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

interface ParsedWsRoute {
  sessionId: string | null;
  matched: boolean;
}

/**
 * Extrai session_id das rotas WebSocket aceitas:
 * - /ws/:sessionId
 * - /rooms/:sessionId/ws
 * - /sessions/:sessionId/ws
 * - /ws?session_id=:sessionId
 */
function parseWsRoute(url: URL): ParsedWsRoute {
  const path = url.pathname;

  if (path === "/ws" || path === "/ws/") {
    return {
      matched: true,
      sessionId: url.searchParams.get("session_id"),
    };
  }

  const wsPrefixMatch = /^\/ws\/([^/]+)\/?$/.exec(path);
  if (wsPrefixMatch) {
    return {
      matched: true,
      sessionId: decodeURIComponent(wsPrefixMatch[1]),
    };
  }

  const roomsMatch = /^\/(?:rooms|sessions)\/([^/]+)\/ws\/?$/.exec(path);
  if (roomsMatch) {
    return {
      matched: true,
      sessionId: decodeURIComponent(roomsMatch[1]),
    };
  }

  return { matched: false, sessionId: null };
}

function parseStatusRoute(pathname: string): string | null {
  const match = /^\/(?:sessions|rooms)\/([^/]+)\/status\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

async function handleCreateSession(request: Request, env: Env): Promise<Response> {
  const iceTimeoutMs = parsePositiveInt(env.ICE_TIMEOUT_MS, DEFAULT_ICE_TIMEOUT_MS);
  const roomTtlMs = parsePositiveInt(env.ROOM_TTL_MS, DEFAULT_ROOM_TTL_MS);

  const sessionId = generateSessionId();
  const roomId = env.SESSIONS.idFromName(sessionId);
  const roomStub = env.SESSIONS.get(roomId);

  const initRequest = new Request(
    `https://signaling.internal/init?session_id=${encodeURIComponent(sessionId)}`,
    {
      method: "POST",
      headers: {
        "X-Session-Id": sessionId,
      },
    },
  );

  const initResponse = await roomStub.fetch(initRequest);
  if (!initResponse.ok) {
    return jsonResponse(
      request,
      {
        error: "Não foi possível inicializar a sala de pareamento.",
      },
      500,
    );
  }

  return jsonResponse(
    request,
    {
      session_id: sessionId,
      ws_path: `/ws/${sessionId}`,
      ice_timeout_ms: iceTimeoutMs,
      expires_in_ms: roomTtlMs,
    },
    201,
  );
}

async function handleRoomStatus(
  request: Request,
  env: Env,
  sessionId: string,
): Promise<Response> {
  if (!isValidSessionId(sessionId)) {
    return jsonResponse(
      request,
      {
        error:
          "Identificador de sessão (session_id) inválido. Use entre 4 e 64 caracteres alfanuméricos, '_' ou '-'.",
      },
      400,
    );
  }

  const roomId = env.SESSIONS.idFromName(sessionId);
  const roomStub = env.SESSIONS.get(roomId);

  const statusRequest = new Request(
    `https://signaling.internal/status?session_id=${encodeURIComponent(sessionId)}`,
    {
      method: "GET",
      headers: {
        "X-Session-Id": sessionId,
      },
    },
  );

  const statusResponse = await roomStub.fetch(statusRequest);
  const statusBody = await statusResponse.json();
  return jsonResponse(request, statusBody, statusResponse.status);
}

async function handleWebSocketUpgrade(
  request: Request,
  env: Env,
  url: URL,
  sessionId: string | null,
): Promise<Response> {
  if (!isValidSessionId(sessionId)) {
    return jsonResponse(
      request,
      {
        error:
          "Identificador de sessão (session_id) ausente ou inválido. Use entre 4 e 64 caracteres alfanuméricos, '_' ou '-'.",
      },
      400,
    );
  }

  const upgradeHeader = request.headers.get("Upgrade");
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
    return jsonResponse(
      request,
      {
        error: "Conexão à sala exige cabeçalho 'Upgrade: websocket'.",
      },
      426,
    );
  }

  const roleParam = url.searchParams.get("role");
  if (roleParam !== null && !isPeerRole(roleParam)) {
    return jsonResponse(
      request,
      {
        error: "Parâmetro 'role' inválido. Utilize 'desktop' ou 'mobile'.",
      },
      400,
    );
  }

  const roomId = env.SESSIONS.idFromName(sessionId);
  const roomStub = env.SESSIONS.get(roomId);

  const forwardUrl = new URL("https://signaling.internal/ws");
  forwardUrl.searchParams.set("session_id", sessionId);
  if (roleParam) {
    forwardUrl.searchParams.set("role", roleParam);
  }

  // Encaminha apenas os cabeçalhos necessários ao handshake WebSocket (sem vazar segredos)
  const forwardHeaders = new Headers();
  forwardHeaders.set("Upgrade", "websocket");
  const connectionHeader = request.headers.get("Connection");
  if (connectionHeader) {
    forwardHeaders.set("Connection", connectionHeader);
  }
  const wsKey = request.headers.get("Sec-WebSocket-Key");
  if (wsKey) {
    forwardHeaders.set("Sec-WebSocket-Key", wsKey);
  }
  const wsVersion = request.headers.get("Sec-WebSocket-Version");
  if (wsVersion) {
    forwardHeaders.set("Sec-WebSocket-Version", wsVersion);
  }
  const wsProtocol = request.headers.get("Sec-WebSocket-Protocol");
  if (wsProtocol) {
    forwardHeaders.set("Sec-WebSocket-Protocol", wsProtocol);
  }
  forwardHeaders.set("X-Session-Id", sessionId);

  const forwardRequest = new Request(forwardUrl.toString(), {
    method: "GET",
    headers: forwardHeaders,
  });

  return roomStub.fetch(forwardRequest);
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(request),
      });
    }

    // Bloqueio defensivo (Seção 8): chaves VLM/API e tokens locais nunca entram no worker
    if (requestContainsForbiddenSecret(request, url)) {
      return jsonResponse(
        request,
        {
          code: "FORBIDDEN_SECRET",
          error:
            "Chaves de API, segredos VLM e tokens locais não são aceitos pelo servidor de sinalização.",
        },
        400,
      );
    }

    if (request.method === "GET" && url.pathname === "/health") {
      const iceTimeoutMs = parsePositiveInt(env.ICE_TIMEOUT_MS, DEFAULT_ICE_TIMEOUT_MS);
      return jsonResponse(
        request,
        {
          ok: true,
          service: "marc-scanner-signaling",
          mode: "webrtc-signaling-and-ws-relay",
          ice_timeout_ms: iceTimeoutMs,
        },
        200,
      );
    }

    if (request.method === "GET" && url.pathname === "/") {
      const headers = buildCorsHeaders(request);
      headers.set("content-type", "text/plain; charset=utf-8");
      return new Response("MARC Scanner signaling worker", {
        status: 200,
        headers,
      });
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/sessions" || url.pathname === "/api/sessions")
    ) {
      return handleCreateSession(request, env);
    }

    if (request.method === "GET") {
      const statusSessionId = parseStatusRoute(url.pathname);
      if (statusSessionId !== null) {
        return handleRoomStatus(request, env, statusSessionId);
      }

      const wsRoute = parseWsRoute(url);
      if (wsRoute.matched) {
        return handleWebSocketUpgrade(request, env, url, wsRoute.sessionId);
      }
    }

    return jsonResponse(
      request,
      {
        error: "Rota não encontrada no serviço de sinalização.",
      },
      404,
    );
  },
} satisfies ExportedHandler<Env>;
