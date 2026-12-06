import { beforeEach, expect, it, vi } from 'vitest';
import { callTool, getTools } from '../index';

const client = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../../utils', () => ({ getMetabaseClient: () => client }));
const tabs = [
  { id: 12, name: 'Sales', position: 0 },
  { id: 18, name: 'People', position: 1 },
];
const cards = [
  { id: 1, dashboard_tab_id: 12, row: 0, size_y: 4 },
  { id: 2, dashboard_tab_id: 18, row: 10, size_y: 8 },
];
const args = { dashboard_id: 1, card_id: 42 };
beforeEach(() => {
  vi.resetAllMocks();
  client.get.mockResolvedValue({ data: { tabs, dashcards: cards } });
  client.put.mockResolvedValue({ data: {} });
});

it.each([
  [undefined, 12, 4],
  [18, 18, 18],
])('appends within the selected tab %s', async (tab, expectedTab, row) => {
  await callTool(
    'add_card_to_dashboard',
    { ...args, dashboard_tab_id: tab },
    {},
  );
  expect(client.put).toHaveBeenCalledWith('/dashboard/1', {
    tabs,
    dashcards: [
      ...cards,
      expect.objectContaining({ dashboard_tab_id: expectedTab, row }),
    ],
  });
});
it('rejects a tab outside the dashboard before writing', async () => {
  await expect(
    callTool('add_card_to_dashboard', { ...args, dashboard_tab_id: 99 }, {}),
  ).rejects.toThrow(/tab/i);
  expect(client.put).not.toHaveBeenCalled();
});
it('preserves a dashboard without tabs', async () => {
  client.get.mockResolvedValue({ data: { tabs: [], dashcards: [] } });
  await callTool('add_card_to_dashboard', args, {});
  expect(client.put.mock.calls[0][1].dashcards[0]).not.toHaveProperty(
    'dashboard_tab_id',
  );
  expect(
    getTools().find((tool) => tool.name === 'add_card_to_dashboard')
      ?.inputSchema.properties.dashboard_tab_id,
  ).toBeDefined();
});
