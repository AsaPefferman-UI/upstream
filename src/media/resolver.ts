import { registerLocalMediaAsset } from "../db/mutations";
import type { DatabasePort } from "../db/port";
import { getMediaAssetByFilename } from "../db/queries";
import type { MediaAssetRecord } from "../domain/item";
import type { GitHubGateway } from "../github/types";
import type { MediaStore } from "./opfs-store";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
};

export function extensionFromMime(mimeType: string): string {
  const clean = mimeType.toLowerCase().split(";")[0].trim();
  return MIME_TO_EXT[clean] || "png";
}

export function mimeFromFilename(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "png";
  return EXT_TO_MIME[ext] || "image/png";
}

export async function computeSha256Prefix(bytes: Uint8Array, length = 12): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, length);
}

export function encodeUint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export async function saveLocalMedia(db: DatabasePort, store: MediaStore, bytes: Uint8Array, mimeType: string, now = new Date()): Promise<MediaAssetRecord> {
  const ext = extensionFromMime(mimeType);
  const assetId = await computeSha256Prefix(bytes, 12);
  const filename = `${assetId}.${ext}`;
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const repoPath = `assets/${yyyy}/${mm}/${filename}`;
  const opfsPath = `/catch-media/${filename}`;

  await store.write(filename, bytes);

  return registerLocalMediaAsset(db, {
    assetId,
    filename,
    repoPath,
    mimeType: mimeType || mimeFromFilename(filename),
    byteSize: bytes.byteLength,
    opfsPath,
  });
}

export interface MediaUrlResolver {
  resolve(src: string): Promise<string | null>;
  revokeAll(): void;
}

const GITHUB_ASSET_PATH_RE = /github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(assets\/[^?#]+)/;

export function createMediaUrlResolver(db: DatabasePort, store: MediaStore, getClient: () => GitHubGateway | null): MediaUrlResolver {
  const cache = new Map<string, string>();
  const inflight = new Map<string, Promise<string | null>>();

  async function resolveInner(src: string): Promise<string | null> {
    if (cache.has(src)) return cache.get(src)!;

    if (src.startsWith("opfs://")) {
      const filename = src.slice("opfs://".length);
      const bytes = await store.read(filename);
      if (bytes) {
        const asset = await getMediaAssetByFilename(db, filename);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const url = URL.createObjectURL(new Blob([copy], { type: asset?.mimeType || mimeFromFilename(filename) }));
        cache.set(src, url);
        return url;
      }
      return null;
    }

    const ghMatch = src.match(GITHUB_ASSET_PATH_RE);
    if (ghMatch) {
      const repoPath = ghMatch[1];
      const filename = repoPath.split("/").pop() || "";
      if (filename) {
        const cached = await store.read(filename);
        if (cached) {
          const copy = new Uint8Array(cached.byteLength);
          copy.set(cached);
          const url = URL.createObjectURL(new Blob([copy], { type: mimeFromFilename(filename) }));
          cache.set(src, url);
          return url;
        }
      }

      const client = getClient();
      if (!client) return src;
      try {
        const bytes = await client.downloadRawMediaAsset(repoPath);
        if (filename) await store.write(filename, bytes);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const url = URL.createObjectURL(new Blob([copy], { type: mimeFromFilename(filename) }));
        cache.set(src, url);
        return url;
      } catch {
        return src;
      }
    }

    return src;
  }

  return {
    resolve(src: string): Promise<string | null> {
      const existing = inflight.get(src);
      if (existing) return existing;
      const promise = resolveInner(src).finally(() => inflight.delete(src));
      inflight.set(src, promise);
      return promise;
    },
    revokeAll(): void {
      for (const url of cache.values()) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
      cache.clear();
    },
  };
}
