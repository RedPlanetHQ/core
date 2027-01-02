import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { env, createAgent, exaSearch } = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  createAgent: vi.fn(),
  exaSearch: vi.fn(),
}));

vi.mock("~/env.server", () => ({ env }));
vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("~/lib/model.server", () => ({ createAgent }));
vi.mock("~/services/llm-provider.server", () => ({
  resolveModelForWorkspace: async () => ({ modelId: "test/model" }),
}));
vi.mock("exa-js", () => ({
  default: class {
    searchAndContents = exaSearch;
  },
}));

import { runWebExplorer } from "~/services/agent/explorers/web-explorer";

const fetchMock = vi.fn();

/** Runs the explorer with an agent that searches once and returns the tool output. */
async function explore(keys: Record<string, string>) {
  Object.assign(env, keys);
  createAgent.mockImplementation((_model, _prompt, tools) => ({
    generate: async (query: string) => ({
      text: await tools.web_search.execute({ query, numResults: 5, useAutoprompt: true }),
    }),
  }));
  return runWebExplorer("core");
}

beforeEach(() => {
  for (const key of Object.keys(env)) delete env[key];
  createAgent.mockReset();
  exaSearch.mockReset().mockResolvedValue({ results: [] });
  fetchMock.mockReset().mockImplementation(
    async () => new Response(JSON.stringify({ results: [], organic_results: [] }))
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runWebExplorer backend", () => {
  it("prefers Exa when every key is set", async () => {
    await explore({ EXA_API_KEY: "e", KEENABLE_API_KEY: "k", SEARCHAPI_API_KEY: "s" });
    expect(exaSearch).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Object.keys(createAgent.mock.calls[0][2])).toEqual(["web_search", "get_page_contents"]);
  });

  it("prefers Keenable over SearchApi", async () => {
    await explore({ KEENABLE_API_KEY: "k", SEARCHAPI_API_KEY: "s" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.keenable.ai/v1/search");
    expect(Object.keys(createAgent.mock.calls[0][2])).toEqual(["web_search", "get_page_contents"]);
  });

  it("runs search-only with SearchApi, without offering get_page_contents", async () => {
    const result = await explore({ SEARCHAPI_API_KEY: "s" });
    expect(result).toMatchObject({ success: true, data: "No results found" });
    expect(fetchMock.mock.calls[0][0]).toContain("https://www.searchapi.io/api/v1/search?");
    const [, prompt, tools] = createAgent.mock.calls[0];
    expect(Object.keys(tools)).toEqual(["web_search"]);
    expect(prompt).not.toContain("get_page_contents");
  });

  it("stays off without a key", async () => {
    const result = await explore({});
    expect(result).toMatchObject({ success: false, error: "Web search not configured" });
    expect(createAgent).not.toHaveBeenCalled();
  });
});
