// Testes unitários do Cloudflare Worker e Durable Object (SignalingRoom):
// rotas HTTP, salas por session_id, troca SDP/ICE, timeout ICE (~5s) para relay WS,
// mensagens leves (ISBN validado e foto comprimida da capa, sem vídeo) e segurança.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  IsbnPayload,
  PhotoPayload,
  SignalingMessage,
} from "../../../packages/rtc-barcode/src/types";
import worker, {
  DEFAULT_ICE_TIMEOUT_MS,
  SignalingRoom,
  type Env,
  type RoomStatusSnapshot,
  type SignalingSocket,
  type SignalingSocketMessageEvent,
} from "../src/index.ts";

// ---- Dublês de teste (mock de WebSocket e DurableObjectState) --------------

class MockWebSocket implements SignalingSocket {
  public accepted = false;
  public closed = false;
  public closeCode: number | undefined;
  public closeReason: string | undefined;
  public readonly sentRaw: string[] = [];

  private readonly messageListeners: Array<(e: SignalingSocketMessageEvent) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly errorListeners: Array<() => void> = [];

  accept(): void {
    this.accepted = true;
  }

  send(data: string): void {
    if (this.closed) {
      throw new Error("Socket já fechado");
    }
    this.sentRaw.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  addEventListener(
    type: "message" | "close" | "error",
    listener: ((event: SignalingSocketMessageEvent) => void) | (() => void),
  ): void {
    if (type === "message") {
      this.messageListeners.push(
        listener as (event: SignalingSocketMessageEvent) => void,
      );
    } else if (type === "close") {
      this.closeListeners.push(listener as () => void);
    } else {
      this.errorListeners.push(listener as () => void);
    }
  }

  receiveJson(message: unknown): void {
    this.receiveRaw(JSON.stringify(message));
  }

  receiveRaw(data: string | ArrayBuffer): void {
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  sentMessages(): SignalingMessage[] {
    return this.sentRaw.map((raw) => JSON.parse(raw) as SignalingMessage);
  }

  lastMessage(): SignalingMessage {
    assert.ok(this.sentRaw.length > 0, "Nenhuma mensagem enviada para este socket");
    return JSON.parse(this.sentRaw[this.sentRaw.length - 1]) as SignalingMessage;
  }

  clearSent(): void {
    this.sentRaw.length = 0;
  }
}

class MockDurableObjectStorage {
  public readonly store = new Map<string, unknown>();
  public scheduledAlarm: number | null = null;
  public deleteAllCalls = 0;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.store.set(key, structuredClone(value));
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.scheduledAlarm =
      scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAll(): Promise<void> {
    this.deleteAllCalls += 1;
    this.store.clear();
    this.scheduledAlarm = null;
  }
}

function createMockDurableObjectState(idName: string): {
  state: DurableObjectState;
  storage: MockDurableObjectStorage;
} {
  const storage = new MockDurableObjectStorage();
  const state = {
    id: { toString: () => idName, name: idName },
    storage,
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;

  return { state, storage };
}

function createRoomWithClock(
  sessionId: string,
  startMs = 1_700_000_000_000,
  iceTimeoutMs = DEFAULT_ICE_TIMEOUT_MS,
  roomTtlMs = 30 * 60 * 1_000,
) {
  let currentTime = startMs;
  const { state, storage } = createMockDurableObjectState(sessionId);
  const room = new SignalingRoom(state, {}, {
    now: () => currentTime,
    iceTimeoutMs,
    roomTtlMs,
  });

  return {
    room,
    storage,
    now: () => currentTime,
    advanceBy: (ms: number) => {
      currentTime += ms;
    },
  };
}

function createMockWorkerEnv() {
  const rooms = new Map<string, SignalingRoom>();
  const forwardedRequests: Array<{ roomName: string; url: string; headers: Headers }> = [];

  const namespace = {
    idFromName(name: string) {
      return { toString: () => name, name } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const name = id.toString();
      let room = rooms.get(name);
      if (!room) {
        const { state } = createMockDurableObjectState(name);
        room = new SignalingRoom(state, { ICE_TIMEOUT_MS: "5000" });
        rooms.set(name, room);
      }

      return {
        fetch: async (request: Request): Promise<Response> => {
          forwardedRequests.push({
            roomName: name,
            url: request.url,
            headers: request.headers,
          });
          // Em Node 22, Response(null, { status: 101 }) não existe nativamente:
          // para rotas /ws, confirmamos o encaminhamento ao Durable Object alvo.
          if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
            return new Response(
              JSON.stringify({
                upgraded: true,
                room: name,
                session_id: request.headers.get("X-Session-Id"),
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return room!.fetch(request);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  const env: Env = {
    SESSIONS: namespace,
    ICE_TIMEOUT_MS: "5000",
    ROOM_TTL_MS: "1800000",
  };

  return { env, rooms, forwardedRequests };
}

const dummyCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

// Pequena imagem JPEG válida em base64 para testes de capa
const SAMPLE_COVER_JPEG =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

// ---- Testes do Worker HTTP e Roteamento ------------------------------------

describe("Cloudflare Worker — Rotas HTTP, CORS e segurança", () => {
  it("responde /health com status 200, CORS e timeout ICE de 5000ms", async () => {
    const { env } = createMockWorkerEnv();
    const res = await worker.fetch(
      new Request("https://sig.example.workers.dev/health", {
        headers: { Origin: "https://marc-scanner.github.io" },
      }),
      env,
      dummyCtx,
    );

    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("Access-Control-Allow-Origin"),
      "https://marc-scanner.github.io",
    );
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.ice_timeout_ms, 5000);
  });

  it("atende preflight OPTIONS com 204 e cabeçalhos CORS sem Authorization", async () => {
    const { env } = createMockWorkerEnv();
    const res = await worker.fetch(
      new Request("https://sig.example.workers.dev/sessions", {
        method: "OPTIONS",
        headers: { Origin: "tauri://localhost" },
      }),
      env,
      dummyCtx,
    );

    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "tauri://localhost");
    assert.equal(res.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  });

  it("cria sala em POST /sessions e consulta estado em GET /sessions/:id/status", async () => {
    const { env } = createMockWorkerEnv();

    const createRes = await worker.fetch(
      new Request("https://sig.example.workers.dev/sessions", { method: "POST" }),
      env,
      dummyCtx,
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      session_id: string;
      ws_path: string;
      ice_timeout_ms: number;
    };

    assert.match(created.session_id, /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(created.ws_path, `/ws/${created.session_id}`);
    assert.equal(created.ice_timeout_ms, 5000);

    const statusRes = await worker.fetch(
      new Request(
        `https://sig.example.workers.dev/sessions/${created.session_id}/status`,
      ),
      env,
      dummyCtx,
    );
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as RoomStatusSnapshot;
    assert.equal(status.session_id, created.session_id);
    assert.deepEqual(status.peers, []);
    assert.equal(status.mode, "signaling");
    assert.equal(status.ice_timeout_ms, 5000);
  });

  it("roteia todas as variações de rota WebSocket para o Durable Object correto", async () => {
    const { env, forwardedRequests } = createMockWorkerEnv();
    const routes = [
      "https://sig.example.workers.dev/ws/sala-teste-01?role=desktop",
      "https://sig.example.workers.dev/rooms/sala-teste-02/ws?role=mobile",
      "https://sig.example.workers.dev/sessions/sala-teste-03/ws",
      "https://sig.example.workers.dev/ws?session_id=sala-teste-04",
    ];

    for (const url of routes) {
      const res = await worker.fetch(
        new Request(url, { headers: { Upgrade: "websocket" } }),
        env,
        dummyCtx,
      );
      assert.equal(res.status, 200);
    }

    assert.deepEqual(
      forwardedRequests.map((r) => r.roomName),
      ["sala-teste-01", "sala-teste-02", "sala-teste-03", "sala-teste-04"],
    );
  });

  it("exige Upgrade: websocket (426) e valida session_id/role (400)", async () => {
    const { env } = createMockWorkerEnv();

    const noUpgrade = await worker.fetch(
      new Request("https://sig.example.workers.dev/ws/sala-valida-01"),
      env,
      dummyCtx,
    );
    assert.equal(noUpgrade.status, 426);

    const badSession = await worker.fetch(
      new Request("https://sig.example.workers.dev/ws/ab", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      dummyCtx,
    );
    assert.equal(badSession.status, 400);

    const badRole = await worker.fetch(
      new Request("https://sig.example.workers.dev/ws/sala-valida-01?role=admin", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      dummyCtx,
    );
    assert.equal(badRole.status, 400);
  });

  it("bloqueia requisições HTTP contendo chaves VLM ou tokens locais (Seção 8)", async () => {
    const { env, forwardedRequests } = createMockWorkerEnv();

    const withAuthHeader = await worker.fetch(
      new Request("https://sig.example.workers.dev/sessions", {
        method: "POST",
        headers: { Authorization: "Bearer sk-1234567890abcdef1234" },
      }),
      env,
      dummyCtx,
    );
    assert.equal(withAuthHeader.status, 400);

    const withLocalToken = await worker.fetch(
      new Request("https://sig.example.workers.dev/ws/sala-valida-01", {
        headers: { Upgrade: "websocket", "X-Local-Token": "tok_efemero_local" },
      }),
      env,
      dummyCtx,
    );
    assert.equal(withLocalToken.status, 400);

    const withQueryKey = await worker.fetch(
      new Request(
        "https://sig.example.workers.dev/ws/sala-valida-01?gemini_api_key=AIzaSyDummyKey12345678901234",
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      dummyCtx,
    );
    assert.equal(withQueryKey.status, 400);

    assert.equal(forwardedRequests.length, 0);
  });

  it("retorna 404 para rotas inexistentes", async () => {
    const { env } = createMockWorkerEnv();
    const res = await worker.fetch(
      new Request("https://sig.example.workers.dev/rota-inexistente"),
      env,
      dummyCtx,
    );
    assert.equal(res.status, 404);
  });
});

// ---- Testes do Durable Object SignalingRoom --------------------------------

describe("SignalingRoom — Pareamento e troca SDP/ICE", () => {
  it("pareia desktop e mobile, troca offer/answer/ICE sem ecoar ao remetente", async () => {
    const sessionId = "sessao-webrtc-01";
    const { room, storage, now } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();

    room.attachPeerSocket(desktop, undefined, sessionId);
    room.attachPeerSocket(mobile, undefined, sessionId);

    assert.equal(desktop.accepted, true);
    assert.equal(mobile.accepted, true);

    // Desktop entra na sala
    desktop.receiveJson({
      type: "join",
      session_id: sessionId,
      payload: { session_id: sessionId, role: "desktop" },
    });
    const desktopJoined = desktop.lastMessage();
    assert.equal(desktopJoined.type, "joined");
    assert.deepEqual(
      (desktopJoined.payload as Record<string, unknown>).peers,
      ["desktop"],
    );

    // Mobile entra na sala -> ambos notificados e timer ICE de 5s iniciado
    mobile.receiveJson({
      type: "join",
      session_id: sessionId,
      payload: { session_id: sessionId, role: "mobile" },
    });

    const mobileJoined = mobile.lastMessage();
    assert.equal(mobileJoined.type, "joined");
    assert.deepEqual(
      (mobileJoined.payload as Record<string, unknown>).peers,
      ["desktop", "mobile"],
    );

    const desktopNotified = desktop.lastMessage();
    assert.equal(desktopNotified.type, "joined");
    assert.equal(
      (desktopNotified.payload as Record<string, unknown>).peer_joined,
      "mobile",
    );
    await room.flushPersistence();
    assert.equal(room.getStatusSnapshot().ice_started_at, now());
    assert.equal(storage.scheduledAlarm, now() + 5_000);

    desktop.clearSent();
    mobile.clearSent();

    // Offer: desktop -> mobile
    desktop.receiveJson({
      type: "offer",
      session_id: sessionId,
      payload: { type: "offer", sdp: "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n" },
    });
    assert.equal(desktop.sentRaw.length, 0);
    assert.equal(mobile.sentRaw.length, 1);
    assert.equal(mobile.lastMessage().type, "offer");

    // Answer: mobile -> desktop
    mobile.receiveJson({
      type: "answer",
      session_id: sessionId,
      payload: { type: "answer", sdp: "v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\n" },
    });
    assert.equal(desktop.sentRaw.length, 1);
    assert.equal(desktop.lastMessage().type, "answer");

    // Candidato ICE: mobile -> desktop
    mobile.receiveJson({
      type: "ice-candidate",
      session_id: sessionId,
      payload: {
        candidate: "candidate:1 1 UDP 2122252543 192.168.1.15 54321 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    });
    assert.equal(desktop.sentRaw.length, 2);
    assert.equal(desktop.lastMessage().type, "ice-candidate");
  });

  it("enfileira offer/ICE enviados antes da chegada do outro par e entrega na entrada", () => {
    const sessionId = "sessao-buffer-01";
    const { room } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);

    desktop.receiveJson({
      type: "offer",
      session_id: sessionId,
      payload: { type: "offer", sdp: "v=0\r\no=desktop-offer\r\n" },
    });
    desktop.receiveJson({
      type: "ice-candidate",
      session_id: sessionId,
      payload: { candidate: "candidate:early-1", sdpMid: "0", sdpMLineIndex: 0 },
    });

    const mobile = new MockWebSocket();
    room.attachPeerSocket(mobile, "mobile", sessionId);

    const receivedTypes = mobile.sentMessages().map((m) => m.type);
    assert.deepEqual(receivedTypes, ["joined", "offer", "ice-candidate"]);
  });

  it("substitui conexão anterior do mesmo papel com código 4001 em caso de reconexão", () => {
    const sessionId = "sessao-reconn-01";
    const { room } = createRoomWithClock(sessionId);

    const mobile1 = new MockWebSocket();
    const mobile2 = new MockWebSocket();

    room.attachPeerSocket(mobile1, "mobile", sessionId);
    room.attachPeerSocket(mobile2, "mobile", sessionId);

    assert.equal(mobile1.closed, true);
    assert.equal(mobile1.closeCode, 4001);
    assert.equal(mobile2.closed, false);
    assert.deepEqual(room.getStatusSnapshot().peers, ["mobile"]);
  });

  it("reconhece estabelecimento P2P explícito e cancela fallback automático", async () => {
    const sessionId = "sessao-p2p-ok";
    const { room, advanceBy } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);

    desktop.receiveJson({
      type: "ice-candidate",
      session_id: sessionId,
      payload: { candidate: null, p2p_connected: true },
    });

    assert.equal(room.getStatusSnapshot().mode, "p2p");

    advanceBy(6_000);
    await room.alarm();
    assert.equal(room.getStatusSnapshot().mode, "p2p");
  });
});

describe("SignalingRoom — Timeout ICE (~5s) e Relay WebSocket (AP Isolation)", () => {
  it("transiciona automaticamente para ws-relay após 5000ms via alarm() e notifica os pares", async () => {
    const sessionId = "sessao-ap-isolation";
    const { room, advanceBy, now } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);

    desktop.clearSent();
    mobile.clearSent();

    // Antes dos 5s: continua em modo signaling
    advanceBy(4_999);
    await room.alarm();
    assert.equal(room.getStatusSnapshot().mode, "signaling");
    assert.equal(desktop.sentRaw.length, 0);

    // Ao completar 5000ms: ativa ws-relay e avisa ambos os pares
    advanceBy(1);
    await room.alarm();

    const snapshot = room.getStatusSnapshot();
    assert.equal(snapshot.mode, "ws-relay");
    assert.equal(snapshot.relay_activated_at, now());

    const desktopNotice = desktop.lastMessage();
    const mobileNotice = mobile.lastMessage();
    assert.equal(desktopNotice.type, "joined");
    assert.equal(mobileNotice.type, "joined");
    assert.equal((desktopNotice.payload as Record<string, unknown>).mode, "ws-relay");
    assert.equal(
      (desktopNotice.payload as Record<string, unknown>).reason,
      "ice_timeout",
    );
    assert.equal(
      (mobileNotice.payload as Record<string, unknown>).relay_active,
      true,
    );
  });

  it("repassa ISBN-13 e ISBN-10 validados via relay WS e promove modo quando cliente faz fallback antecipado", () => {
    const sessionId = "sessao-isbn-relay";
    const { room } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);
    desktop.clearSent();
    mobile.clearSent();

    // ISBN-13 real (Dom Casmurro / Companhia das Letras)
    const isbn13Payload: IsbnPayload = {
      isbn: "978-85-359-1484-9",
      normalized_isbn13: "9788535914849",
      normalized_isbn10: "8535914846",
    };
    mobile.receiveJson({
      type: "isbn",
      session_id: sessionId,
      payload: isbn13Payload,
    });

    assert.equal(room.getStatusSnapshot().mode, "ws-relay");
    const delivered13 = desktop.lastMessage();
    assert.equal(delivered13.type, "isbn");
    assert.deepEqual(delivered13.payload, isbn13Payload);

    // ISBN-10 com dígito verificador X
    const isbn10Payload: IsbnPayload = {
      isbn: "0-8044-2957-X",
      normalized_isbn10: "080442957X",
    };
    mobile.receiveJson({
      type: "isbn",
      session_id: sessionId,
      payload: isbn10Payload,
    });
    assert.equal(desktop.lastMessage().type, "isbn");
    assert.deepEqual(desktop.lastMessage().payload, isbn10Payload);
  });

  it("rejeita ISBN com dígito verificador inválido ou código EAN-13 não-livro", () => {
    const sessionId = "sessao-isbn-invalido";
    const { room } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);
    desktop.clearSent();
    mobile.clearSent();

    // Dígito verificador incorreto
    mobile.receiveJson({
      type: "isbn",
      session_id: sessionId,
      payload: { isbn: "9788535914840" },
    });
    assert.equal(mobile.lastMessage().type, "error");
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "INVALID_ISBN",
    );
    assert.equal(desktop.sentRaw.length, 0);

    // EAN-13 de produto brasileiro (789...) não é livro (978/979)
    mobile.receiveJson({
      type: "isbn",
      session_id: sessionId,
      payload: { isbn: "7891000100103" },
    });
    assert.equal(mobile.lastMessage().type, "error");
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "INVALID_ISBN",
    );
    assert.equal(desktop.sentRaw.length, 0);
  });

  it("repassa foto comprimida da capa e bloqueia vídeo, binário, excesso de tamanho e rajada de frames", () => {
    const sessionId = "sessao-photo-relay";
    const { room } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);
    desktop.clearSent();
    mobile.clearSent();

    // Foto JPEG válida da capa
    const photoPayload: PhotoPayload = {
      image_url: SAMPLE_COVER_JPEG,
      width: 640,
      height: 960,
    };
    mobile.receiveJson({
      type: "photo",
      session_id: sessionId,
      payload: photoPayload,
    });
    assert.equal(desktop.lastMessage().type, "photo");
    assert.deepEqual(desktop.lastMessage().payload, photoPayload);

    desktop.clearSent();
    mobile.clearSent();

    // Bloqueia vídeo via data URI
    mobile.receiveJson({
      type: "photo",
      session_id: sessionId,
      payload: {
        image_url: "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==",
        width: 640,
        height: 480,
      },
    });
    assert.equal(mobile.lastMessage().type, "error");
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "INVALID_PHOTO",
    );
    assert.equal(desktop.sentRaw.length, 0);

    // Bloqueia SVG potencialmente malicioso
    mobile.receiveJson({
      type: "photo",
      session_id: sessionId,
      payload: {
        image_url: "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=",
        width: 200,
        height: 200,
      },
    });
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "INVALID_PHOTO",
    );

    // Bloqueia frames binários (streaming de vídeo)
    mobile.receiveRaw(new Uint8Array([0x00, 0x01, 0x02, 0x03]).buffer);
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "BINARY_NOT_ALLOWED",
    );

    // Bloqueia tipo desconhecido ("video")
    mobile.receiveJson({
      type: "video",
      session_id: sessionId,
      payload: { chunk: "AAAA" },
    });
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "UNKNOWN_TYPE",
    );

    // Bloqueia payload acima de 512 KB
    mobile.receiveJson({
      type: "photo",
      session_id: sessionId,
      payload: {
        image_url: `data:image/jpeg;base64,${"A".repeat(530 * 1024)}`,
        width: 1200,
        height: 1600,
      },
    });
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "PAYLOAD_TOO_LARGE",
    );

    // Bloqueia rajada estilo vídeo (> 5 fotos em 2s; já enviou 1 válida acima)
    for (let i = 0; i < 4; i += 1) {
      mobile.receiveJson({
        type: "photo",
        session_id: sessionId,
        payload: photoPayload,
      });
    }
    assert.equal(desktop.sentRaw.length, 4);

    // 6ª foto dentro da mesma janela de 2s deve ser bloqueada
    mobile.receiveJson({
      type: "photo",
      session_id: sessionId,
      payload: photoPayload,
    });
    assert.equal(mobile.lastMessage().type, "error");
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "RATE_LIMIT_EXCEEDED",
    );
    assert.equal(desktop.sentRaw.length, 4);
  });

  it("informa erro PEER_NOT_CONNECTED ao enviar ISBN/foto com desktop desconectado", () => {
    const sessionId = "sessao-sem-desktop";
    const { room } = createRoomWithClock(sessionId);

    const mobile = new MockWebSocket();
    room.attachPeerSocket(mobile, "mobile", sessionId);
    mobile.clearSent();

    mobile.receiveJson({
      type: "isbn",
      session_id: sessionId,
      payload: { isbn: "9788535914849" },
    });

    const err = mobile.lastMessage();
    assert.equal(err.type, "error");
    assert.equal((err.payload as Record<string, unknown>).code, "PEER_NOT_CONNECTED");
  });
});

describe("SignalingRoom — Segurança, isolamento e expiração", () => {
  it("rejeita chaves VLM/API em mensagens WebSocket e nunca as encaminha nem persiste", () => {
    const sessionId = "sessao-seguranca-vlm";
    const { room, storage } = createRoomWithClock(sessionId);

    const desktop = new MockWebSocket();
    const mobile = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);
    room.attachPeerSocket(mobile, "mobile", sessionId);
    desktop.clearSent();
    mobile.clearSent();

    mobile.receiveJson({
      type: "offer",
      session_id: sessionId,
      payload: {
        type: "offer",
        sdp: "v=0",
        gemini_api_key: "AIzaSyFakeSecretValue1234567890",
      },
    });
    assert.equal(mobile.lastMessage().type, "error");
    assert.equal(
      (mobile.lastMessage().payload as Record<string, unknown>).code,
      "FORBIDDEN_SECRET",
    );
    assert.equal(desktop.sentRaw.length, 0);

    // Chave OpenAI embutida em string de SDP
    desktop.receiveJson({
      type: "offer",
      session_id: sessionId,
      payload: {
        type: "offer",
        sdp: "v=0 sk-proj-abc1234567890XYZ123456",
      },
    });
    assert.equal(
      (desktop.lastMessage().payload as Record<string, unknown>).code,
      "FORBIDDEN_SECRET",
    );
    assert.equal(mobile.sentRaw.length, 1); // apenas o erro anterior

    // Garante que nenhum segredo foi salvo no storage do Durable Object
    const dumpedStorage = JSON.stringify(Array.from(storage.store.entries()));
    assert.equal(dumpedStorage.includes("AIzaSy"), false);
    assert.equal(dumpedStorage.includes("sk-proj-"), false);
  });

  it("rejeita session_id divergente e mensagens antes de join", () => {
    const sessionId = "sessao-validacao-01";
    const { room } = createRoomWithClock(sessionId);

    const socket = new MockWebSocket();
    room.attachPeerSocket(socket, undefined, sessionId);

    // Sem join prévio
    socket.receiveJson({
      type: "offer",
      session_id: sessionId,
      payload: { type: "offer", sdp: "v=0" },
    });
    assert.equal(
      (socket.lastMessage().payload as Record<string, unknown>).code,
      "NOT_JOINED",
    );

    // Session ID de outra sala
    socket.receiveJson({
      type: "join",
      session_id: "outra-sala-999",
      payload: { session_id: "outra-sala-999", role: "desktop" },
    });
    assert.equal(
      (socket.lastMessage().payload as Record<string, unknown>).code,
      "SESSION_MISMATCH",
    );
  });

  it("mantém isolamento total entre duas salas distintas", () => {
    const roomA = createRoomWithClock("sala-A-0001");
    const roomB = createRoomWithClock("sala-B-0002");

    const desktopA = new MockWebSocket();
    const mobileA = new MockWebSocket();
    const desktopB = new MockWebSocket();

    roomA.room.attachPeerSocket(desktopA, "desktop", "sala-A-0001");
    roomA.room.attachPeerSocket(mobileA, "mobile", "sala-A-0001");
    roomB.room.attachPeerSocket(desktopB, "desktop", "sala-B-0002");

    desktopA.clearSent();
    desktopB.clearSent();

    mobileA.receiveJson({
      type: "isbn",
      session_id: "sala-A-0001",
      payload: { isbn: "9788535914849" },
    });

    assert.equal(desktopA.sentRaw.length, 2); // notice ws-relay + isbn
    assert.equal(desktopA.lastMessage().type, "isbn");
    assert.equal(desktopB.sentRaw.length, 0);
  });

  it("expira a sala após TTL de inatividade fechando sockets (4000) e limpando storage", async () => {
    const sessionId = "sessao-ttl-expira";
    const { room, storage, advanceBy } = createRoomWithClock(
      sessionId,
      1_700_000_000_000,
      5_000,
      60_000,
    );

    const desktop = new MockWebSocket();
    room.attachPeerSocket(desktop, "desktop", sessionId);

    advanceBy(60_000);
    await room.alarm();

    assert.equal(desktop.closed, true);
    assert.equal(desktop.closeCode, 4000);
    assert.deepEqual(room.getStatusSnapshot().peers, []);
    assert.equal(storage.deleteAllCalls, 1);
  });
});
