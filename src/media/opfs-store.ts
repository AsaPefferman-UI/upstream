export interface MediaStore {
  write(filename: string, bytes: Uint8Array): Promise<void>;
  read(filename: string): Promise<Uint8Array | null>;
  remove(filename: string): Promise<void>;
  clear(): Promise<void>;
}

export const OPFS_MEDIA_DIR = "media";

export function createMemoryMediaStore(): MediaStore {
  const map = new Map<string, Uint8Array>();
  return {
    async write(filename, bytes) {
      map.set(filename, new Uint8Array(bytes));
    },
    async read(filename) {
      const data = map.get(filename);
      return data ? new Uint8Array(data) : null;
    },
    async remove(filename) {
      map.delete(filename);
    },
    async clear() {
      map.clear();
    },
  };
}

export function createOpfsMediaStore(): MediaStore {
  const memoryFallback = createMemoryMediaStore();
  let dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

  function getDir(): Promise<FileSystemDirectoryHandle | null> {
    if (!dirPromise) {
      dirPromise = (async () => {
        try {
          if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
          const root = await navigator.storage.getDirectory();
          return await root.getDirectoryHandle(OPFS_MEDIA_DIR, { create: true });
        } catch {
          return null;
        }
      })();
    }
    return dirPromise;
  }

  return {
    async write(filename, bytes) {
      const dir = await getDir();
      if (!dir) {
        await memoryFallback.write(filename, bytes);
        return;
      }
      const handle = await dir.getFileHandle(filename, { create: true });
      const writable = await handle.createWritable();
      try {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        await writable.write(copy);
      } finally {
        await writable.close();
      }
    },

    async read(filename) {
      const dir = await getDir();
      if (!dir) return memoryFallback.read(filename);
      try {
        const handle = await dir.getFileHandle(filename);
        const file = await handle.getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null;
      }
    },

    async remove(filename) {
      const dir = await getDir();
      if (!dir) {
        await memoryFallback.remove(filename);
        return;
      }
      try {
        await dir.removeEntry(filename);
      } catch {
        // Ignore missing file
      }
    },

    async clear() {
      await memoryFallback.clear();
      const dir = await getDir();
      if (!dir) return;
      try {
        const names: string[] = [];
        for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
          names.push(name);
        }
        for (const name of names) {
          await dir.removeEntry(name).catch(() => undefined);
        }
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}
