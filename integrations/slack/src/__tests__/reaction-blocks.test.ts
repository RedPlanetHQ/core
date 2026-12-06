import { expect, it, vi } from 'vitest';
import { createActivityEvent } from '../create-activity';

const get = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get } }));
vi.mock('../utils', () => ({
  getUserDetails: async (ids: string[]) =>
    ids.map((id) => ({ id, real_name: id === 'U2' ? 'Ada' : 'Lee' })),
}));

it('captures displayed block text and resolves rich-text mentions without a top-level fallback', async () => {
  get
    .mockResolvedValueOnce({
      data: {
        messages: [
          {
            ts: '1',
            user: 'U1',
            blocks: [
              {
                type: 'section',
                text: { type: 'mrkdwn', text: 'Release summary' },
                fields: [{ type: 'plain_text', text: 'Ship Friday' }],
              },
              {
                type: 'rich_text',
                elements: [
                  {
                    type: 'rich_text_section',
                    elements: [
                      { type: 'text', text: 'Owner: ' },
                      { type: 'user', user_id: 'U2' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    .mockResolvedValueOnce({ data: { channel: { name: 'release', id: 'C1' } } })
    .mockResolvedValueOnce({
      data: { permalink: 'https://example.org/message' },
    });
  const [result] = await createActivityEvent(
    {
      event: {
        type: 'reaction_added',
        reaction: 'eyes',
        item: { channel: 'C1', ts: '1' },
      },
    },
    { access_token: 'test' },
  );
  expect(result.data.text).toContain('Release summary');
  expect(result.data.text).toContain('Ship Friday');
  expect(result.data.text).toContain('Owner: @Ada|U2');
});

const linkedGuide = [
  {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'Read ' },
          { type: 'link', text: 'guide', url: 'https://example.org' },
          { type: 'text', text: ' today' },
        ],
      },
    ],
  },
];
const channelReference = [
  {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'Discuss in ' },
          { type: 'channel', channel_id: 'C123' },
          { type: 'text', text: ' tomorrow' },
        ],
      },
    ],
  },
];

it.each([
  { text: 'Reminder', blocks: [], expected: 'Reminder' },
  {
    text: undefined,
    blocks: channelReference,
    expected: 'Discuss in <#C123> tomorrow',
  },
  {
    text: 'Discuss in <#C123|general> tomorrow',
    blocks: channelReference,
    expected: 'Discuss in <#C123|general> tomorrow',
  },
  ...['Read <https://example.org|guide> today', 'Read guide today'].map(
    (text) => ({
      text,
      blocks: linkedGuide,
      expected: text,
    }),
  ),
  {
    text: 'Read <https://other.org|guide> today',
    blocks: linkedGuide,
    expected:
      'Read <https://other.org|guide> today\nRead <https://example.org|guide> today',
  },
  {
    text: 'Reminder',
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: 'Reminder' } },
    ],
    expected: 'Reminder',
  },
  {
    text: 'Reminder',
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: 'Ship today' } },
    ],
    expected: 'Reminder\nShip today',
  },
])(
  'captures $expected from fallback and block text',
  async ({ text, blocks, expected }) => {
    get
      .mockResolvedValueOnce({
        data: { messages: [{ ts: '1', user: 'U1', text, blocks }] },
      })
      .mockResolvedValueOnce({
        data: { channel: { name: 'release', id: 'C1' } },
      })
      .mockResolvedValueOnce({
        data: { permalink: 'https://example.org/message' },
      });
    const [result] = await createActivityEvent(
      {
        event: {
          type: 'reaction_added',
          reaction: 'eyes',
          item: { channel: 'C1', ts: '1' },
        },
      },
      { access_token: 'test' },
    );
    expect(result.data.text.split('Content: ')[1]).toBe(`'${expected}'`);
  },
);
