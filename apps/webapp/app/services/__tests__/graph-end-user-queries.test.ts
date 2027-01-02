import { describe, expect, it, vi } from "vitest";
import { createSearchV2Methods } from "@core/providers/src/graph/neo4j/domains/searchV2";
import { createStatementMethods } from "@core/providers/src/graph/neo4j/domains/statement";

const ALICE = "visitor:alice-abc123";
const BOB = "visitor:bob-def456";

const fakeCore = (rows: Record<string, unknown>[] = []) => ({
  runQuery: vi.fn(async (_query: string, _params?: object) =>
    rows.map((row) => ({ get: (key: string) => row[key] })),
  ),
});

describe("getEndUserIdsForStatements", () => {
  it("groups the endUserIds by statement and keeps a missing one as null", async () => {
    const core = fakeCore([
      { statementUuid: "s1", endUserId: ALICE },
      { statementUuid: "s1", endUserId: null },
      { statementUuid: "s2", endUserId: BOB },
    ]);

    const result = await createStatementMethods(
      core as any,
    ).getEndUserIdsForStatements(["s1", "s2"], "user-1", "workspace-1");

    expect(result).toEqual(
      new Map([
        ["s1", [ALICE, null]],
        ["s2", [BOB]],
      ]),
    );
    expect(core.runQuery).toHaveBeenCalledWith(expect.any(String), {
      statementUuids: ["s1", "s2"],
      userId: "user-1",
      workspaceId: "workspace-1",
    });
  });

  it("does not query without statements", async () => {
    const core = fakeCore();

    const result = await createStatementMethods(
      core as any,
    ).getEndUserIdsForStatements([], "user-1");

    expect(result.size).toBe(0);
    expect(core.runQuery).not.toHaveBeenCalled();
  });
});

describe("getEntitiesForFacets", () => {
  const nameFilter = "toLower(s.fact) CONTAINS toLower(subject.name)";
  const query = async (endUserIds?: string[]) => {
    const core = fakeCore();
    await createSearchV2Methods(core as any).getEntitiesForFacets({
      userId: "user-1",
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      endUserIds,
    });
    return core.runQuery.mock.calls[0][0];
  };

  it("limits entity names to those in the matched facts of an end user", async () => {
    expect(await query([ALICE])).toContain(nameFilter);
  });

  it("keeps the name of an entity that only the end user has", async () => {
    expect(await query([ALICE])).toContain("OR NOT EXISTS {");
  });

  it("returns every entity name without an end user filter", async () => {
    expect(await query()).not.toContain(nameFilter);
  });
});

describe("getTopicsForFacets", () => {
  const labelFilter = "WHERE labelId IN other.labelIds";
  const query = async (endUserIds?: string[], workspaceId?: string) => {
    const core = fakeCore();
    await createSearchV2Methods(core as any).getTopicsForFacets({
      userId: "user-1",
      workspaceId,
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      endUserIds,
    });
    return core.runQuery.mock.calls[0][0];
  };

  it("checks if labels are used for other end users", async () => {
    expect(await query([ALICE])).toContain(labelFilter);
  });

  it("checks the episodes of every account in the workspace", async () => {
    expect(await query([ALICE], "workspace-1")).toContain(
      "(other:Episode {workspaceId: $workspaceId})",
    );
  });

  it("stays within the account without a workspaceId", async () => {
    expect(await query([ALICE])).toContain("(other:Episode {userId: $userId})");
  });

  it("marks no label as shared without an end user filter", async () => {
    expect(await query()).toContain("false AS shared");
  });

  it("returns shared labels with their episode count", async () => {
    const core = fakeCore([
      { labelId: "label-1", episodeCount: { toNumber: () => 5 }, shared: true },
    ]);

    const topics = await createSearchV2Methods(core as any).getTopicsForFacets({
      userId: "user-1",
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      endUserIds: [ALICE],
    });

    expect(topics).toEqual([
      { labelId: "label-1", episodeCount: 5, shared: true },
    ]);
  });
});
