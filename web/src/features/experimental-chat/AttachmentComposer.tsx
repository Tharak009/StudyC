import { useId, useRef } from "react";
import { Button } from "../../components/ui/button";
import { MAX_CHAT_FILES } from "./attachment-api";
import type { AttachmentDraft } from "./useAttachmentDrafts";
import { useChatObjectUrl } from "./attachment-object-url";

const images = ".jpeg,.jpg,.png,.webp";
const documents = ".pdf,.txt";

export function AttachmentComposer({ items, notice, disabled, add, cancel, start }: {
  items: AttachmentDraft[];
  notice: string;
  disabled: boolean;
  add: (files: File[]) => void;
  cancel: (row: AttachmentDraft, remove: boolean) => void;
  start: (row: AttachmentDraft) => Promise<void>;
}) {
  const id = useId();
  const image = useRef<HTMLInputElement>(null);
  const document = useRef<HTMLInputElement>(null);
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-2">
      {([{ name: "Attach images", accept: images, ref: image }, { name: "Attach documents", accept: documents, ref: document }]).map((picker) =>
        <div key={picker.name}>
          <Button type="button" variant="outline" size="sm" disabled={disabled || items.length >= MAX_CHAT_FILES}
            className="min-h-10 sm:min-h-0" onClick={() => picker.ref.current?.click()}>{picker.name}</Button>
          <input ref={picker.ref} type="file" className="hidden" accept={picker.accept} multiple aria-label={picker.name}
            disabled={disabled || items.length >= MAX_CHAT_FILES}
            onChange={(event) => {
              add(Array.from(event.target.files ?? []));
              event.target.value = "";
            }} />
        </div>)}
    </div>
    {notice && <p role="alert" className="text-sm text-destructive">{notice}</p>}
    {items.length > 0 && <ul aria-label="Draft attachments" className="space-y-2">
      {items.map((item) => <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border p-2">
        <DraftPreview file={item.file} />
        <div className="min-w-0 grow">
          <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{item.file.name}</p>
          {item.status === "uploading" && <div>
            <progress className="max-w-full" value={item.progress === 100 ? undefined : item.progress} max={100}
              aria-label={`Upload progress for ${item.file.name}`} />
            <p className="text-xs text-muted-foreground">{item.progress === 100 ? "Checking file…" : `Uploading ${item.progress}%`}</p>
          </div>}
          {item.status === "ready" && <p className="text-xs text-muted-foreground">Ready to send</p>}
          {item.error && <p role="alert" className="text-xs text-destructive" id={`${id}-${item.id}`}>{item.error}</p>}
        </div>
        {item.status === "uploading" && <Button type="button" variant="outline" size="sm"
          disabled={disabled} onClick={() => cancel(item, false)}>Cancel upload</Button>}
        {(item.status === "failed" || item.status === "selected") && <Button type="button" variant="outline" size="sm"
          aria-describedby={item.error ? `${id}-${item.id}` : undefined}
          disabled={disabled} onClick={() => void start(item)}>Retry upload</Button>}
        <Button type="button" variant="outline" size="sm" disabled={disabled}
          aria-label={`Remove ${item.file.name}`} onClick={() => cancel(item, true)}>Remove</Button>
      </li>)}
    </ul>}
  </div>;
}

function DraftPreview({ file }: { file: File }) {
  const showImage = /^image\/(?:png|jpeg|webp)$/.test(file.type);
  const showAudio = file.type === "audio/wav";
  const url = useChatObjectUrl(showImage || showAudio ? file : undefined);
  if (!url) return null;
  return showImage
    ? <img src={url} alt={`Preview of ${file.name}`} className="max-h-20 max-w-24 rounded object-contain" />
    : <audio controls preload="metadata" src={url} aria-label={`Preview of ${file.name}`} className="max-w-full" />;
}
