type ChatType = "direct" | "group" | "channel";

export type CognizMemoryConfig = {
  apiKey: string;
  baseUrl: string;
  defaultProjectId: string;
  defaultProjectName?: string;
  autoRecall: boolean;
  autoCapture: boolean;
  scopeChatTypes: ChatType[];
  recallLimit: number;
  recallMinScore: number;
  recallMaxChars: number;
  captureMaxChars: number;
  timeoutMs: number;
};

const DEFAULT_BASE_URL = "https://cogniz.online/wp-json/memory/v1";
const DEFAULT_PROJECT_ID = "openclaw";
const DEFAULT_PROJECT_NAME = "OpenClaw";
const DEFAULT_RECALL_LIMIT = 3;
const DEFAULT_RECALL_MIN_SCORE = 0.35;
const DEFAULT_RECALL_MAX_CHARS = 2000;
const DEFAULT_CAPTURE_MAX_CHARS = 500;
const DEFAULT_TIMEOUT_MS = 10_000;

function assertAllowedKeys(value: Record<string, unknown>, allowed: string[], label: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) {
    return;
  }
  throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
}

function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, envVar) => {
    const envValue = process.env[String(envVar)];
    if (!envValue) {
      throw new Error(`Environment variable ${String(envVar)} is not set`);
    }
    return envValue;
  });
}

function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim() || DEFAULT_BASE_URL;
  const withoutTrailing = trimmed.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(withoutTrailing)) {
    throw new Error(`baseUrl must start with http:// or https:// (got: ${trimmed})`);
  }
  return withoutTrailing;
}

function normalizeChatTypes(raw: unknown): ChatType[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return ["direct"];
  }
  const set = new Set<ChatType>();
  for (const entry of raw) {
    if (entry === "direct" || entry === "group" || entry === "channel") {
      set.add(entry);
    }
  }
  return set.size > 0 ? Array.from(set) : ["direct"];
}

function readNumber(raw: unknown, fallback: number, opts?: { min?: number; max?: number }): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  const min = opts?.min;
  const max = opts?.max;
  const clampedMin = typeof min === "number" ? Math.max(min, n) : n;
  const clamped = typeof max === "number" ? Math.min(max, clampedMin) : clampedMin;
  return Math.floor(clamped);
}

export function parseCognizMemoryConfig(value: unknown): CognizMemoryConfig {
  // Allow omitting config entirely when apiKey/baseUrl are provided via env vars.
  if (!value) {
    value = {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("cogniz-memory: config must be an object");
  }
  const cfg = value as Record<string, unknown>;
  assertAllowedKeys(
    cfg,
    [
      "apiKey",
      "baseUrl",
      "defaultProjectId",
      "defaultProjectName",
      "autoRecall",
      "autoCapture",
      "scopeChatTypes",
      "recallLimit",
      "recallMinScore",
      "recallMaxChars",
      "captureMaxChars",
      "timeoutMs",
    ],
    "cogniz-memory config",
  );

  const baseUrl = normalizeBaseUrl(typeof cfg.baseUrl === "string" ? cfg.baseUrl : undefined);

  const apiKeyRaw =
    typeof cfg.apiKey === "string" && cfg.apiKey.trim()
      ? cfg.apiKey.trim()
      : (process.env.COGNIZ_API_KEY ?? "").trim();
  const apiKey = resolveEnvVars(apiKeyRaw);
  if (!apiKey) {
    throw new Error(
      "cogniz-memory: missing apiKey. Set plugins.entries.cogniz-memory.config.apiKey or COGNIZ_API_KEY.",
    );
  }

  const defaultProjectId =
    typeof cfg.defaultProjectId === "string" && cfg.defaultProjectId.trim()
      ? cfg.defaultProjectId.trim()
      : DEFAULT_PROJECT_ID;
  const defaultProjectName =
    typeof cfg.defaultProjectName === "string" && cfg.defaultProjectName.trim()
      ? cfg.defaultProjectName.trim()
      : DEFAULT_PROJECT_NAME;

  const recallLimit = readNumber(cfg.recallLimit, DEFAULT_RECALL_LIMIT, { min: 1, max: 20 });
  const recallMinScore =
    typeof cfg.recallMinScore === "number" && Number.isFinite(cfg.recallMinScore)
      ? Math.max(0, Math.min(1, cfg.recallMinScore))
      : DEFAULT_RECALL_MIN_SCORE;
  const recallMaxChars = readNumber(cfg.recallMaxChars, DEFAULT_RECALL_MAX_CHARS, {
    min: 200,
    max: 20_000,
  });
  const captureMaxChars = readNumber(cfg.captureMaxChars, DEFAULT_CAPTURE_MAX_CHARS, {
    min: 100,
    max: 10_000,
  });
  const timeoutMs = readNumber(cfg.timeoutMs, DEFAULT_TIMEOUT_MS, { min: 1000, max: 120_000 });

  return {
    apiKey,
    baseUrl,
    defaultProjectId,
    defaultProjectName,
    autoRecall: cfg.autoRecall !== false,
    autoCapture: cfg.autoCapture === true,
    scopeChatTypes: normalizeChatTypes(cfg.scopeChatTypes),
    recallLimit,
    recallMinScore,
    recallMaxChars,
    captureMaxChars,
    timeoutMs,
  };
}
