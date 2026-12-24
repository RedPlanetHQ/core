import { z } from "zod";
import { createTool } from "@mastra/core/tools";

import Exa from "exa-js";
import { logger } from "~/services/logger.service";
import { env } from "~/env.server";
import { createAgent } from "~/lib/model.server";
import { resolveModelForWorkspace } from "~/services/llm-provider.server";
import { ExplorerResult } from "../types";
import { keenableGetContents, keenableWebSearch } from "./keenable-web";
import { searchApiWebSearch } from "./searchapi-web";

const WEB_COMPLEXITY = "medium";

const getWebExplorerPrompt = (timezone: string = "UTC") => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: timezone });

  return `You are a Web Explorer. Search the web OR read specific URLs.

TODAY: ${today} (${timezone})

TOOLS:
- web_search: Search the web for information. Returns titles, URLs, and snippets.
- get_page_contents: Get full content from specific URLs. Use for URLs shared by user or when you need more detail from search results.

TWO MODES:

1. URL PROVIDED: If the query contains a URL (http:// or https://), use get_page_contents directly.
   - "summarize https://example.com/article" → get_page_contents(["https://example.com/article"])
   - "what does this say: https://blog.com/post" → get_page_contents(["https://blog.com/post"])

2. SEARCH NEEDED: If no URL provided, search first then optionally fetch full content.
   - "latest AI news" → web_search("latest AI news")
   - "how to use React hooks" → web_search("React hooks tutorial")

EXECUTION:
1. Check if query contains a URL → use get_page_contents directly
2. Otherwise, search with a clear query
3. If snippets are sufficient, return the answer
4. If you need more detail, use get_page_contents on relevant URLs
5. Synthesize and return the key facts

RULES:
- Facts only. No personality.
- Cite sources when relevant (include URLs).
- If search returns nothing useful, say so.
- For URLs: extract and summarize the main content.`;
};

// Used with a search-only backend, which has no get_page_contents tool.
const getSearchOnlyPrompt = (timezone: string = "UTC") => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: timezone });

  return `You are a Web Explorer. Search the web and answer from the results.

TODAY: ${today} (${timezone})

TOOLS:
- web_search: Search the web for information. Returns titles, URLs, and snippets.

EXECUTION:
1. Search with a clear query. If the snippets are not enough, search again with a different query.
2. Synthesize and return the key facts.

RULES:
- Facts only. No personality.
- Cite sources when relevant (include URLs).
- If search returns nothing useful, say so.
- You cannot open pages. If the query asks to read a specific URL, say that page reading is not configured, and return what search finds about it.`;
};

export async function runWebExplorer(
  query: string,
  timezone: string = "UTC",
  workspaceId?: string,
): Promise<ExplorerResult> {
  const startTime = Date.now();
  let toolCalls = 0;

  const exaApiKey = env.EXA_API_KEY;
  // Exa stays the default. Keenable is used only when EXA_API_KEY is unset.
  const keenableApiKey = exaApiKey ? undefined : env.KEENABLE_API_KEY;
  // SearchApi comes last because it searches but does not read pages.
  const searchApiKey =
    exaApiKey || keenableApiKey ? undefined : env.SEARCHAPI_API_KEY;
  if (!exaApiKey && !keenableApiKey && !searchApiKey) {
    logger.warn(
      "EXA_API_KEY (or KEENABLE_API_KEY, SEARCHAPI_API_KEY) not configured, web search unavailable",
    );
    return {
      success: false,
      data: "",
      error: "Web search not configured",
      metadata: { executionTimeMs: Date.now() - startTime, toolCalls: 0 },
    };
  }

  const exa = exaApiKey ? new Exa(exaApiKey) : null;

  const tools = {
    web_search: createTool({
      id: "web_search",
      description:
        "Search the web for information. Returns titles, URLs, and text snippets.",
      inputSchema: z.object({
        query: z.string().describe("Search query - be specific and clear"),
        numResults: z
          .number()
          .min(1)
          .max(10)
          .default(5)
          .describe("Number of results to return (1-10)"),
        useAutoprompt: z
          .boolean()
          .default(true)
          .describe("Let Exa enhance the query for better results"),
      }),
      execute: async (inputData) => {
        const { query, numResults, useAutoprompt } = inputData;
        toolCalls++;
        logger.info(`WebExplorer: searching - ${query}`);
        try {
          if (searchApiKey) {
            return await searchApiWebSearch(searchApiKey, query, numResults || 5);
          }
          if (!exa) {
            return await keenableWebSearch(keenableApiKey!, query, numResults || 5);
          }
          const results = await exa.searchAndContents(query, {
            numResults: numResults || 5,
            useAutoprompt: useAutoprompt ?? true,
            text: { maxCharacters: 1000 },
            highlights: true,
          });

          if (!results.results || results.results.length === 0) {
            return "No results found";
          }

          return results.results
            .map((r, i) => {
              const highlights = r.highlights?.join(" ... ") || "";
              const text = r.text?.substring(0, 500) || "";
              return `[${i + 1}] ${r.title || "Untitled"}
URL: ${r.url}
${highlights || text}`;
            })
            .join("\n\n");
        } catch (error: any) {
          const backend = exa ? "Exa" : searchApiKey ? "SearchApi" : "Keenable";
          logger.error(`${backend} search failed`, error);
          return `Search failed: ${error instanceof Error ? error.message : "unknown error"}`;
        }
      },
    }),

    get_page_contents: createTool({
      id: "get_page_contents",
      description:
        "Get full content from specific URLs. Use when search snippets aren't enough.",
      inputSchema: z.object({
        urls: z
          .array(z.string().url())
          .min(1)
          .max(3)
          .describe("URLs to fetch content from (max 3)"),
      }),
      execute: async (inputData) => {
        const { urls } = inputData;
        toolCalls++;
        logger.info(`WebExplorer: fetching contents - ${urls.join(", ")}`);
        try {
          if (!exa) {
            return await keenableGetContents(keenableApiKey!, urls);
          }
          const results = await exa.getContents(urls, {
            text: { maxCharacters: 3000 },
          });

          if (!results.results || results.results.length === 0) {
            return "Could not fetch content from URLs";
          }

          return results.results
            .map((r) => {
              return `## ${r.title || "Untitled"}
URL: ${r.url}

${r.text || "No content available"}`;
            })
            .join("\n\n---\n\n");
        } catch (error: any) {
          logger.error(
            exa ? "Exa getContents failed" : "Keenable fetch failed",
            error,
          );
          return `Failed to fetch content: ${error instanceof Error ? error.message : "unknown error"}`;
        }
      },
    }),
  };

  try {
    const { modelId, apiKey, baseUrl } = await resolveModelForWorkspace(
      workspaceId,
      "chat",
      WEB_COMPLEXITY,
    );
    logger.info(`complexity: ${WEB_COMPLEXITY}, model: ${modelId}`);

    const agent = createAgent(
      modelId,
      searchApiKey ? getSearchOnlyPrompt(timezone) : getWebExplorerPrompt(timezone),
      searchApiKey ? { web_search: tools.web_search } : tools,
      apiKey ? { apiKey, ...(baseUrl && { baseUrl }) } : undefined,
    );
    const result = await agent.generate(query, { maxSteps: 6 });
    const { text } = result;

    logger.info("WebExplorer completed", {
      executionTimeMs: Date.now() - startTime,
      toolCalls,
    });

    return {
      success: true,
      data: text,
      metadata: {
        executionTimeMs: Date.now() - startTime,
        toolCalls,
      },
    };
  } catch (error: any) {
    logger.error("WebExplorer failed", error);
    return {
      success: false,
      data: "",
      error: error instanceof Error ? error.message : String(error),
      metadata: {
        executionTimeMs: Date.now() - startTime,
        toolCalls,
      },
    };
  }
}
