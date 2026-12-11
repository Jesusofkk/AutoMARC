import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ICE_TIMEOUT_MS,
  IceFallbackController,
  MarcRtcPeer,
  SignalingClient,
  buildPairingUrl,
  buildSignalingWebSocketUrl,
  classifyIceState,
  extractPairingFromLocation,
  generateSessionId,
  isValidSessionId,
  normalizeSignalingUrl,
  parsePairingInput,
  validateSessionId,
  type RtcDataChannelLike,
  type RtcPeerConnectionLike,
  type RtcSenderLike,
  type WebSocketLike,
} from "../../../packages/rtc-barcode/src/rtc/index.ts";
import type {
  IsbnPayload,
  PhotoPayload,
  SignalingMessage,
} from "../../../packages/rtc-barcode/src/types.ts";

// ---- Mocks deterministicos de WebSocket, RTCDataChannel e RTCPeerConnection ----

class MockWebSocket implements WebSocketLike {
  public readyState = 0; // CONNECTING
  public readonly url: string;
  public readonly sent: string[] = [];
  public onopen: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  public open(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  public receive(message: SignalingMessage | string): void {
    const data = typeof message === "string" ? message : JSON.stringify(message);
    this.onmessage?.({ data });
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(code = 1000, reason = ""): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }
}

class MockDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readyState: RTCDataChannelState = "connecting";
  public readonly sent: string[] = [];
  public peerChannel: MockDataChannel | null = null;
  public onopen: ((event: unknown) => void) | null = null;
  public onclose: ((event: unknown) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(label: string) {
    this.label = label;
  }

  public openPair(): void {
    this.readyState = "open";
    this.onopen?.({});
    if (this.peerChannel) {
      this.peerChannel.readyState = "open";
      this.peerChannel.onopen?.({});
    }
  }

  public send(data: string): void {
    if (this.readyState !== "open") {
      throw new Error("MockDataChannel nao esta aberto");
    }
    this.sent.push(data);
    this.peerChannel?.onmessage?.({ data });
  }

  public close(): void {
    this.readyState = "closed";
    this.onclose?.({});
  }
}

class MockPeerConnection implements RtcPeerConnectionLike {
  public iceConnectionState: RTCIceConnectionState = "new";
  public signalingState: RTCSignalingState = "stable";
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public localDescription: RTCSessionDescriptionInit | null = null;
  public readonly addedIceCandidates: RTCIceCandidateInit[] = [];
  public readonly addedTracks: MediaStreamTrack[] = [];
  public readonly removedSenders: RtcSenderLike[] = [];
  public readonly senders: RtcSenderLike[] = [];
  public lastCreatedChannel: MockDataChannel | null = null;
  public closed = false;

  public onicecandidate: ((event: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  public oniceconnectionstatechange: ((event: unknown) => void) | null = null;
  public ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null = null;
  public ontrack: ((event: { streams?: readonly MediaStream[]; track?: MediaStreamTrack }) => void) | null = null;

  public createDataChannel(label: string): RtcDataChannelLike {
    const channel = new MockDataChannel(label);
    this.lastCreatedChannel = channel;
    return channel;
  }

  public async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" };
  }

  public async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" };
  }

  public async setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc ?? null;
    this.signalingState = desc?.type === "offer" ? "have-local-offer" : "stable";
  }

  public async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    this.signalingState = desc.type === "offer" ? "have-remote-offer" : "stable";
  }

  public async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedIceCandidates.push(candidate);
  }

  public addTrack(track: MediaStreamTrack): RtcSenderLike {
    this.addedTracks.push(track);
    const sender: RtcSenderLike = { track };
    this.senders.push(sender);
    return sender;
  }

  public removeTrack(sender: RtcSenderLike): void {
    this.removedSenders.push(sender);
  }

  public getSenders(): RtcSenderLike[] {
    return [...this.senders];
  }

  public emitIceState(next: RTCIceConnectionState): void {
    this.iceConnectionState = next;
    this.oniceconnectionstatechange?.({});
  }

  public emitLocalIceCandidate(candidate: RTCIceCandidateInit): void {
    this.onicecandidate?.({ candidate });
  }

  public close(): void {
    this.closed = true;
    this.iceConnectionState = "closed";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Testes de QR / session_id ----

test("generateSessionId e validateSessionId validam formato seguro e mensagens PT-BR", () => {
  const idA = generateSessionId(12);
  const idB = generateSessionId(12);
  assert.equal(idA.length, 12);
  assert.notEqual(idA, idB);
  assert.equal(isValidSessionId(idA), true);

  const empty = validateSessionId("   ");
  assert.equal(empty.valid, false);
  assert.match(empty.error ?? "", /código de sessão/i);

  const tooShort = validateSessionId("abc");
  assert.equal(tooShort.valid, false);
  assert.match(tooShort.error ?? "", /pelo menos 6/i);

  const invalidChars = validateSessionId("abc$%#123");
  assert.equal(invalidChars.valid, false);
  assert.match(invalidChars.error ?? "", /letras, números/i);

  const valid = validateSessionId("  sala_bib-2026  ");
  assert.equal(valid.valid, true);
  assert.equal(valid.sessionId, "sala_bib-2026");
});

test("normalizeSignalingUrl converte HTTP(S) para WS(S) e bloqueia esquemas invalidos", () => {
  assert.equal(
    normalizeSignalingUrl("https://sig.example.workers.dev/"),
    "wss://sig.example.workers.dev",
  );
  assert.equal(
    normalizeSignalingUrl("http://127.0.0.1:8787"),
    "ws://127.0.0.1:8787",
  );
  assert.equal(
    normalizeSignalingUrl("wss://sig.example.workers.dev/ws"),
    "wss://sig.example.workers.dev/ws",
  );
  assert.equal(normalizeSignalingUrl("javascript:alert(1)"), null);
  assert.equal(normalizeSignalingUrl("ftp://invalid.local"), null);
});

test("buildPairingUrl e parsePairingInput suportam URL, hash, JSON, query e codigo direto", () => {
  const pairingUrl = buildPairingUrl({
    baseUrl: "https://org.github.io/marc-scanner/",
    sessionId: "Biblio2026_A",
    signalingUrl: "https://signaling.marc.workers.dev",
  });

  const fromUrl = parsePairingInput(pairingUrl);
  assert.deepEqual(fromUrl, {
    sessionId: "Biblio2026_A",
    signalingUrl: "wss://signaling.marc.workers.dev",
    source: "url",
  });

  const fromHash = parsePairingInput(
    "https://org.github.io/marc-scanner/#session_id=SalaHash99&sig=wss://worker.dev",
  );
  assert.equal(fromHash?.sessionId, "SalaHash99");
  assert.equal(fromHash?.signalingUrl, "wss://worker.dev");
  assert.equal(fromHash?.source, "hash");

  const fromJson = parsePairingInput(
    JSON.stringify({
      session_id: "JsonRoom_42",
      signaling_url: "https://relay.example.com",
    }),
  );
  assert.equal(fromJson?.sessionId, "JsonRoom_42");
  assert.equal(fromJson?.signalingUrl, "wss://relay.example.com");
  assert.equal(fromJson?.source, "json");

  const fromCode = parsePairingInput("CodigoManual99");
  assert.deepEqual(fromCode, {
    sessionId: "CodigoManual99",
    source: "code",
  });

  const fromLocation = extractPairingFromLocation({
    search: "?s=LocSessao77",
    hash: "",
    href: "https://org.github.io/marc-scanner/?s=LocSessao77",
  });
  assert.equal(fromLocation?.sessionId, "LocSessao77");
});

// ---- Testes do SignalingClient ----

test("SignalingClient monta URL WS, envia handshake join e enfileira mensagens ate abrir", () => {
  const wsUrl = buildSignalingWebSocketUrl(
    "https://marc-sig.workers.dev",
    "SalaTest01",
    "mobile",
  );
  assert.equal(
    wsUrl,
    "wss://marc-sig.workers.dev/ws?session_id=SalaTest01&role=mobile",
  );

  let createdSocket: MockWebSocket | null = null;
  const received: SignalingMessage[] = [];

  const client = new SignalingClient({
    signalingUrl: "wss://marc-sig.workers.dev",
    sessionId: "SalaTest01",
    role: "mobile",
    autoReconnect: false,
    webSocketFactory: (url) => {
      createdSocket = new MockWebSocket(url);
      return createdSocket;
    },
    onMessage: (msg) => received.push(msg),
  });

  client.connect();
  assert.ok(createdSocket);

  // Mensagem enviada antes do open deve ir para a fila e sair logo apos join
  client.sendIsbn({ isbn: "9788535914849", normalized_isbn13: "9788535914849" });
  assert.equal(createdSocket.sent.length, 0);

  createdSocket.open();
  assert.equal(createdSocket.sent.length, 2);
  const firstMsg = JSON.parse(createdSocket.sent[0]) as SignalingMessage;
  const secondMsg = JSON.parse(createdSocket.sent[1]) as SignalingMessage;
  assert.equal(firstMsg.type, "join");
  assert.deepEqual(firstMsg.payload, {
    session_id: "SalaTest01",
    role: "mobile",
  });
  assert.equal(secondMsg.type, "isbn");

  createdSocket.receive({
    type: "joined",
    session_id: "SalaTest01",
    payload: { peer_count: 2 },
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].type, "joined");

  client.disconnect();
  assert.equal(client.getState(), "closed");
});

// ---- Testes do IceFallbackController ----

test("IceFallbackController usa timeout padrao de 5s e faz transicao automatica para ws-relay", async () => {
  assert.equal(DEFAULT_ICE_TIMEOUT_MS, 5000);
  assert.equal(classifyIceState("checking"), "pending");
  assert.equal(classifyIceState("connected"), "healthy");
  assert.equal(classifyIceState("disconnected"), "degraded");
  assert.equal(classifyIceState("failed"), "terminal");

  let fallbackCount = 0;
  const controller = new IceFallbackController({
    timeoutMs: 40,
    onFallbackTriggered: () => {
      fallbackCount += 1;
    },
  });

  controller.startNegotiation();
  assert.equal(controller.getSnapshot().mode, "connecting");

  await delay(75);
  const snap = controller.getSnapshot();
  assert.equal(snap.mode, "ws-relay");
  assert.equal(snap.reason, "ice-timeout");
  assert.match(snap.message, /AP Isolation/i);
  assert.equal(fallbackCount, 1);

  // Promocao tardia para P2P se DataChannel abrir depois
  controller.notifyDataChannelState("open");
  assert.equal(controller.getSnapshot().mode, "p2p");
  controller.dispose();
});

test("IceFallbackController alterna imediatamente em ice-failed e tolera disconnected breve", async () => {
  const controller = new IceFallbackController({
    timeoutMs: 500,
    disconnectGraceMs: 40,
  });

  controller.startNegotiation();
  controller.notifyDataChannelState("open");
  assert.equal(controller.getSnapshot().mode, "p2p");

  // Desconexao temporaria recuperada antes do periodo de graca nao aciona fallback
  controller.notifyIceConnectionState("disconnected");
  await delay(15);
  controller.notifyIceConnectionState("connected");
  await delay(45);
  assert.equal(controller.getSnapshot().mode, "p2p");

  // Falha terminal aciona relay imediatamente
  controller.notifyIceConnectionState("failed");
  assert.equal(controller.getSnapshot().mode, "ws-relay");
  assert.equal(controller.getSnapshot().reason, "ice-failed");
  controller.dispose();
});

// ---- Testes integrados de MarcRtcPeer (P2P + Chunking + Fallback WS) ----

test("MarcRtcPeer estabelece P2P entre mobile e desktop, envia ISBN e remonta foto fragmentada", async () => {
  const sockets: Record<string, MockWebSocket> = {};
  const pcs: Record<string, MockPeerConnection> = {};

  const relayBetween = (fromRole: "mobile" | "desktop", raw: string) => {
    const parsed = JSON.parse(raw) as SignalingMessage;
    const targetRole = fromRole === "mobile" ? "desktop" : "mobile";
    if (
      parsed.type === "offer" ||
      parsed.type === "answer" ||
      parsed.type === "ice-candidate" ||
      parsed.type === "isbn" ||
      parsed.type === "photo"
    ) {
      sockets[targetRole]?.receive(parsed);
    }
  };

  const makeSocket = (role: "mobile" | "desktop") => (url: string) => {
    const ws = new MockWebSocket(url);
    const originalSend = ws.send.bind(ws);
    ws.send = (data: string) => {
      originalSend(data);
      relayBetween(role, data);
    };
    sockets[role] = ws;
    return ws;
  };

  const receivedIsbns: Array<{ payload: IsbnPayload; via: string }> = [];
  const receivedPhotos: Array<{ payload: PhotoPayload; via: string }> = [];

  const desktop = new MarcRtcPeer({
    sessionId: "SessaoP2P_01",
    role: "desktop",
    initiatorRole: "mobile",
    iceTimeoutMs: 500,
    autoReconnectSignaling: false,
    webSocketFactory: makeSocket("desktop"),
    peerConnectionFactory: () => {
      const pc = new MockPeerConnection();
      pcs.desktop = pc;
      return pc;
    },
    onIsbnReceived: (payload, via) => receivedIsbns.push({ payload, via }),
    onPhotoReceived: (payload, via) => receivedPhotos.push({ payload, via }),
  });

  const mobile = new MarcRtcPeer({
    sessionId: "SessaoP2P_01",
    role: "mobile",
    initiatorRole: "mobile",
    iceTimeoutMs: 500,
    autoReconnectSignaling: false,
    webSocketFactory: makeSocket("mobile"),
    peerConnectionFactory: () => {
      const pc = new MockPeerConnection();
      pcs.mobile = pc;
      return pc;
    },
  });

  desktop.connect();
  mobile.connect();
  sockets.desktop.open();
  sockets.mobile.open();

  // Simula candidato ICE chegando antes do setRemoteDescription (buffering)
  sockets.desktop.receive({
    type: "ice-candidate",
    session_id: "SessaoP2P_01",
    payload: { candidate: "candidate:1 1 udp 123 192.168.0.10 5000 typ host" },
  });

  // Servidor notifica que ambos estao na sala -> mobile inicia offer
  sockets.mobile.receive({
    type: "joined",
    session_id: "SessaoP2P_01",
    payload: { peer_count: 2 },
  });

  await delay(20);

  assert.equal(pcs.desktop.remoteDescription?.type, "offer");
  assert.equal(pcs.mobile.remoteDescription?.type, "answer");
  assert.equal(pcs.desktop.addedIceCandidates.length, 1);

  // Conecta o par de DataChannels simulados
  const mobileDc = pcs.mobile.lastCreatedChannel;
  assert.ok(mobileDc);
  const desktopDc = new MockDataChannel(mobileDc.label);
  mobileDc.peerChannel = desktopDc;
  desktopDc.peerChannel = mobileDc;
  pcs.desktop.ondatachannel?.({ channel: desktopDc });
  mobileDc.openPair();

  assert.equal(mobile.getTransportMode(), "p2p");
  assert.equal(desktop.getTransportMode(), "p2p");

  // Envia ISBN pequeno via P2P
  const isbnReceipt = mobile.sendIsbn({
    isbn: "9788535914849",
    normalized_isbn10: "8535914846",
    normalized_isbn13: "9788535914849",
  });
  assert.equal(isbnReceipt.deliveredVia, "p2p");
  assert.equal(receivedIsbns.length, 1);
  assert.equal(receivedIsbns[0].via, "p2p");
  assert.equal(receivedIsbns[0].payload.isbn, "9788535914849");

  // Envia foto comprimida grande (> 35 KB) exigindo fragmentacao em multiplos chunks SCTP
  const bigBase64 = "A".repeat(38_000);
  const photoPayload: PhotoPayload = {
    image_url: `data:image/jpeg;base64,${bigBase64}`,
    width: 1280,
    height: 960,
  };
  const photoReceipt = mobile.sendPhoto(photoPayload);
  assert.equal(photoReceipt.deliveredVia, "p2p");
  assert.ok(mobileDc.sent.length > 3, "Foto grande deve ser fragmentada no DataChannel");
  assert.equal(receivedPhotos.length, 1);
  assert.equal(receivedPhotos[0].via, "p2p");
  assert.equal(receivedPhotos[0].payload.image_url, photoPayload.image_url);
  assert.equal(receivedPhotos[0].payload.width, 1280);

  mobile.close();
  desktop.close();
});

test("MarcRtcPeer cai para ws-relay apos timeout ICE, remove trilhas de video e entrega ISBN/capa via WS", async () => {
  let mobileSocket: MockWebSocket | null = null;
  let desktopSocket: MockWebSocket | null = null;
  let mobilePc: MockPeerConnection | null = null;

  const receivedViaRelay: Array<{ kind: string; via: string }> = [];

  const desktop = new MarcRtcPeer({
    sessionId: "SessaoAP_02",
    role: "desktop",
    initiatorRole: "mobile",
    iceTimeoutMs: 45,
    autoReconnectSignaling: false,
    webSocketFactory: (url) => {
      desktopSocket = new MockWebSocket(url);
      return desktopSocket;
    },
    peerConnectionFactory: () => new MockPeerConnection(),
    onIsbnReceived: (_p, via) => receivedViaRelay.push({ kind: "isbn", via }),
    onPhotoReceived: (_p, via) => receivedViaRelay.push({ kind: "photo", via }),
  });

  const mobile = new MarcRtcPeer({
    sessionId: "SessaoAP_02",
    role: "mobile",
    initiatorRole: "mobile",
    iceTimeoutMs: 45,
    autoReconnectSignaling: false,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      const origSend = ws.send.bind(ws);
      ws.send = (data: string) => {
        origSend(data);
        const parsed = JSON.parse(data) as SignalingMessage;
        if (parsed.type === "isbn" || parsed.type === "photo") {
          desktopSocket?.receive(parsed);
        }
      };
      mobileSocket = ws;
      return ws;
    },
    peerConnectionFactory: () => {
      mobilePc = new MockPeerConnection();
      return mobilePc;
    },
  });

  desktop.connect();
  mobile.connect();
  desktopSocket!.open();
  mobileSocket!.open();

  // Simula MediaStream com 1 track de video anexado para P2P
  const fakeTrack = { kind: "video", id: "rear-cam" } as unknown as MediaStreamTrack;
  const fakeStream = {
    getTracks: () => [fakeTrack],
  } as unknown as MediaStream;
  mobile.attachLocalStream(fakeStream);
  assert.equal(mobilePc!.addedTracks.length, 1);

  // Inicia oferta mas sem resposta ICE (rede com AP Isolation)
  await mobile.startOffer();
  await delay(80);

  assert.equal(mobile.getTransportMode(), "ws-relay");
  // Trilha de video deve ter sido desanexada do peer no modo relay WS
  assert.equal(mobilePc!.removedSenders.length, 1);

  const isbnReceipt = mobile.sendIsbn({
    isbn: "9788535914849",
    normalized_isbn13: "9788535914849",
  });
  const photoReceipt = mobile.sendPhoto({
    image_url: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    width: 640,
    height: 480,
  });

  assert.equal(isbnReceipt.deliveredVia, "ws-relay");
  assert.equal(photoReceipt.deliveredVia, "ws-relay");
  assert.deepEqual(receivedViaRelay, [
    { kind: "isbn", via: "ws-relay" },
    { kind: "photo", via: "ws-relay" },
  ]);

  mobile.close();
  desktop.close();
});

test("MarcRtcPeer opera diretamente em ws-relay quando RTCPeerConnection nao esta disponivel", () => {
  let socket: MockWebSocket | null = null;
  const peer = new MarcRtcPeer({
    sessionId: "SemWebRTC_03",
    role: "mobile",
    autoReconnectSignaling: false,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      return socket;
    },
    peerConnectionFactory: () => {
      throw new Error("RTCPeerConnection indisponível neste navegador.");
    },
  });

  peer.connect();
  socket!.open();

  assert.equal(peer.getTransportMode(), "ws-relay");
  assert.equal(peer.getTransportSnapshot().reason, "webrtc-unavailable");

  const receipt = peer.sendIsbn({
    isbn: "9788535914849",
    normalized_isbn13: "9788535914849",
  });
  assert.equal(receipt.deliveredVia, "ws-relay");
  assert.equal(socket!.sent.length, 2); // join + isbn

  peer.close();
});

