import { expect, it, vi } from 'vitest';
import { callTool, getTools } from '../index';

const { get, batchUpdate } = vi.hoisted(() => ({ get: vi.fn(), batchUpdate: vi.fn() }));
vi.mock('googleapis', () => ({
  google: { docs: () => ({ documents: { get, batchUpdate } }) },
}));

it('returns heading IDs and Docs indexes for the requested tab only', async () => {
  const heading = (id: string) => ({
    startIndex: 8,
    endIndex: 15,
    paragraph: {
      paragraphStyle: { namedStyleType: 'HEADING_2', headingId: id },
      elements: [
        { textRun: { content: 'Title' } },
        { person: { personProperties: { name: 'Ada' } } },
        { richLink: { richLinkProperties: { title: 'Plan' } } },
        { textRun: { content: '!\n' } },
      ],
    },
  });
  get.mockResolvedValue({
    data: {
      revisionId: 'rev1',
      tabs: ['t.one', 't.two'].map((tabId) => ({
        tabProperties: { tabId },
        documentTab: { body: { content: [heading('h.' + tabId)] } },
      })),
    },
  });
  expect(
    (await getTools()).find((t) => t.name === 'read_document')?.inputSchema,
  ).toMatchObject({
    properties: {
      includeHeadings: {
        type: 'boolean',
        description: expect.stringContaining('person display names and rich-link titles'),
      },
    },
  });
  const result = await callTool(
    'read_document',
    { documentId: 'doc', tabId: 't.two', includeHeadings: true },
    '',
    '',
    '',
    {},
  );
  expect(JSON.parse(result.content[1].text)).toEqual([
    { headingId: 'h.t.two', title: 'TitleAdaPlan!', startIndex: 8, endIndex: 15, tabId: 't.two', revisionId: 'rev1' },
  ]);
  expect(get.mock.lastCall?.[0].suggestionsViewMode).toBe('SUGGESTIONS_INLINE');
  expect(result.content[0].text).toContain('Title!');
});

it.each([
  ['format_text', { startIndex: 8, endIndex: 15, bold: true }, 'updateTextStyle', 'range'],
  ['insert_image', { index: 8, imageUri: 'https://example.org/chart.png' }, 'insertInlineImage', 'location'],
  ['insert_text', { index: 8, text: 'Hi' }, 'insertText', 'location'],
] as const)('preserves the tab and revision for %s and supports older calls', async (name, args, action, field) => {
  for (const options of [{ tabId: 't.two', requiredRevisionId: 'rev1' }, {}]) {
    await callTool(name, { documentId: 'doc', ...args, ...options }, '', '', '', {});
    const { requests, writeControl } = batchUpdate.mock.lastCall?.[0].requestBody;
    expect(requests[0][action][field].tabId).toBe(options.tabId);
    expect(writeControl).toEqual(options.requiredRevisionId ? { requiredRevisionId: 'rev1' } : undefined);
  }
});

it('returns a stale revision error without retrying an unconditional edit', async () => {
  batchUpdate.mockClear().mockRejectedValueOnce(new Error('Revision mismatch'));
  const result = await callTool('insert_text', {
    documentId: 'doc', text: 'Hi', index: 8, tabId: 't.two', requiredRevisionId: 'stale',
  }, '', '', '', {});
  expect(batchUpdate).toHaveBeenCalledTimes(1);
  expect(result.content[0].text).toContain('Revision mismatch');
});

it.each([
  'PREVIEW_WITHOUT_SUGGESTIONS',
  'PREVIEW_SUGGESTIONS_ACCEPTED',
  'DEFAULT_FOR_CURRENT_ACCESS',
])('rejects %s only when an outline requires inline indexes', async (suggestionsViewMode) => {
  get.mockClear().mockResolvedValue({ data: { body: { content: [] } } });
  const args = { documentId: 'doc', suggestionsViewMode };
  const result = await callTool('read_document', { ...args, includeHeadings: true }, '', '', '', {});
  expect(result.content[0].text).toContain('requires SUGGESTIONS_INLINE');
  expect(get).not.toHaveBeenCalled();

  await callTool('read_document', args, '', '', '', {});
  expect(get).toHaveBeenCalledWith(expect.objectContaining({ suggestionsViewMode }));
});

it('does not copy an unnamed person chip email into the outline', async () => {
  const paragraph = {
    paragraphStyle: { headingId: 'h.team' },
    elements: [
      { textRun: { content: 'Owner ' } },
      { person: { personProperties: { email: 'ada@example.org' } } },
    ],
  };
  get.mockResolvedValue({ data: { body: { content: [{ paragraph }] } } });
  const result = await callTool('read_document', {
    documentId: 'doc', includeHeadings: true, suggestionsViewMode: 'SUGGESTIONS_INLINE',
  }, '', '', '', {});
  expect(JSON.parse(result.content[1].text)[0].title).toBe('Owner [Person]');
  expect(result.content[0].text).not.toContain('ada@example.org');
});
