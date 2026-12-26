import { beforeEach, expect, it, vi } from 'vitest';
import { callTool } from '../index';

const client = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock('axios', () => ({ default: { create: () => client } }));
const repo = { owner: 'team', repo: 'project' };
const config = { access_token: 'test' };

beforeEach(() => vi.resetAllMocks());

it('lists issue forms and Markdown templates without offering the chooser config or directories', async () => {
  client.get.mockResolvedValue({
    data: [
      { type: 'file', name: 'bug.yml' },
      { type: 'file', name: 'proposal.md' },
      { type: 'file', name: 'config.yml' },
      { type: 'dir', name: 'examples.md' },
    ],
  });
  const result = await callTool('github_list_issue_templates', repo, config);
  const text = result.content[0].text;
  expect(text).toContain('bug.yml');
  expect(text).toContain('proposal.md');
  expect(text).not.toContain('config.yml');
  expect(text).not.toContain('examples.md');
});
