import { expect, it, vi } from 'vitest';
import { handleSchedule } from '../schedule';

const get = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get } }));

it.each(['available', 'deleted', 'same-as-subject', 'absent'])(
  'captures a notification when the latest comment is %s',
  async (scenario) => {
    const available = scenario === 'available';
    const issue = 'https://api.github.com/repos/team/project/issues/7';
    const html = 'https://github.com/team/project/issues/7';
    const comment =
      'https://api.github.com/repos/team/project/issues/comments/111';
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/user')) return { data: { login: 'viewer' } };
      if (url.includes('/notifications?'))
        return {
          data: [
            {
              reason: 'comment',
              repository: { full_name: 'team/project' },
              subject: {
                type: 'Issue',
                url: issue,
                latest_comment_url:
                  scenario === 'same-as-subject'
                    ? issue
                    : scenario === 'absent'
                      ? null
                      : comment,
              },
            },
          ],
        };
      if (url === issue)
        return {
          data: {
            html_url: html,
            number: 7,
            title: 'Question',
            user: { login: 'opener' },
            body: 'original issue body',
          },
        };
      if (url === comment) {
        if (!available) throw new Error('deleted');
        return {
          data: {
            user: { login: 'writer' },
            body: 'comment body',
            html_url: html + '#issuecomment-111',
          },
        };
      }
      return { data: { items: [], total_count: 0 } };
    });
    const messages = await handleSchedule({ access_token: 'test' });
    const activity = messages.find((message) => message.type === 'activity') as
      { data: { text: string; sourceURL: string } } | undefined;
    expect(activity?.data.sourceURL).toBe(
      available ? html + '#issuecomment-111' : html,
    );
    expect(activity?.data.text).toContain(available ? 'writer' : 'Question');
    expect(activity?.data.text).not.toContain('original issue body');
  },
);
