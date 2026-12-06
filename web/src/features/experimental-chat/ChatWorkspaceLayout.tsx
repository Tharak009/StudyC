import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Hash, Info, MessageCircle, Search, X } from "lucide-react";
import { Button } from "../../components/ui/button";
import "./chat-workspace.css";

export function ChatState({ title, children, busy = false }: {
  title: string; children?: ReactNode; busy?: boolean;
}) {
  return (
    <div className="chat-state" role="status" aria-busy={busy || undefined}>
      <span className="chat-state-icon"><MessageCircle size={22} aria-hidden="true" /></span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function ChatListSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <div className="chat-search-field">
    <Search size={16} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} maxLength={100}
      value={value} onChange={(event) => onChange(event.target.value)} />
  </div>;
}

export function ChatWorkspaceLayout({ navigation, sidebar, children, onBack, backLabel = "Back to chats" }: {
  navigation: ReactNode; sidebar: ReactNode; children: ReactNode; onBack?: () => void; backLabel?: string;
}) {
  const sidebarRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const lastControl = useRef<HTMLElement | null>(null);
  const open = Boolean(onBack);
  const previous = useRef(open);
  useEffect(() => {
    if (open === previous.current) return;
    previous.current = open;
    if (!window.matchMedia?.("(max-width: 767px)").matches) return;
    if (open) backRef.current?.focus();
    else if (lastControl.current?.isConnected) lastControl.current.focus();
    else sidebarRef.current?.focus();
  }, [open]);

  return (
    <div className="chat-workspace" data-conversation-open={open}>
      <aside ref={sidebarRef} tabIndex={-1} aria-label="Chat sidebar" className="chat-sidebar"
        onFocusCapture={(event) => { lastControl.current = event.target; }}>
        {navigation}
        <div className="chat-sidebar-list">{sidebar}</div>
      </aside>
      <section aria-label="Conversation workspace" className="chat-center">
        {onBack && <div className="chat-mobile-back">
          <Button ref={backRef} variant="ghost" size="sm" onClick={onBack}><ArrowLeft aria-hidden="true" /> {backLabel}</Button>
        </div>}
        {children}
      </section>
    </div>
  );
}

export type ChatDetails = {
  name: string;
  context: string;
  avatar?: ReactNode;
  description?: string;
  headerMeta?: string;
  facts?: { label: string; value: string }[];
  notice?: ReactNode;
};

export function ChatConversationFrame({ details, children }: { details: ChatDetails; children: ReactNode }) {
  const panelId = useId();
  const dialogId = useId();
  const headingId = useId();
  const wideButton = useRef<HTMLButtonElement>(null);
  const narrowButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const wide = window.matchMedia?.("(min-width: 1200px)");
    const onChange = () => { if (wide?.matches && dialog.current?.open) dialog.current.close(); };
    wide?.addEventListener("change", onChange);
    return () => wide?.removeEventListener("change", onChange);
  }, []);
  function closePanel() {
    setExpanded(false);
    wideButton.current?.focus();
  }
  const detailBody = (
    <>
      <p className="chat-detail-name">{details.name}</p>
      <p className="text-sm text-muted-foreground">{details.context}</p>
      {details.description && <p className="chat-description">{details.description}</p>}
      {details.facts && <dl className="chat-facts">{details.facts.map(({ label, value }) =>
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    </>
  );
  return (
    <div className="chat-conversation-frame" onKeyDown={(event) => {
      if (expanded && event.key === "Escape" && (event.target === wideButton.current ||
        (event.target instanceof Element && event.target.closest(".chat-details")))) {
        event.preventDefault();
        closePanel();
      }
    }}>
      <header className="chat-conversation-header">
        <span className="chat-header-avatar">{details.avatar ?? <Hash size={20} aria-hidden="true" />}</span>
        <div className="min-w-0">
          <h2 title={details.name}>{details.name}</h2>
          <p>{details.context}</p>
          {details.headerMeta && <p className="chat-header-meta">{details.headerMeta}</p>}
          {details.headerMeta && details.description && <p title={details.description}>{details.description}</p>}
        </div>
        <Button ref={wideButton} className="chat-details-wide" variant={expanded ? "secondary" : "ghost"} size="icon"
          aria-label="Conversation details" aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
          <Info aria-hidden="true" />
        </Button>
        <Button ref={narrowButton} className="chat-details-narrow" variant="ghost" size="icon"
          aria-label="Conversation details" aria-haspopup="dialog" aria-controls={dialogId} onClick={() => dialog.current?.showModal()}>
          <Info aria-hidden="true" />
        </Button>
      </header>
      <div className="chat-conversation-columns" data-details-open={expanded}>
        <div className="chat-conversation-content">{details.notice}{children}</div>
        <aside id={panelId} aria-label="Conversation details" className="chat-details" hidden={!expanded}>
          <div className="chat-details-heading"><h3>Conversation details</h3>
            <Button variant="ghost" size="icon" aria-label="Close conversation details" onClick={closePanel}><X aria-hidden="true" /></Button>
          </div>
          {detailBody}
        </aside>
      </div>
      <dialog ref={dialog} id={dialogId} aria-labelledby={headingId} className="chat-details-dialog"
        onClose={() => { if (narrowButton.current?.getClientRects().length) narrowButton.current.focus(); else wideButton.current?.focus(); }}>
        <div className="chat-details-heading"><h3 id={headingId}>Conversation details</h3>
          <Button variant="ghost" size="icon" aria-label="Close conversation details" onClick={() => dialog.current?.close()}><X aria-hidden="true" /></Button>
        </div>
        {detailBody}
      </dialog>
    </div>
  );
}
