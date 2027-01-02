import { describe, expect, it } from "vitest";
import { formatRecallAsMarkdown } from "~/services/search-v2/formatter";
import type { RecallFacets } from "~/services/search-v2/types";

const NO_DATA = "No data found";

const format = (facets: Partial<RecallFacets>) =>
  formatRecallAsMarkdown({
    facets: {
      topics: [],
      dateRange: { startTime: new Date("2026-01-01T00:00:00.000Z") },
      ...facets,
    },
  } as any);

describe("formatRecallAsMarkdown facets", () => {
  it("does not report missing data next to a summary", () => {
    const markdown = format({
      compactSessions: [
        { labelName: "Conversation", content: "Alice asked about a refund" },
      ],
    });

    expect(markdown).toContain("Alice asked about a refund");
    expect(markdown).not.toContain(NO_DATA);
  });

  it("does not report missing data next to a conversation count", () => {
    const markdown = format({
      stats: { totalEpisodes: 5, newFacts: 0, activeTopics: 1 },
    });

    expect(markdown).toContain("5 conversations");
    expect(markdown).not.toContain(NO_DATA);
  });

  it("reports missing data when nothing was found", () => {
    const markdown = format({
      compactSessions: [],
      stats: { totalEpisodes: 0, newFacts: 0, activeTopics: 0 },
    });

    expect(markdown).toContain(NO_DATA);
  });
});
