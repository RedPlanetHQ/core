import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchApiWebSearch } from "~/services/agent/explorers/searchapi-web";

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const success = { search_metadata: { status: "Success" } };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchApiWebSearch", () => {
  it("sends the key only in the header and formats results like the Exa path", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        ...success,
        organic_results: [
          { title: "React hooks", link: "https://react.dev/hooks", snippet: "Hooks let you", domain: "react.dev" },
          { title: "No link" },
          { link: "https://example.com" },
          { title: "Over the limit", link: "https://example.org" },
        ],
      })
    );

    const text = await searchApiWebSearch("sa-test", "react hooks & more", 2);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://www.searchapi.io/api/v1/search?engine=google&q=react+hooks+%26+more"
    );
    expect(init.headers).toEqual({ Authorization: "Bearer sa-test" });
    expect(text).toBe(
      "[1] React hooks\nURL: https://react.dev/hooks\nHooks let you\n\n" +
        "[2] Untitled\nURL: https://example.com\n"
    );
  });

  it("names the site behind a Google redirect when it is known", async () => {
    const link = "https://www.google.com/goto?url=abc";
    fetchMock.mockResolvedValue(
      jsonResponse({
        ...success,
        organic_results: [
          { title: "Guide", link, snippet: "a", domain: "react.dev" },
          { title: "Other", link, snippet: "b" },
        ],
      })
    );
    await expect(searchApiWebSearch("sa-test", "q", 5)).resolves.toBe(
      `[1] Guide (react.dev)\nURL: ${link}\na\n\n[2] Other\nURL: ${link}\nb`
    );
  });

  it.each([
    ["Google's no-results message", { error: "Google didn't return any results." }],
    ["an empty list", { organic_results: [] }],
    ["a finished search without a list", success],
  ])("returns the same empty message as the Exa path for %s", async (_name, body) => {
    fetchMock.mockResolvedValue(jsonResponse(body));
    await expect(searchApiWebSearch("sa-test", "q", 5)).resolves.toBe("No results found");
  });

  it.each([
    ["another error", { ...success, error: "secret detail", organic_results: [] }],
    ["an unfinished search", { search_metadata: { status: "Processing" }, organic_results: [] }],
    ["metadata without a status", { search_metadata: {} }],
    ["rows without links", { ...success, organic_results: [{ title: "No link" }] }],
    ["a list of the wrong type", { ...success, organic_results: "none" }],
  ])("fails on %s instead of reporting no results", async (_name, body) => {
    fetchMock.mockResolvedValue(jsonResponse(body));
    await expect(searchApiWebSearch("sa-test", "q", 5)).rejects.toThrow(
      /^SearchApi [a-z ]+ \(200\)$/
    );
  });

  it("fails on a 200 that is not JSON", async () => {
    fetchMock.mockResolvedValue(new Response("not json", { status: 200 }));
    await expect(searchApiWebSearch("sa-test", "q", 5)).rejects.toThrow("(200)");
  });

  it("reports the status of a rejected request without the response body", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "Invalid API key." }, 401));
    await expect(searchApiWebSearch("sa-test", "q", 5)).rejects.toThrow(
      /^SearchApi search failed \(401\)$/
    );
  });

  it("refuses a key that is not a valid header value without repeating it", async () => {
    await expect(searchApiWebSearch("sa-test\n", "q", 5)).rejects.toThrow(
      /^SEARCHAPI_API_KEY contains characters that are not valid in a header$/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
