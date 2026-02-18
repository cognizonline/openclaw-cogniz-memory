import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { Type } from "@sinclair/typebox";
import { createCognizClient } from "./src/cogniz-client.js";
import { parseCognizMemoryConfig } from "./src/config.js";
import { deriveChatTypeFromSessionKey, formatRelevantMemoriesContext, shouldCaptureText } from "./src/format.js";
import { createPersistentDedupe } from "./src/persistent-dedupe.js";

const plugin = {
  id: "cogniz-memory",
  name: "Cogniz Memory",
  description: "Cogniz Memory Platform integration (cloud memory + optional auto recall/capture).",

  register(api: OpenClawPluginApi) {
    const cfg = parseCognizMemoryConfig(api.pluginConfig);
    const client = createCognizClient({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
    });

    const stateDir = api.runtime.state.resolveStateDir();
    const dedupe = createPersistentDedupe({
      filePath: client.paths.joinState(stateDir, "cogniz-memory", "dedupe.json"),
      ttlMs: 30 * 24 * 60 * 60 * 1000,
      maxSize: 10_000,
      logger: api.logger,
    });

    // ---------------------------------------------------------------------
    // Tools (manual control)
    // ---------------------------------------------------------------------

    api.registerTool({
      name: "cogniz_store_memory",
      label: "Cogniz: Store Memory",
      description: "Store a memory in Cogniz (project-scoped).",
      parameters: Type.Object({
        content: Type.String({ description: "Memory content to store." }),
        project_id: Type.Optional(Type.String({ description: "Override project_id." })),
        project_name: Type.Optional(Type.String({ description: "Optional project_name." })),
        category: Type.Optional(Type.String({ description: "Optional category." })),
        metadata: Type.Optional(Type.Unknown({ description: "Optional metadata object." })),
      }),
      async execute(_toolCallId, params) {
        const content = typeof params.content === "string" ? params.content : "";
        if (!content.trim()) {
          throw new Error("content is required");
        }

        const projectId =
          typeof params.project_id === "string" && params.project_id.trim()
            ? params.project_id.trim()
            : cfg.defaultProjectId;
        const projectName =
          typeof params.project_name === "string" && params.project_name.trim()
            ? params.project_name.trim()
            : cfg.defaultProjectName;
        const category =
          typeof params.category === "string" && params.category.trim()
            ? params.category.trim()
            : undefined;
        const metadata =
          params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
            ? (params.metadata as Record<string, unknown>)
            : undefined;

        const res = await client.store({
          content,
          projectId,
          projectName,
          category,
          metadata,
        });

        const memoryId = res.memory_id || res.memoryId || "unknown";
        return {
          content: [{ type: "text", text: `Stored memory: ${memoryId}` }],
          details: res,
        };
      },
    });

    api.registerTool({
      name: "cogniz_search_memories",
      label: "Cogniz: Search Memories",
      description: "Search memories in Cogniz using semantic search.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query." }),
        project_id: Type.Optional(Type.String({ description: "Optional project_id filter." })),
        limit: Type.Optional(Type.Number({ description: "Max results (default: 10)." })),
        category: Type.Optional(Type.String({ description: "Optional category filter." })),
      }),
      async execute(_toolCallId, params) {
        const query = typeof params.query === "string" ? params.query : "";
        if (!query.trim()) {
          throw new Error("query is required");
        }
        const projectId =
          typeof params.project_id === "string" && params.project_id.trim()
            ? params.project_id.trim()
            : undefined;
        const limit = typeof params.limit === "number" && params.limit > 0 ? params.limit : 10;
        const category =
          typeof params.category === "string" && params.category.trim()
            ? params.category.trim()
            : undefined;

        const res = await client.search({
          query,
          projectId: projectId,
          limit,
          category,
        });

        const results = res.results ?? [];
        const lines = results
          .slice(0, limit)
          .map((r: Record<string, unknown>, i: number) => {
            const id = String(r.memory_id ?? r.memoryId ?? "");
            const scoreRaw = r.relevance_score ?? r.relevanceScore ?? r.relevance ?? r.score;
            const score =
              typeof scoreRaw === "number" && Number.isFinite(scoreRaw) ? scoreRaw : undefined;
            const content = String(r.content ?? r.text ?? r.snippet ?? "");
            const preview = content.replace(/\s+/g, " ").trim().slice(0, 140);
            const scoreText = typeof score === "number" ? ` (score=${score.toFixed(2)})` : "";
            return `${i + 1}. ${preview}${id ? ` (id=${id})` : ""}${scoreText}`;
          });

        return {
          content: [
            {
              type: "text",
              text: lines.length > 0 ? lines.join("\n") : "No results.",
            },
          ],
          details: res,
        };
      },
    });

    api.registerTool({
      name: "cogniz_get_stats",
      label: "Cogniz: Get Stats",
      description: "Get current usage stats from Cogniz.",
      parameters: Type.Object({}),
      async execute() {
        const res = await client.stats();
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      },
    });

    api.registerTool({
      name: "cogniz_list_projects",
      label: "Cogniz: List Projects",
      description: "List projects in Cogniz.",
      parameters: Type.Object({}),
      async execute() {
        const res = await client.projects();
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      },
    });

    // ---------------------------------------------------------------------
    // Hooks (optional automation)
    // ---------------------------------------------------------------------

    if (cfg.autoRecall) {
      api.on("before_prompt_build", async (event, ctx) => {
        const chatType = deriveChatTypeFromSessionKey(ctx.sessionKey);
        if (!cfg.scopeChatTypes.includes(chatType)) {
          return;
        }

        const prompt = String(event.prompt ?? "").trim();
        if (prompt.length < 24) {
          return;
        }

        try {
          const search = await client.search({
            query: prompt.slice(0, 800),
            projectId: cfg.defaultProjectId,
            limit: cfg.recallLimit,
          });

          const rawResults = Array.isArray(search.results) ? search.results : [];
          const filtered = rawResults
            .map((r) => {
              const rr = r as Record<string, unknown>;
              const id = String(rr.memory_id ?? rr.memoryId ?? "");
              const scoreRaw = rr.relevance_score ?? rr.relevanceScore ?? rr.relevance ?? rr.score;
              const score = typeof scoreRaw === "number" ? scoreRaw : Number.NaN;
              const content = String(rr.content ?? rr.text ?? "");
              const createdAt = String(rr.stored_at ?? rr.created_at ?? rr.createdAt ?? "");
              return { id, score, content, createdAt };
            })
            // Some deployments don't return numeric relevance. If score is missing, still allow it.
            .filter((r) => Boolean(r.content) && (!Number.isFinite(r.score) || r.score >= cfg.recallMinScore))
            .slice(0, cfg.recallLimit);

          if (filtered.length === 0) {
            return;
          }

          const context = formatRelevantMemoriesContext(filtered, {
            maxChars: cfg.recallMaxChars,
          });
          if (!context) {
            return;
          }

          return { prependContext: context };
        } catch (err) {
          api.logger.warn?.(`cogniz-memory: auto-recall failed: ${String(err)}`);
          return;
        }
      });
    }

    if (cfg.autoCapture) {
      api.on("agent_end", async (event, ctx) => {
        const chatType = deriveChatTypeFromSessionKey(ctx.sessionKey);
        if (!cfg.scopeChatTypes.includes(chatType)) {
          return;
        }
        if (!event.success || !Array.isArray(event.messages) || event.messages.length === 0) {
          return;
        }

        // Collect likely user-authored texts (avoid self-poisoning).
        const texts: string[] = [];
        for (const msg of event.messages) {
          if (!msg || typeof msg !== "object") continue;
          const msgObj = msg as Record<string, unknown>;
          if (msgObj.role !== "user") continue;
          const content = msgObj.content;
          if (typeof content === "string") {
            texts.push(content);
            continue;
          }
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const b = block as Record<string, unknown>;
              if (b.type === "text" && typeof b.text === "string") {
                texts.push(b.text);
              }
            }
          }
        }

        const capturable = texts
          .map((t) => t.trim())
          .filter((t) => shouldCaptureText(t, { maxChars: cfg.captureMaxChars }))
          .slice(0, 3);

        for (const text of capturable) {
          const seen = await dedupe.checkAndMark(text);
          if (seen) {
            continue;
          }
          try {
            await client.store({
              content: text,
              projectId: cfg.defaultProjectId,
              projectName: cfg.defaultProjectName,
              category: "openclaw_capture",
              metadata: {
                source: "openclaw",
                agentId: ctx.agentId,
                sessionKey: ctx.sessionKey,
                provider: ctx.messageProvider,
              },
            });
          } catch (err) {
            api.logger.warn?.(`cogniz-memory: auto-capture failed: ${String(err)}`);
          }
        }
      });
    }
  },
};

export default plugin;
