import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_SIGNALING_URL,
  extractPairingFromLocation,
  normalizeSignalingUrl,
} from "@/lib/contracts";
import { PairingView } from "@/components/PairingView";
import { ScannerSessionView } from "@/components/ScannerSessionView";

const SIGNALING_STORAGE_KEY = "marc_scanner_signaling_url";

interface ActiveSession {
  sessionId: string;
  signalingUrl: string;
}

function resolveDefaultSignalingUrl(): string {
  const fromEnv = import.meta.env.VITE_SIGNALING_URL;
  if (fromEnv) {
    const normalized = normalizeSignalingUrl(fromEnv);
    if (normalized) {
      return normalized;
    }
  }

  try {
    const stored = window.localStorage.getItem(SIGNALING_STORAGE_KEY);
    if (stored) {
      const normalized = normalizeSignalingUrl(stored);
      if (normalized) {
        return normalized;
      }
    }
  } catch {
    // localStorage pode estar indisponivel em navegacao privada restrita
  }

  return DEFAULT_SIGNALING_URL;
}

function readInitialSession(): ActiveSession | null {
  const parsed = extractPairingFromLocation();
  if (!parsed) {
    return null;
  }
  return {
    sessionId: parsed.sessionId,
    signalingUrl: parsed.signalingUrl ?? resolveDefaultSignalingUrl(),
  };
}

export default function App() {
  const [defaultSignalingUrl, setDefaultSignalingUrl] = useState<string>(
    resolveDefaultSignalingUrl,
  );
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(
    readInitialSession,
  );

  // Atualiza automaticamente se o hash ou query mudar externamente
  useEffect(() => {
    const syncFromUrl = () => {
      const parsed = extractPairingFromLocation();
      if (parsed) {
        setActiveSession({
          sessionId: parsed.sessionId,
          signalingUrl: parsed.signalingUrl ?? resolveDefaultSignalingUrl(),
        });
      }
    };

    window.addEventListener("hashchange", syncFromUrl);
    window.addEventListener("popstate", syncFromUrl);
    return () => {
      window.removeEventListener("hashchange", syncFromUrl);
      window.removeEventListener("popstate", syncFromUrl);
    };
  }, []);

  const handlePaired = useCallback((sessionId: string, signalingUrl: string) => {
    setDefaultSignalingUrl(signalingUrl);
    try {
      window.localStorage.setItem(SIGNALING_STORAGE_KEY, signalingUrl);
    } catch {
      // Ignora erro de armazenamento local
    }

    try {
      const url = new URL(window.location.href);
      url.searchParams.set("session_id", sessionId);
      if (signalingUrl !== DEFAULT_SIGNALING_URL) {
        url.searchParams.set("sig", signalingUrl);
      } else {
        url.searchParams.delete("sig");
      }
      window.history.replaceState({}, "", url.toString());
    } catch {
      // Ignora se history API estiver bloqueada
    }

    setActiveSession({ sessionId, signalingUrl });
  }, []);

  const handleDisconnectSession = useCallback(() => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("session_id");
      url.searchParams.delete("session");
      url.searchParams.delete("s");
      url.searchParams.delete("room");
      url.hash = "";
      window.history.replaceState({}, "", url.toString());
    } catch {
      // Ignora erro de history API
    }

    setActiveSession(null);
  }, []);

  if (!activeSession) {
    return (
      <PairingView
        defaultSignalingUrl={defaultSignalingUrl}
        onPaired={handlePaired}
      />
    );
  }

  return (
    <ScannerSessionView
      key={`${activeSession.sessionId}::${activeSession.signalingUrl}`}
      sessionId={activeSession.sessionId}
      signalingUrl={activeSession.signalingUrl}
      onDisconnectSession={handleDisconnectSession}
    />
  );
}
