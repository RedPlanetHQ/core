import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

const provider = vi.hoisted(() => ({ modelId: "gpt-6.1-terra" }));

vi.mock("~/services/llm-provider.server", () => ({
  getDefaultChatProviderType: () => "openai",
  getProviderConfig: () => ({ apiMode: "responses" }),
  resolveModelForWorkspace: async () => ({
    modelId: provider.modelId,
    apiKey: "test-key",
    isBYOK: true,
  }),
}));
vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("~/services/localEmbeddings.server", () => ({ embedLocal: vi.fn() }));
vi.mock("~/services/tokenUsage.server", () => ({ recordTokenUsage: vi.fn() }));

import { makeStructuredModelCall } from "../model.server";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { modelId: "gpt-6.1-terra", effort: "low" },
  { modelId: "gpt-6.1-sol", effort: "none" },
])(
  "sends a native structured memory request for $modelId",
  async ({ modelId, effort }) => {
    provider.modelId = modelId;
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        expect(new URL(request.url).pathname).toBe("/v1/responses");
        requests.push(await request.json());
        return Response.json({
          id: "resp_test",
          object: "response",
          created_at: 1_767_268_800,
          model: modelId,
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_test",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: '{"duplicate":false}',
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 5,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 2,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 7,
          },
        });
      }),
    );

    await expect(
      makeStructuredModelCall(
        z.object({ duplicate: z.boolean() }),
        [{ role: "user", content: "Compare two sample notes." }],
        "low",
        "test-memory",
        undefined,
        undefined,
        "memory",
      ),
    ).resolves.toMatchObject({ object: { duplicate: false } });

    expect(requests[0]).toMatchObject({
      model: modelId,
      reasoning: { effort },
      text: { format: { type: "json_schema" } },
    });
  },
);
