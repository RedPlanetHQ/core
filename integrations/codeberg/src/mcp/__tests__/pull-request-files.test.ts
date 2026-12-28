import { beforeEach, expect, it, vi } from 'vitest';
import { callTool, getTools } from '../index';

const client = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock('axios', () => ({ default: { create: () => client } }));
const repo = { owner: 'team', repo: 'project' };
const config = { access_token: 'test' };

beforeEach(() => vi.resetAllMocks());

it('advertises a paginated file list and returns rename details on later pages', async () => {
  expect(
    (await getTools()).find((tool) => tool.name === 'list_pull_request_files')
      ?.inputSchema,
  ).toMatchObject({ required: ['owner', 'repo', 'pull_number'] });
  const file = {
    filename: 'new.md',
    previous_filename: 'old.md',
    status: 'renamed',
    additions: 2,
    deletions: 1,
  };
  client.get.mockResolvedValue({ data: [file] });
  const result = await callTool(
    'list_pull_request_files',
    { ...repo, pull_number: 9, page: 2, limit: 10 },
    config,
  );
  expect(client.get).toHaveBeenCalledExactlyOnceWith(
    '/repos/team/project/pulls/9/files',
    { params: { page: 2, limit: 10 } },
  );
  expect(JSON.parse(result.content[0].text)).toEqual([file]);
});
