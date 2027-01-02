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

it.each([
  ['', 'post'],
  ['old-blob', 'put'],
] as const)(
  'writes a file using the method for SHA %j',
  async (sha, method) => {
    client[method].mockResolvedValue({ data: {} });
    await callTool(
      'create_or_update_file',
      {
        ...repo,
        path: 'readme.md',
        content: 'héllo',
        message: 'Edit readme',
        branch: 'topic',
        ...(sha ? { sha } : {}),
      },
      config,
    );
    expect(client[method]).toHaveBeenCalledExactlyOnceWith(
      '/repos/team/project/contents/readme.md',
      {
        message: 'Edit readme',
        branch: 'topic',
        content: Buffer.from('héllo').toString('base64'),
        ...(sha ? { sha } : {}),
      },
    );
    expect(client[method === 'post' ? 'put' : 'post']).not.toHaveBeenCalled();
  },
);
