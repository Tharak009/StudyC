import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Ellipsis } from "lucide-react";
import { Button } from "../../components/ui/button";
import { DIRECT_TEXT_LIMIT, type DirectMessage } from "./direct-api";
import { dateLabel, messageTime, sendError } from "./conversation-ui";
import { MessageAttachments } from "./MessageAttachments";

const emojiOptions = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];

export function ConversationMessage({
  item, accountId, group, canSend, canDelete, read, readHere, parent, onReply, onThread, onParent, edit, remove, react,
  professional = false, grouped = false, date, threadParent = false, peerName
}: {
  item: DirectMessage;
  accountId: string;
  group: boolean;
  canSend: boolean;
  canDelete: boolean;
  read: boolean;
  readHere: boolean;
  parent?: DirectMessage;
  onReply: () => void;
  onThread?: () => void;
  onParent: (id: string) => void;
  edit: (text: string, revision: number) => Promise<void>;
  remove: () => Promise<void>;
  react: (emoji: string, active: boolean) => Promise<void>;
  professional?: boolean;
  grouped?: boolean;
  date?: string;
  threadParent?: boolean;
  peerName?: string;
}) {
  const [editing, setEditing] = useState<{ text: string; revision: number }>();
  const [confirming, setConfirming] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionId = useId();
  const editInput = useRef<HTMLTextAreaElement>(null);
  const row = useRef<HTMLLIElement>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const own = item.senderId === accountId;
  const live = !item.deletedAt;
  const previewDeleted = item.replyPreview?.deleted || Boolean(parent?.deletedAt);
  const previewText = parent && parent.revision >= (item.replyPreview?.revision ?? 0)
    ? parent.text.slice(0, 140) : item.replyPreview?.text;
  const preview = previewDeleted ? "This message was deleted." : previewText || "View original message";
  const hasAttachments = Boolean(item.attachments?.length);
  const sender = own ? "You" : item.sender?.name ?? "Former member";
  const editVisible = Boolean(live && own && canSend && editing);
  useLayoutEffect(() => {
    if (professional && editVisible) editInput.current?.focus({ preventScroll: true });
  }, [professional, editVisible]);
  const hasActions = live && (canSend || canDelete || Boolean(item.text));

  function dismissActions() {
    setActionsOpen(false);
    setShowEmoji(false);
    setConfirming(false);
    setEditing(undefined);
    actionButton.current?.focus({ preventScroll: true });
  }

  async function mutate(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await action(); } catch (error) { setError(sendError(error)); } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!editing || (!editing.text.trim() && !hasAttachments) || !canSend) return;
    void mutate(async () => {
      await edit(editing.text, editing.revision);
      setEditing(undefined);
      if (professional) dismissActions();
    });
  }

  return (
    <li ref={row} id={`experimental-message-${item.id}${threadParent ? "-thread-parent" : ""}`} tabIndex={-1}
      data-own={own || undefined}
      data-grouped={grouped || undefined}
      data-read-id={live && !own && !item.threadRootId ? item.id : undefined} data-sequence={item.sequence}
      onKeyDown={(event) => {
        if (professional && event.key === "Escape" && !event.nativeEvent.isComposing && (actionsOpen || editVisible || showEmoji || confirming)) {
          event.preventDefault();
          event.stopPropagation();
          dismissActions();
        }
      }}
      className={professional ? "chat-message-row" : `flex gap-2 focus-visible:rounded-lg focus-visible:outline focus-visible:outline-ring ${own ? "justify-end" : "justify-start"}`}>
      {date && <div className="chat-message-day"><span>{date}</span></div>}
      <div className={professional ? "chat-message-line" : "contents"}>
        {professional && group && !own && <span className="chat-message-avatar" aria-hidden="true">
          {!grouped && (item.sender?.avatar ? <img src={item.sender.avatar} alt="" referrerPolicy="no-referrer" /> : sender.slice(0, 1).toUpperCase())}
        </span>}
        {!professional && group && !own && item.sender?.avatar && (
          <img src={item.sender.avatar} alt="" referrerPolicy="no-referrer" className="h-8 w-8 shrink-0 rounded-full object-cover" />
        )}
        <div className={professional ? "chat-message-bubble" : `min-w-0 max-w-[90%] space-y-1 rounded-xl p-3 ${own ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>
          {group && <p className={`text-xs font-semibold ${grouped ? "sr-only" : ""}`}>{sender}</p>}
          {live && item.replyToMessageId && (
            <button type="button" className={professional ? "chat-message-quote" : "block max-w-full truncate border-l-2 border-current pl-2 text-left text-xs underline"}
              onClick={() => onParent(item.replyToMessageId!)}>{professional && <strong>{parent && !previewDeleted
                ? parent.senderId === accountId ? "You" : parent.sender?.name ?? peerName ?? "Reply" : "Reply"}</strong>}
              <span>{preview}</span></button>
          )}
          {(!live || item.text) && <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{live ? item.text : "This message was deleted."}</p>}
          {live && <MessageAttachments conversationId={item.conversationId} attachments={item.attachments} />}
          <p className="text-xs opacity-80">
            <time dateTime={item.createdAt} aria-label={professional ? dateLabel(item.createdAt) : undefined}>{professional ? messageTime(item.createdAt) : dateLabel(item.createdAt)}</time>
            {live && item.editedAt && " · Edited"}
            {own && live && (read ? " · Read" : " · Saved")}
            {readHere && " · Read up to here"}
          </p>
          {editVisible && editing && (
            <form onSubmit={save} className="space-y-2">
              <textarea ref={editInput} aria-label="Edit message text" maxLength={DIRECT_TEXT_LIMIT} value={editing.text}
                onChange={(event) => setEditing({ ...editing, text: event.target.value })}
                className="w-full rounded border border-input bg-background p-2 text-sm text-foreground" />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="secondary" size="sm"
                  disabled={busy || (!editing.text.trim() && !hasAttachments) || !canSend}>Save edit</Button>
                {editing.revision !== item.revision && <Button type="button" variant="secondary" size="sm"
                  onClick={() => setEditing({ ...editing, revision: item.revision })}>Use latest revision</Button>}
                <Button type="button" variant="secondary" size="sm" onClick={() => professional ? dismissActions() : setEditing(undefined)}>Cancel edit</Button>
              </div>
            </form>
          )}
          <div className="chat-message-controls flex flex-wrap gap-2">
            {live && (item.reactions ?? []).map((reaction) => (
              <Button key={reaction.emoji} type="button" variant="secondary" size="sm" aria-pressed={reaction.mine}
                disabled={busy || !canSend} onClick={() => void mutate(() => react(reaction.emoji, !reaction.mine))}>
                {reaction.emoji} {reaction.count}
              </Button>
            ))}
            {!professional && live && canSend && <Button type="button" variant="secondary" size="sm" onClick={onReply}>Reply</Button>}
            {onThread && <Button type="button" variant="secondary" size="sm" data-thread-trigger="" onClick={onThread}>
              Thread{item.threadReplyCount ? ` (${item.threadReplyCount})` : ""}
            </Button>}
            {professional && hasActions && <Button ref={actionButton} type="button" variant="ghost" size="sm"
              aria-label="Message actions" aria-expanded={actionsOpen} aria-controls={actionId}
              onClick={() => actionsOpen ? dismissActions() : setActionsOpen(true)}><Ellipsis aria-hidden="true" /></Button>}
            {!professional && live && own && canSend && !editing && <Button type="button" variant="secondary" size="sm"
              onClick={() => setEditing({ text: item.text, revision: item.revision })}>Edit</Button>}
            {!professional && live && canDelete && !confirming && <Button type="button" variant="secondary" size="sm" onClick={() => setConfirming(true)}>Delete</Button>}
            {!professional && live && canSend && <Button type="button" variant="secondary" size="sm" aria-expanded={showEmoji}
              onClick={() => setShowEmoji(!showEmoji)}>React</Button>}
          </div>
          {professional && hasActions && <div id={actionId} hidden={!actionsOpen} className="chat-message-actions">
            {canSend && <Button type="button" size="sm" variant="ghost" onClick={() => { dismissActions(); onReply(); }}>Reply</Button>}
            {canSend && <Button type="button" size="sm" variant="ghost" aria-expanded={showEmoji}
              onClick={() => setShowEmoji(!showEmoji)}>React</Button>}
            {own && canSend && !editing && <Button type="button" size="sm" variant="ghost"
              onClick={() => setEditing({ text: item.text, revision: item.revision })}>Edit</Button>}
            {canDelete && !confirming && <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(true)}>Delete</Button>}
            {item.text && <Button type="button" size="sm" variant="ghost" onClick={() => {
              void navigator.clipboard?.writeText(item.text).then(() => setError("Message copied."), () => setError("Could not copy this message."));
              if (!navigator.clipboard) setError("Clipboard access is unavailable.");
            }}>Copy text</Button>}
          </div>}
          {live && canDelete && confirming && <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void mutate(async () => {
              await remove();
              if (professional) row.current?.focus({ preventScroll: true });
            })}>Confirm delete</Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => professional ? dismissActions() : setConfirming(false)}>Cancel delete</Button>
          </div>}
          {showEmoji && live && canSend && <div className="flex flex-wrap gap-2" role="group" aria-label="Emoji choices">
            {emojiOptions.map((emoji, index) => <Button key={emoji} type="button" size="sm" variant="secondary" disabled={busy}
              aria-label={professional ? ["Thumbs up", "Heart", "Laugh", "Celebrate", "Surprised", "Thanks"][index] : undefined}
              aria-pressed={item.reactions?.some((reaction) => reaction.emoji === emoji && reaction.mine) ?? false}
              onClick={() => void mutate(async () => {
                await react(emoji, !item.reactions?.some((reaction) => reaction.emoji === emoji && reaction.mine));
                setShowEmoji(false);
                if (professional) dismissActions();
              })}>{emoji}</Button>)}
          </div>}
          {live && error && <p role="status" className="text-xs">{error}</p>}
        </div>
      </div>
    </li>
  );
}
