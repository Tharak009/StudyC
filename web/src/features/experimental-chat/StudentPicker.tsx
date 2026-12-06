import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Search, X } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Avatar } from "./ConversationView";
import { directApi, directErrorCode, directKeys } from "./direct-api";
import { useRequestLifetime } from "./conversation-ui";

export function StudentPicker({ accountId, onClose, onSelect, starting, error }: {
  accountId: string;
  onClose: () => void;
  onSelect: (peerId: string, signal: AbortSignal) => void;
  starting: boolean;
  error: string;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const lifetime = useRequestLifetime();
  const [search, setSearch] = useState("");
  const [settled, setSettled] = useState("");
  const term = search.trim();
  const valid = term.length >= 2 && term.length <= 80 && !/\p{Cc}/u.test(term);

  useEffect(() => {
    const modal = dialog.current;
    if (!modal?.open) modal?.showModal();
    input.current?.focus();
    const viewport = window.visualViewport;
    const resize = () => modal?.style.setProperty("--chat-picker-viewport", `${viewport?.height ?? window.innerHeight}px`);
    resize();
    viewport?.addEventListener("resize", resize);
    return () => viewport?.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    const timeout = window.setTimeout(() => setSettled(term), 300);
    return () => window.clearTimeout(timeout);
  }, [term]);

  const results = useQuery({
    queryKey: [...directKeys(accountId), "student-search", term],
    queryFn: ({ signal }) => directApi.discoverStudents(term, signal),
    enabled: valid && term === settled,
    retry: false,
    gcTime: 0
  });
  const loading = valid && (term !== settled || results.isPending);
  const items = valid && term === settled && results.isSuccess ? results.data : [];
  const limited = directErrorCode(results.error) === "RATE_LIMITED";

  return (
    <dialog ref={dialog} aria-labelledby={title} className="chat-details-dialog chat-student-picker"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="chat-details-heading">
        <h2 id={title} className="text-lg font-semibold">New Message</h2>
        <Button variant="ghost" size="icon" aria-label="Close student search" onClick={onClose}><X aria-hidden="true" /></Button>
      </div>
      <label className="text-sm font-medium" htmlFor={`${title}-search`}>Search students</label>
      <div className="chat-search-field">
        <Search size={16} aria-hidden="true" />
        <input ref={input} id={`${title}-search`} type="search" autoComplete="off" maxLength={80}
          value={search} onChange={(event) => setSearch(event.target.value)} disabled={starting}
          placeholder="Enter a name" />
      </div>
      {error && <p role="alert" className="chat-search-feedback">{error}</p>}
      {starting && <p role="status" className="chat-search-feedback">Opening conversation…</p>}
      {loading && <p role="status" className="chat-search-feedback">Searching students…</p>}
      {!valid && <p className="chat-search-feedback">{term.length < 2 ? "Enter at least two characters." : "Enter a name without control characters."}</p>}
      {valid && term === settled && results.isError && <div role="status" className="chat-search-feedback">
        <p>{limited ? "Too many searches. Try again in a moment." : "Student search is unavailable. Try again."}</p>
        <Button variant="outline" size="sm" onClick={() => void results.refetch()} disabled={results.isFetching}>Retry search</Button>
      </div>}
      {valid && term === settled && results.isSuccess && !items.length &&
        <p className="chat-search-feedback" role="status">No eligible students found.</p>}
      {items.length > 0 && <ul className="space-y-1" aria-label="Student search results">
        {items.map((student) => <li key={student.id}>
          <Button variant="ghost" className="chat-list-item chat-student-result" disabled={starting} onClick={() => {
            const signal = lifetime.current?.signal;
            if (signal && !signal.aborted) onSelect(student.id, signal);
          }}>
            <Avatar peer={student} />
            <span className="chat-list-copy">
              <span className="block truncate font-semibold">{student.name}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {[student.department, student.academicYear && `Year ${student.academicYear}`].filter(Boolean).join(" · ")}
              </span>
            </span>
            <ArrowRight aria-hidden="true" />
          </Button>
        </li>)}
      </ul>}
    </dialog>
  );
}
