import { expect, it, vi } from "vitest";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { getSuggestIntegrationsTool } from "../tools/onboarding-tools";

vi.mock("~/env.server", () => ({
  env: { APP_ORIGIN: "https://core.example.org/" },
}));
vi.mock("~/services/logger.service", () => ({ logger: { info: vi.fn() } }));
vi.mock("~/db.server", () => ({
  prisma: {
    integrationDefinitionV2: {
      findMany: vi.fn(async () => [
        { id: "1", slug: "linear", name: "Linear", spec: {} },
      ]),
    },
  },
}));

const dashboard = { workspace: { name: "Sales", slug: "sales" } };

it.each(["whatsapp", "core"])(
  "provides connection guidance for %s",
  async (source) => {
    const tool = getSuggestIntegrationsTool(source, dashboard);
    const input = {
      picks: [{ slug: "linear", reason: "Track the team's issues" }],
    };
    const result = (await tool.execute!(input, {
      toolCallId: "1",
      messages: [],
    })) as {
      content: { text: string }[];
    };
    const payload = JSON.parse(result.content[0].text);
    expect(payload.cards[0].slug).toBe("linear");
    if (source === "whatsapp") {
      expect(payload.connectUrl).toBe(
        "https://core.example.org/home/integrations",
      );
      expect(payload.workspace).toEqual({ name: "Sales", slug: "sales" });
      expect(tool.description).not.toContain(payload.connectUrl);
    } else {
      expect(payload).not.toHaveProperty("connectUrl");
    }
  },
);

it.each([
  ["http://localhost:5173", "linear", true],
  ["http://127.0.0.1", "linear", true],
  ["http://[::1]", "linear", true],
  ["invalid", "linear", true],
  ["https://core.example.org", "unknown", false],
] as const)(
  "handles origin %s and suggestion %s",
  async (origin, slug, recognized) => {
    const original = env.APP_ORIGIN;
    try {
      env.APP_ORIGIN = origin;
      const tool = getSuggestIntegrationsTool("whatsapp", dashboard);
      const result = (await tool.execute!(
        { picks: [{ slug, reason: "Test" }] },
        { toolCallId: "1", messages: [] },
      )) as { content: { text: string }[] };
      const payload = JSON.parse(result.content[0].text);
      expect(payload).not.toHaveProperty("connectUrl");
      expect(Boolean(payload.guidance)).toBe(recognized);
      expect(Boolean(payload.workspace)).toBe(recognized);
    } finally {
      env.APP_ORIGIN = original;
    }
  },
);

it.each([undefined, { workspace: null }])(
  "returns recognized cards without workspace metadata",
  async (context) => {
    const tool = getSuggestIntegrationsTool("whatsapp", context);
    const result = await tool.execute!(
      { picks: [{ slug: "linear", reason: "Test" }] },
      { toolCallId: "1", messages: [] },
    ) as { content: { text: string }[] };
    const payload = JSON.parse(result.content[0].text);
    expect(payload.cards[0].slug).toBe("linear");
    expect(payload).not.toHaveProperty("workspace");
    expect(Boolean(payload.connectUrl)).toBe(Boolean(context));
    expect(Boolean(payload.guidance)).toBe(Boolean(context));
  },
);

it("limits suggestions to the active workspace and global catalog", async () => {
  const tool = getSuggestIntegrationsTool("whatsapp", dashboard, "workspace-sales");
  vi.mocked(prisma.integrationDefinitionV2.findMany).mockResolvedValueOnce([]);
  const result = (await tool.execute!(
    { picks: [{ slug: "foreign", reason: "Test" }] },
    { toolCallId: "1", messages: [] },
  )) as { content: { text: string }[] };
  expect(prisma.integrationDefinitionV2.findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: {
        deleted: null,
        OR: [{ workspaceId: null }, { workspaceId: "workspace-sales" }],
        slug: { in: ["foreign"] },
      },
    }),
  );
  const payload = JSON.parse(result.content[0].text);
  expect(payload.cards).toEqual([]);
  expect(payload.unknown).toEqual(["foreign"]);
  expect(payload).not.toHaveProperty("connectUrl");
  expect(payload).not.toHaveProperty("guidance");
});
