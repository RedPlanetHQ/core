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

it.each([
  [undefined, 'Reminder'],
  [
    [{ type: 'section', text: { type: 'plain_text', text: 'Reminder' } }],
    'Reminder',
  ],
  [
    [{ type: 'section', text: { type: 'plain_text', text: 'Ship today' } }],
    'Reminder\nShip today',
  ],
])(
  'keeps fallback text and avoids repeating it in the activity',
  async (blocks, expected) => {
    get
      .mockResolvedValueOnce({
        data: { messages: [{ ts: '1', user: 'U1', text: 'Reminder', blocks }] },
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
