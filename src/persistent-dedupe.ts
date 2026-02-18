import crypto from "node:crypto";
import { readJsonFileWithFallback, writeJsonFileAtomically } from "openclaw/plugin-sdk";

type DedupeFileV1 = {
  version: 1;
  entries: Record<string, number>;
};

type LoggerLike = {
  warn?: (message: string) => void;
};

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function pruneEntries(params: { entries: Map<string, number>; ttlMs: number; maxSize: number; now: number }) {
  const cutoff = params.ttlMs > 0 ? params.now - params.ttlMs : undefined;
  if (cutoff !== undefined) {
    for (const [key, ts] of params.entries.entries()) {
      if (ts < cutoff) {
        params.entries.delete(key);
      }
    }
  }
  // Keep most-recently-touched items only.
  if (params.maxSize > 0 && params.entries.size > params.maxSize) {
    const sorted = Array.from(params.entries.entries()).sort((a, b) => a[1] - b[1]);
    const toDrop = sorted.slice(0, Math.max(0, sorted.length - params.maxSize));
    for (const [key] of toDrop) {
      params.entries.delete(key);
    }
  }
}

export function createPersistentDedupe(params: {
  filePath: string;
  ttlMs: number;
  maxSize: number;
  logger?: LoggerLike;
}) {
  let loaded = false;
  let entries = new Map<string, number>();
  let saving: Promise<void> | null = null;
  let dirty = false;

  const load = async () => {
    if (loaded) return;
    loaded = true;
    const { value } = await readJsonFileWithFallback<DedupeFileV1>(
      params.filePath,
      { version: 1, entries: {} },
    );
    const next = new Map<string, number>();
    for (const [k, v] of Object.entries(value.entries ?? {})) {
      if (typeof v === "number" && Number.isFinite(v)) {
        next.set(k, v);
      }
    }
    entries = next;
    pruneEntries({ entries, ttlMs: params.ttlMs, maxSize: params.maxSize, now: Date.now() });
  };

  const flush = async () => {
    if (!dirty) return;
    if (saving) return saving;
    const payload: DedupeFileV1 = { version: 1, entries: Object.fromEntries(entries.entries()) };
    saving = writeJsonFileAtomically(params.filePath, payload)
      .catch((err) => {
        params.logger?.warn?.(`cogniz-memory: dedupe write failed: ${String(err)}`);
      })
      .finally(() => {
        saving = null;
      });
    dirty = false;
    return saving;
  };

  return {
    /**
     * Returns true if the text has been seen recently. Always records the text hash.
     */
    async checkAndMark(text: string): Promise<boolean> {
      await load();
      const now = Date.now();
      const key = sha256Hex(text);
      const prev = entries.get(key);
      const seen = prev !== undefined && (params.ttlMs <= 0 || now - prev < params.ttlMs);
      entries.delete(key);
      entries.set(key, now);
      pruneEntries({ entries, ttlMs: params.ttlMs, maxSize: params.maxSize, now });
      dirty = true;
      void flush();
      return seen;
    },
  };
}
