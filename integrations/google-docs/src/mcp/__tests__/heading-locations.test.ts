import { expect, it, vi } from 'vitest';
import { callTool, getTools } from '../index';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('googleapis', () => ({
  google: { docs: () => ({ documents: { get } }) },
}));

it('returns heading IDs and Docs indexes for the requested tab only', async () => {
  const heading = (id: string) => ({
    startIndex: 8,
    endIndex: 15,
    paragraph: {
      paragraphStyle: { namedStyleType: 'HEADING_2', headingId: id },
      elements: [
        { textRun: { content: 'Title' } },
        { textRun: { content: '!\n' } },
      ],
    },
  });
  get.mockResolvedValue({
    data: {
      tabs: ['t.one', 't.two'].map((tabId) => ({
        tabProperties: { tabId },
        documentTab: { body: { content: [heading('h.' + tabId)] } },
      })),
    },
  });
  expect(
    (await getTools()).find((t) => t.name === 'read_document')?.inputSchema,
  ).toMatchObject({ properties: { includeHeadings: { type: 'boolean' } } });
  const result = await callTool(
    'read_document',
    { documentId: 'doc', tabId: 't.two', includeHeadings: true },
    '',
    '',
    '',
    {},
  );
  expect(JSON.parse(result.content[1].text)).toEqual([
    { headingId: 'h.t.two', title: 'Title!', startIndex: 8, endIndex: 15 },
  ]);
  expect(result.content[0].text).toContain('Title!');
});
