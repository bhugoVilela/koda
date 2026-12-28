/**
 * Images and files the user drops or pastes into the bar, on their way to a
 * message: read, fitted and checked here, then sent as the model's
 * attachments (model.ts). Images go to Claude as images; other files and
 * folders by their paths, for Claude to read as it needs.
 */
import { useCallback, useRef, useState } from "react";
import type { Attachment, ImageAttachment } from "../model";
import { nativeFiles } from "../pipe";

/** Images in one message: each is thousands of tokens, and the API takes about 100 in a conversation. */
export const MAX_IMAGES = 10;
/** Attachments in one message, images included. */
export const MAX_ATTACHMENTS = 20;
/** The largest image file read (Rust refuses more too). */
export const MAX_IMAGE_FILE = 50 * 1024 * 1024;
/** An image's longest side once fitted: the API's limit when a request holds many images. */
export const FIT = 2000;
/** An image's bytes once fitted, so its base64 stays under the API's 5 MB. */
export const MAX_IMAGE_BYTES = 3_750_000;

/** The types the API takes as images; others (HEIC, TIFF, BMP) are converted. */
const SENDABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
};

/** A file's name: the last part of its path. */
export const nameOf = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

/** The image type a file's name says, or null when it isn't an image. */
export function imageTypeOf(path: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (ext && IMAGE_TYPES[ext]) || null;
}

/** An image the bar can draw: base64 as a data URL. */
export const imageUrl = (a: ImageAttachment) => `data:${a.mediaType};base64,${a.data}`;

/** An attachment in the composer: being read, or ready to send. */
export type Draft = { id: string; name: string; image: boolean } & (
  { state: "loading" } | { state: "ready"; attachment: Attachment }
);

/**
 * How many of `incoming` (images or not, in order) fit beside `current`, and
 * what to say about the rest.
 */
export function admit(
  current: readonly { image: boolean }[],
  incoming: readonly { image: boolean }[],
): { take: boolean[]; refused: string | null } {
  let images = current.filter((d) => d.image).length;
  let all = current.length;
  let refused: string | null = null;
  const take = incoming.map((i) => {
    if (all >= MAX_ATTACHMENTS) {
      refused = `Up to ${MAX_ATTACHMENTS} attachments a message.`;
      return false;
    }
    if (i.image && images >= MAX_IMAGES) {
      refused = `Up to ${MAX_IMAGES} images a message.`;
      return false;
    }
    all++;
    if (i.image) images++;
    return true;
  });
  return { take, refused };
}

/** Megabytes, for a notice. */
const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("couldn't read it"));
    reader.readAsDataURL(blob);
  });
}

/** Decode an image WebKit knows (HEIC and TIFF included). The page's CSP allows data: images, not blob: ones. */
async function decode(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number }> {
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, width: bitmap.width, height: bitmap.height };
  } catch {
    const img = new Image();
    img.src = `data:${blob.type};base64,${await base64(blob)}`;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight };
  }
}

function encode(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("couldn't encode it"))), type, quality),
  );
}

/**
 * An image as Claude gets it: as it is when the API takes it, else fitted to
 * `FIT` and re-encoded (PNG, or JPEG when the PNG is too heavy). Throws when
 * it can't be decoded.
 */
export async function imageAttachment(blob: Blob, path?: string): Promise<ImageAttachment> {
  const { source, width, height } = await decode(blob);
  const at = path ? { path } : {};
  if (SENDABLE.has(blob.type) && blob.size <= MAX_IMAGE_BYTES && Math.max(width, height) <= FIT)
    return { kind: "image", mediaType: blob.type, data: await base64(blob), ...at };
  const scale = Math.min(1, FIT / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  let out = await encode(canvas, "image/png");
  if (out.size > MAX_IMAGE_BYTES) {
    // JPEG has no transparency: put it on white.
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const q of [0.85, 0.7, 0.5]) {
      out = await encode(canvas, "image/jpeg", q);
      if (out.size <= MAX_IMAGE_BYTES) break;
    }
  }
  return { kind: "image", mediaType: out.type || "image/png", data: await base64(out), ...at };
}

let ids = 0;

/**
 * The composer's attachments: add dropped or pasted files, remove one, take
 * them all to send. `notice` says what couldn't be attached, until the next
 * change.
 */
export function useDraftAttachments() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  // The latest list, for admitting what arrives while others are still read.
  const current = useRef<Draft[]>([]);
  const update = useCallback((f: (d: Draft[]) => Draft[]) => {
    current.current = f(current.current);
    setDrafts(current.current);
  }, []);

  /** Admit `incoming`, then fill each in as it's read; a failed one is dropped with a notice. */
  const add = useCallback(
    (incoming: { name: string; image: boolean; read: () => Promise<Attachment> }[]) => {
      const { take, refused } = admit(current.current, incoming);
      setNotice(refused);
      const taken = incoming.filter((_, i) => take[i]).map((i) => ({ ...i, id: `att${++ids}` }));
      update((d) => [...d, ...taken.map(({ id, name, image }): Draft => ({ id, name, image, state: "loading" }))]);
      for (const t of taken)
        t.read().then(
          (attachment) =>
            update((d) =>
              d.map((x) =>
                x.id === t.id ? { id: t.id, name: t.name, image: t.image, state: "ready", attachment } : x,
              ),
            ),
          (e: unknown) => {
            update((d) => d.filter((x) => x.id !== t.id));
            setNotice(`Couldn't attach ${t.name}: ${e instanceof Error ? e.message : String(e)}`);
          },
        );
    },
    [update],
  );

  /** Files by path (dropped, or copied in Finder). Images are read and sent as images; others by path. */
  const addPaths = useCallback(
    async (paths: string[]) => {
      let infos;
      try {
        infos = await nativeFiles.info(paths);
      } catch (e) {
        setNotice(`Couldn't attach: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const missing = paths.length - infos.length;
      add(
        infos.map((f) => {
          const type = f.dir ? null : imageTypeOf(f.path);
          const asFile = async (): Promise<Attachment> => ({
            kind: "file",
            path: f.path,
            ...(f.dir ? { dir: true } : {}),
          });
          if (!type || f.size > MAX_IMAGE_FILE) return { name: nameOf(f.path), image: false, read: asFile };
          return {
            name: nameOf(f.path),
            image: true,
            // One WebKit can't decode goes as a file, by its path.
            read: () =>
              nativeFiles
                .bytes(f.path)
                .then((bytes) => imageAttachment(new Blob([bytes], { type }), f.path))
                .catch(asFile),
          };
        }),
      );
      if (missing > 0) setNotice(`Couldn't find ${missing === 1 ? "one of them" : `${missing} of them`}.`);
    },
    [add],
  );

  /** Images pasted with no file behind them (a screenshot on the clipboard). Anything else is refused. */
  const addImages = useCallback(
    (files: File[]) => {
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (images.length < files.length) setNotice("Only images can be pasted; drop other files instead.");
      const big = images.filter((f) => f.size > MAX_IMAGE_FILE);
      if (big.length)
        setNotice(`${big[0].name || "That image"} is too large (${mb(big[0].size)}; up to ${mb(MAX_IMAGE_FILE)}).`);
      const ok = images.filter((f) => f.size <= MAX_IMAGE_FILE);
      if (ok.length)
        add(ok.map((f) => ({ name: f.name || "Pasted image", image: true, read: () => imageAttachment(f) })));
    },
    [add],
  );

  const remove = useCallback(
    (id: string) => {
      setNotice(null);
      update((d) => d.filter((x) => x.id !== id));
    },
    [update],
  );

  const clear = useCallback(() => {
    setNotice(null);
    update(() => []);
  }, [update]);

  const loading = drafts.some((d) => d.state === "loading");
  const ready = drafts.flatMap((d) => (d.state === "ready" ? [d.attachment] : []));
  return { drafts, notice, loading, ready, addPaths, addImages, remove, clear };
}
