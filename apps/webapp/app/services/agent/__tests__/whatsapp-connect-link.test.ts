import { expect, it, vi } from "vitest";
import { getSuggestIntegrationsTool } from "../tools/onboarding-tools";

vi.mock("~/env.server", () => ({
  env: { APP_ORIGIN: "https://core.example.org/" },
}));
vi.mock("~/services/logger.service", () => ({ logger: { info: vi.fn() } }));
vi.mock("~/db.server", () => ({
  prisma: {
    integrationDefinitionV2: {
      findMany: async () => [
        { id: "1", slug: "linear", name: "Linear", spec: {} },
      ],
    },
  },
}));

it.each(["whatsapp", "core"])(
  "provides connection guidance for %s",
  async (source) => {
    const tool = getSuggestIntegrationsTool(source);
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
      expect(tool.description).toContain(payload.connectUrl);
    } else {
      expect(payload).not.toHaveProperty("connectUrl");
    }
  },
);
