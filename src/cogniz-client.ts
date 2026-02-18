import path from "node:path";

type StoreRequest = {
  content: string;
  projectId: string;
  projectName?: string;
  category?: string;
  metadata?: Record<string, unknown>;
};

type SearchRequest = {
  query: string;
  projectId?: string;
  limit?: number;
  category?: string;
};

type CognizClientParams = {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
};

class CognizApiError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "CognizApiError";
  }
}

function joinUrl(baseUrl: string, endpoint: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const ep = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `${base}${ep}`;
}

async function readJsonSafe(resp: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await resp.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function requestJson(params: {
  url: string;
  method: "GET" | "POST" | "DELETE";
  apiKey: string;
  timeoutMs: number;
  body?: unknown;
}): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.apiKey}`,
    "Content-Type": "application/json",
  };

  const resp = await fetch(params.url, {
    method: params.method,
    headers,
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: AbortSignal.timeout(params.timeoutMs),
  });

  const json = await readJsonSafe(resp);
  if (!resp.ok) {
    const msg =
      (json?.error && typeof json.error === "object" && "message" in json.error
        ? String((json.error as Record<string, unknown>).message)
        : json?.message
          ? String(json.message)
          : resp.statusText) || `HTTP ${resp.status}`;
    throw new CognizApiError(msg, resp.status);
  }

  return json ?? { success: true };
}

export function createCognizClient(params: CognizClientParams) {
  const baseUrl = params.baseUrl.replace(/\/+$/, "");

  return {
    paths: {
      joinState: (...parts: string[]) => path.join(...parts),
    },

    store: async (req: StoreRequest) => {
      const body: Record<string, unknown> = {
        content: req.content,
        project_id: req.projectId,
      };
      if (req.projectName) body.project_name = req.projectName;
      if (req.category) body.category = req.category;
      if (req.metadata) body.metadata = req.metadata;
      return await requestJson({
        url: joinUrl(baseUrl, "/store"),
        method: "POST",
        apiKey: params.apiKey,
        timeoutMs: params.timeoutMs,
        body,
      });
    },

    search: async (req: SearchRequest) => {
      // The live Cogniz API exposes semantic search as a GET with query params.
      // (Older docs used POST; keep this implementation aligned with /wp-json/memory/v1.)
      const url = new URL(joinUrl(baseUrl, "/search"));
      url.searchParams.set("query", req.query);
      if (typeof req.limit === "number") url.searchParams.set("limit", String(req.limit));
      if (req.projectId) url.searchParams.set("project_id", req.projectId);
      if (req.category) url.searchParams.set("category", req.category);
      return await requestJson({
        url: url.toString(),
        method: "GET",
        apiKey: params.apiKey,
        timeoutMs: params.timeoutMs,
      });
    },

    stats: async () => {
      // Some deployments may expose legacy /user-stats instead of /stats.
      try {
        return await requestJson({
          url: joinUrl(baseUrl, "/stats"),
          method: "GET",
          apiKey: params.apiKey,
          timeoutMs: params.timeoutMs,
        });
      } catch (err) {
        if (err instanceof CognizApiError && err.status === 404) {
          return await requestJson({
            url: joinUrl(baseUrl, "/user-stats"),
            method: "GET",
            apiKey: params.apiKey,
            timeoutMs: params.timeoutMs,
          });
        }
        throw err;
      }
    },

    projects: async () => {
      return await requestJson({
        url: joinUrl(baseUrl, "/projects"),
        method: "GET",
        apiKey: params.apiKey,
        timeoutMs: params.timeoutMs,
      });
    },
  };
}
