/**
 * Unit tests for PgVectorProvider.getRecentEpisodes.
 *
 * The fake prisma applies where / orderBy / take the way findMany does, so the
 * tests check which rows come back and in what order, not the query shape.
 */
import { describe, expect, it } from "vitest";
import { PgVectorProvider } from "@core/providers";

type Row = {
  id: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  version: number;
  createdAt: Date;
};

const row = (n: number, overrides: Partial<Row> = {}): Row => ({
  id: `ep-${n}`,
  userId: "user-1",
  workspaceId: "ws-1",
  sessionId: "session-1",
  version: 1,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
  ...overrides,
});

const providerWith = (rows: Row[]) => {
  const findMany = async ({ where, orderBy, take }: any) => {
    const { id, ...equals } = where;
    const direction = orderBy.createdAt === "desc" ? -1 : 1;

    return rows
      .filter((r) => !id?.notIn?.includes(r.id))
      .filter((r) =>
        Object.entries(equals).every(
          ([key, value]) => r[key as keyof Row] === value,
        ),
      )
      .sort(
        (a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()),
      )
      .slice(0, take);
  };

  return new PgVectorProvider({
    prisma: { episodeEmbedding: { findMany } } as any,
  });
};

const ids = (episodes: { id: string }[]) => episodes.map((e) => e.id);

describe("PgVectorProvider.getRecentEpisodes", () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n));

  it("returns the newest episodes, oldest first, when there are more than the limit", async () => {
    const result = await providerWith(eight).getRecentEpisodes(
      "user-1",
      5,
      "session-1",
    );

    expect(ids(result)).toEqual(["ep-4", "ep-5", "ep-6", "ep-7", "ep-8"]);
  });

  it("returns every episode, oldest first, when there are no more than the limit", async () => {
    const provider = providerWith(eight);

    expect(
      ids(await provider.getRecentEpisodes("user-1", 8, "session-1")),
    ).toEqual(ids(eight));
    expect(
      ids(await provider.getRecentEpisodes("user-1", 20, "session-1")),
    ).toEqual(ids(eight));
  });

  it("fills the limit with the newest episodes that are not excluded", async () => {
    const result = await providerWith(eight).getRecentEpisodes(
      "user-1",
      3,
      "session-1",
      ["ep-8"],
    );

    expect(ids(result)).toEqual(["ep-5", "ep-6", "ep-7"]);
  });

  it("applies the session, version and workspace filters before the limit", async () => {
    const provider = providerWith([
      ...eight,
      row(9, { version: 2 }),
      row(10, { sessionId: "session-2" }),
      row(11, { workspaceId: "ws-2" }),
      row(12, { userId: "user-2" }),
    ]);

    const result = await provider.getRecentEpisodes(
      "user-1",
      2,
      "session-1",
      [],
      1,
      "ws-1",
    );

    expect(ids(result)).toEqual(["ep-7", "ep-8"]);
  });

  it("returns an empty list when nothing matches", async () => {
    expect(
      await providerWith([]).getRecentEpisodes("user-1", 5, "session-1"),
    ).toEqual([]);
  });
});
