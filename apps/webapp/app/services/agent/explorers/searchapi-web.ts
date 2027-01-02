/**
 * SearchApi backend for the Web Explorer, used only when neither EXA_API_KEY
 * nor KEENABLE_API_KEY is set. Plain fetch, no SDK. It covers search only, so
 * the explorer runs without get_page_contents. The output string matches the
 * Exa path.
 */

const SEARCHAPI_URL = "https://www.searchapi.io/api/v1/search";
const SEARCHAPI_TIMEOUT_MS = 60_000;
const SEARCHAPI_NO_RESULTS = "Google didn't return any results.";

type SearchApiHit = {
  title?: string;
  link?: string;
  snippet?: string;
  domain?: string;
};

function isGoogleRedirect(link: string): boolean {
  try {
    const { hostname, pathname } = new URL(link);
    return /^(www\.)?google\.com$/.test(hostname) && pathname === "/goto";
  } catch {
    return false;
  }
}

/** Google often returns a redirect link, so name the site it leads to. */
function formatTitle(hit: SearchApiHit): string {
  const title = hit.title || "Untitled";
  return hit.domain && isGoogleRedirect(hit.link!) ? `${title} (${hit.domain})` : title;
}

export async function searchApiWebSearch(
  apiKey: string,
  query: string,
  numResults: number
): Promise<string> {
  // fetch would quote an invalid header value, and so the key, in its error.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error("SEARCHAPI_API_KEY contains characters that are not valid in a header");
  }

  const params = new URLSearchParams({ engine: "google", q: query });
  const response = await fetch(`${SEARCHAPI_URL}?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(SEARCHAPI_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`SearchApi search failed (${response.status})`);
  }

  const data = await response.json().catch(() => null);
  if (data?.error === SEARCHAPI_NO_RESULTS) {
    return "No results found";
  }
  const status = data?.search_metadata?.status;
  if (!data || data.error || (status && status !== "Success")) {
    throw new Error(`SearchApi did not complete the search (${response.status})`);
  }

  const rows = data.organic_results ?? (status === "Success" ? [] : undefined);
  if (!Array.isArray(rows)) {
    throw new Error(`SearchApi returned an unexpected response (${response.status})`);
  }
  const hits: SearchApiHit[] = rows.filter((r: SearchApiHit) => r && r.link);
  if (rows.length > 0 && hits.length === 0) {
    throw new Error(`SearchApi returned results without links (${response.status})`);
  }
  if (hits.length === 0) {
    return "No results found";
  }

  return hits
    .slice(0, numResults)
    .map(
      (r, i) => `[${i + 1}] ${formatTitle(r)}
URL: ${r.link}
${r.snippet || ""}`
    )
    .join("\n\n");
}
