/**
 * Attachments as the bar shows them: chips in the composer before sending,
 * thumbnails and file chips with the message after, and an image looked at
 * full size. They render the model's attachments (model.ts) and the
 * composer's drafts (attach.ts).
 */
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useMemo } from "react";
import type { Attachment, ImageAttachment } from "../model";
import { imageUrl, nameOf, type Draft } from "./attach";

function FileIcon({ dir }: { dir?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" className="asst-att-icon">
      {dir ? (
        <path
          d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M4 2.5h5L12.5 6v7.5a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5v-10.5A.5.5 0 0 1 4 2.5zM9 2.5V6h3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

function Thumb({ image, className }: { image: ImageAttachment; className?: string }) {
  const src = useMemo(() => imageUrl(image), [image]);
  return <img className={className} src={src} alt={image.path ? nameOf(image.path) : "Image"} draggable={false} />;
}

/** The composer's attachments, each with a way to take it off. */
export function DraftChips({
  drafts,
  notice,
  onRemove,
}: {
  drafts: Draft[];
  notice: string | null;
  onRemove: (id: string) => void;
}) {
  if (!drafts.length && !notice) return null;
  return (
    <div className="asst-drafts">
      {drafts.map((d) => {
        const a = d.state === "ready" ? d.attachment : null;
        const title = a ? (a.kind === "file" ? a.path : (a.path ?? d.name)) : d.name;
        return (
          <div
            key={d.id}
            className={`asst-att${d.image ? " image" : " file"}${d.state === "loading" ? " loading" : ""}`}
            title={title}
          >
            {a?.kind === "image" ? (
              <Thumb image={a} />
            ) : d.image ? (
              <span className="asst-att-wait" />
            ) : (
              <>
                <FileIcon dir={a?.kind === "file" && a.dir} />
                <span className="name">{d.name}</span>
              </>
            )}
            <button
              className="asst-att-x"
              title="Remove"
              aria-label={`Remove ${d.name}`}
              onClick={() => onRemove(d.id)}
            >
              <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
                <path d="M2 2l6 6M8 2 2 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        );
      })}
      {notice && <div className="asst-att-notice">{notice}</div>}
    </div>
  );
}

/** A sent message's attachments, above its words: images to look at, files to find in Finder. */
export function SentAttachments({
  attachments,
  onView,
}: {
  attachments: Attachment[];
  onView: (image: ImageAttachment) => void;
}) {
  const images = attachments.filter((a): a is ImageAttachment => a.kind === "image");
  const files = attachments.filter((a) => a.kind === "file");
  return (
    <div className="asst-sent">
      {images.length > 0 && (
        <div className={`asst-sent-images${images.length === 1 ? " one" : ""}`}>
          {images.map((image, i) => (
            <button
              key={i}
              className="asst-sent-image"
              title={image.path ?? "Look at it"}
              onClick={() => onView(image)}
            >
              <Thumb image={image} />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="asst-sent-files">
          {files.map((f, i) => (
            <button
              key={i}
              className="asst-att file"
              title={`${f.path}\nShow in Finder`}
              onClick={() => void revealItemInDir(f.path).catch(() => undefined)}
            >
              <FileIcon dir={f.dir} />
              <span className="name">{nameOf(f.path)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** An image at full size over the bar; a click or Esc puts it away. */
export function ImageView({ image, onClose }: { image: ImageAttachment; onClose: () => void }) {
  return (
    <div className="asst-viewer" onMouseDown={onClose} role="dialog" aria-label="Image">
      <Thumb image={image} />
      {image.path && <div className="asst-viewer-path">{image.path}</div>}
    </div>
  );
}
