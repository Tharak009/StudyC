import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowLeft, GraduationCap, MessageSquare, UsersRound, Wifi, WifiOff } from "lucide-react";
import { apiClient } from "../../api/client";
import { Button } from "../../components/ui/button";
import { useAuthStore } from "../../store/auth.store";
import type { ApiResponse } from "../../types/auth";
import { useExperimentalSocket } from "./socket";
import { CommunityWorkspace } from "./CommunityWorkspace";
import { DirectWorkspace } from "./DirectWorkspace";
import { ChatDrafts } from "./chat-drafts";
import { ChatState } from "./ChatWorkspaceLayout";

function ConnectionStatus({ accountId, checkAccess, attempt, professional, retry }: {
  accountId: string; checkAccess: () => void; attempt: number; professional?: boolean; retry: () => Promise<void>;
}) {
  const { status, socket } = useExperimentalSocket(accountId, checkAccess, attempt);
  const [section, setSection] = useState<"communities" | "direct">(professional ? "direct" : "communities");
  const [drafts] = useState(() => new Map<string, Record<string, string>>());
  const labels = {
    connecting: "Connecting",
    connected: "Connected",
    disconnected: "Disconnected",
    error: "Connection error"
  };
  if (professional) {
    const navigation = <nav aria-label="Chat sections" className="chat-section-nav">
      <Button variant="ghost" aria-pressed={section === "direct"} onClick={() => setSection("direct")}>
        <MessageSquare aria-hidden="true" /> Direct Messages
      </Button>
      <Button variant="ghost" aria-pressed={section === "communities"} onClick={() => setSection("communities")}>
        <UsersRound aria-hidden="true" /> Communities
      </Button>
    </nav>;
    return <ChatDrafts.Provider value={drafts}>
      <div className="chat-connection">
        <span role="status">{status === "connected" ? <Wifi aria-hidden="true" /> : <WifiOff aria-hidden="true" />}
          {status === "disconnected" ? "Connection lost" : labels[status]}</span>
        {(status === "error" || status === "disconnected") &&
          <Button variant="link" size="sm" onClick={() => void retry()}>Retry connection</Button>}
      </div>
      {section === "direct" ? <DirectWorkspace accountId={accountId} socket={socket} navigation={navigation} />
        : <CommunityWorkspace accountId={accountId} socket={socket} navigation={navigation} />}
    </ChatDrafts.Provider>;
  }
  return (
    <>
      <p role="status">Socket.IO: <strong>{labels[status]}</strong></p>
      <nav aria-label="Experimental chat sections" className="flex flex-wrap gap-2">
        <Button type="button" variant={section === "communities" ? "secondary" : "outline"}
          aria-pressed={section === "communities"} onClick={() => setSection("communities")}>Communities</Button>
        <Button type="button" variant={section === "direct" ? "secondary" : "outline"}
          aria-pressed={section === "direct"} onClick={() => setSection("direct")}>Direct Messages</Button>
      </nav>
      {section === "communities" ? <CommunityWorkspace accountId={accountId} socket={socket} />
        : <DirectWorkspace accountId={accountId} socket={socket} />}
    </>
  );
}

function ExperimentalAccess({ accountId, professional }: { accountId: string; professional?: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ["experimental-chat", "capabilities", accountId],
    queryFn: async ({ signal }) => {
      const response = await apiClient.get<ApiResponse<{ enabled: boolean }>>(
        "/api/experimental-chat/v1/capabilities", { signal }
      );
      return response.data.data;
    },
    retry: false,
    gcTime: 0
  });
  const checkAccess = useCallback(() => { void refetch(); }, [refetch]);
  const enabled = !isError && data?.enabled === true;

  async function retry() {
    const result = await refetch();
    if (result.isSuccess && result.data?.enabled === true) setAttempt((value) => value + 1);
  }

  if (professional) return enabled
    ? <ConnectionStatus accountId={accountId} checkAccess={checkAccess} attempt={attempt} professional retry={retry} />
    : <ChatState title={isPending ? "Checking chat access…" : isError ? "Could not verify chat access" : "Chat is unavailable"}
      busy={isPending}>
      {!isPending && !isError && <p>This workspace is unavailable for your account.</p>}
      {isError && <Button variant="outline" onClick={() => void retry()} disabled={isFetching}>Retry access</Button>}
    </ChatState>;

  return (
    <>
      <p>Authentication: <strong>Signed in</strong></p>
      <div role="status" className="space-y-2">
        <p>
          Experimental access: <strong>{isPending ? "Checking" : isError ? "Unable to verify" : enabled ? "Enabled" : "Unavailable"}</strong>
        </p>
        {!enabled && <p>Socket.IO: <strong>Disconnected</strong></p>}
      </div>
      {(enabled || isError) && (
        <Button type="button" variant="outline" onClick={() => void retry()} disabled={isFetching}>
          Retry connection
        </Button>
      )}
      {enabled && <ConnectionStatus accountId={accountId} checkAccess={checkAccess} attempt={attempt} retry={retry} />}
    </>
  );
}

export function ExperimentalChatPage({ professional = false }: { professional?: boolean }) {
  const accountId = useAuthStore((state) => state.isAuthenticated ? state.user?._id : undefined);
  const page = useRef<HTMLElement>(null);
  useEffect(() => {
    const surface = page.current;
    const viewport = window.visualViewport;
    if (!surface || !viewport) return;
    const resize = () => {
      if (viewport.scale === 1) surface.style.setProperty("--chat-visual-height", `${viewport.height}px`);
      else surface.style.removeProperty("--chat-visual-height");
    };
    resize();
    viewport.addEventListener("resize", resize);
    return () => viewport.removeEventListener("resize", resize);
  }, [professional]);

  if (professional) return (
    <main ref={page} className="chat-page">
      <header className="chat-brand-bar">
        <Link to="/dashboard" aria-label="Back to dashboard" className="chat-dashboard-link"><ArrowLeft size={18} aria-hidden="true" /></Link>
        <span className="chat-brand-icon"><GraduationCap size={23} aria-hidden="true" /></span>
        <div><p>StudyConnect</p><h1>Chat</h1></div>
      </header>
      {accountId ? <ExperimentalAccess key={accountId} accountId={accountId} professional />
        : <ChatState title="Sign in to use chat" />}
    </main>
  );
  return (
    <main className="min-h-screen bg-background px-4 py-12 text-foreground sm:px-8">
      <section className="mx-auto max-w-7xl space-y-5 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:p-8">
        <Link to="/dashboard" className="text-sm font-medium text-primary hover:underline">Back to dashboard</Link>
        <h1 className="text-2xl font-semibold">Experimental Chat</h1>
        <p className="text-sm text-muted-foreground">Open direct conversations or browse your communities and discussion groups.</p>
        {accountId ? <ExperimentalAccess key={accountId} accountId={accountId} />
          : <p role="status">Authentication: Sign-in required</p>}
      </section>
    </main>
  );
}
