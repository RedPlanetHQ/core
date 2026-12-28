import { expect, it, vi } from 'vitest';
import { createActivityEvent } from '../create-activity';

const { get, details } = vi.hoisted(() => ({ get: vi.fn(), details: vi.fn() }));
vi.mock('axios', () => ({ default: { get } }));
vi.mock('../utils', () => ({
  getUserDetails: async (ids: string[]) => {
    details(ids);
    if (ids.includes('UFAIL')) throw new Error('profile unavailable');
    return ids.map((id) =>
      id === 'UMISSING' ? undefined : { id, real_name: id === 'U2' ? 'Ada' : 'Lee' },
    );
  },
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
  ...['Tom &amp; Jerry', 'Tom & Jerry'].map((label) => ({
    text: 'Read Tom &amp; Jerry today',
    blocks: [{ type: 'mrkdwn', text: `Read <https://example.org|${label}> today` }],
    expected: 'Read Tom &amp; Jerry today',
  })),
  {
    text: 'Hi <!here>, Tom &amp; Jerry &lt;3',
    blocks: [{ type: 'rich_text_section', elements: [
      { type: 'text', text: 'Hi ' }, { type: 'broadcast', range: 'here' },
      { type: 'text', text: ', Tom & Jerry <3' },
    ] }],
    expected: 'Hi <!here>, Tom &amp; Jerry &lt;3',
  },
  {
    text: undefined,
    blocks: [
      { type: 'image', title: { type: 'plain_text', text: 'Report' }, alt_text: 'Sales chart' },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'Read <@W2>' },
        accessory: { type: 'button', text: { type: 'plain_text', text: 'View' } },
      },
    ],
    expected: 'Report\nSales chart\nRead @Lee|W2\nView',
  },
  {
    text: undefined,
    blocks: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'broadcast', range: 'here' },
          { type: 'text', text: ' ' },
          { type: 'usergroup', usergroup_id: 'S1' },
          { type: 'text', text: ' ' },
          { type: 'date', timestamp: 123, format: '{date}', fallback: 'Friday' },
          { type: 'date', timestamp: 0, format: '{time}' },
        ],
      },
    ],
    expected: '@here <!subteam^S1> Friday<!date^0^{time}>',
  },
  {
    text: undefined,
    blocks: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'Literal <@W2> <@ULITERAL>, actual ' },
          { type: 'user', user_id: 'W2' },
        ],
      },
    ],
    expected: 'Literal <@W2> <@ULITERAL>, actual @Lee|W2',
  },
  {
    text: 'Status',
    blocks: [{ type: 'mrkdwn', text: '<@UFAIL> <@UMISSING> <@W2>' }],
    expected: 'Status\n<@UFAIL> <@UMISSING> @Lee|W2',
  },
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
  ...['Read <https://example.org|guide> today', 'Read guide today'].map((text) => ({
    text,
    blocks: linkedGuide,
    expected: text,
  })),
  {
    text: 'Read <https://other.org|guide> today',
    blocks: linkedGuide,
    expected: 'Read <https://other.org|guide> today\nRead <https://example.org|guide> today',
  },
  {
    text: 'Reminder',
    blocks: [{ type: 'section', text: { type: 'plain_text', text: 'Reminder' } }],
    expected: 'Reminder',
  },
  {
    text: 'Reminder',
    blocks: [{ type: 'section', text: { type: 'plain_text', text: 'Ship today' } }],
    expected: 'Reminder\nShip today',
  },
])('captures $expected from fallback and block text', async ({ text, blocks, expected }) => {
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
  expect(details).not.toHaveBeenCalledWith(['ULITERAL']);
  expect(result.data.text.split('Content: ')[1]).toBe(`'${expected}'`);
});

it('sets an abort deadline on optional profile lookups', async () => {
  const { getUserDetails } = await vi.importActual<typeof import('../utils')>('../utils');
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    get.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const result = getUserDetails(['W2'], 'test');
    expect(timeout).toHaveBeenCalledWith(5000);
    controller.abort(new Error('deadline'));
    await expect(result).rejects.toThrow('deadline');
  } finally {
    timeout.mockRestore();
  }
});

it('uses IDs when author and DM participant profile names are unavailable', async () => {
  get
    .mockResolvedValueOnce({ data: { messages: [{ ts: '1', user: 'UFAIL', text: 'Hello' }] } })
    .mockResolvedValueOnce({ data: { channel: { is_im: true, user: 'W2' } } })
    .mockResolvedValueOnce({ data: { permalink: 'https://example.org/message' } });
  const [result] = await createActivityEvent(
    { event: { type: 'reaction_added', reaction: 'eyes', item: { channel: 'D1', ts: '1' } } },
    { access_token: 'test' },
  );
  expect(result.data.text).toContain('User UFAIL reacted');
  expect(result.data.text).toContain('direct message with W2');
  expect(result.data.text).not.toContain('undefined');
});
