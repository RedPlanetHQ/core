import { type SearchLane, getUserEvents, getGithubData, searchLanes } from './utils';

interface GitHubActivityCreateParams {
  text: string;
  sourceURL: string;
}

interface GitHubSettings {
  lastSyncTime?: string;
  lastUserEventTime?: string;
  username?: string;
}

/**
 * Creates an activity message based on GitHub data
 */
function createActivityMessage(params: GitHubActivityCreateParams) {
  return {
    type: 'activity',
    data: {
      text: params.text,
      sourceURL: params.sourceURL,
    },
  };
}

/**
 * Gets default sync time (7 days ago) used on first-ever run
 */
function getDefaultSyncTime(): string {
  return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Fetches user information from GitHub
 */
async function fetchUserInfo(accessToken: string) {
  try {
    return await getGithubData('https://api.github.com/user', accessToken);
  } catch (error) {
    console.error('Error fetching GitHub user info:', error);
    return null;
  }
}

/**
 * Processes GitHub notifications into activity messages
 */
async function processNotifications(
  accessToken: string,
  lastSyncTime: string,
  username: string,
): Promise<any[]> {
  const activities = [];
  const allowedReasons = [
    'assign',
    'review_requested',
    'mention',
    'state_change',
    'subscribed',
    'author',
    'approval_requested',
    'comment',
    'ci_activity',
    'invitation',
    'member_feature_requested',
    'security_alert',
    'security_advisory_credit',
    'team_mention',
  ];

  let page = 1;
  let hasMorePages = true;

  while (hasMorePages) {
    const notifications = await getGithubData(
      `https://api.github.com/notifications?page=${page}&per_page=50&all=true&since=${lastSyncTime}`,
      accessToken,
    );

    try {
      if (!notifications || notifications.length === 0) {
        hasMorePages = false;
        break;
      }

      if (notifications.length < 50) {
        hasMorePages = false;
      } else {
        page++;
      }

      for (const notification of notifications) {
        try {
          if (!allowedReasons.includes(notification.reason)) {
            continue;
          }

          const repository = notification.repository;
          const subject = notification.subject;
          let title = '';
          let sourceURL = '';

          // Get the actual GitHub data for the notification
          let githubData: any = {};
          if (subject.url) {
            try {
              githubData = await getGithubData(subject.url, accessToken);
            } catch (error) {
              console.error('Error fetching GitHub data for notification:', error);
              continue;
            }
          }

          const url = githubData.html_url || notification.subject.url || '';
          sourceURL = url;

          const isIssue = subject.type === 'Issue';
          const isPullRequest = subject.type === 'PullRequest';
          const isComment = notification.reason === 'comment';

          switch (notification.reason) {
            case 'assign':
              title = `${isIssue ? 'Issue' : 'PR'} #${githubData.number} assigned to ${username} in ${repository.full_name}: ${githubData.title}`;
              break;

            case 'author':
              if (isComment) {
                title = `${githubData.user?.login} commented on ${username}'s ${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}: ${githubData.body}`;
              } else {
                title = `${username} created ${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}: ${githubData.title}`;
              }
              break;

            case 'comment': {
              const thread = `${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}`;
              title = `Update on ${thread}: ${githubData.title}`;
              const commentUrl = subject.latest_comment_url;
              if (commentUrl?.startsWith('https://api.github.com/') && commentUrl !== subject.url) {
                try {
                  const comment = await getGithubData(commentUrl, accessToken);
                  title = `Latest comment on ${thread} by ${comment.user?.login || 'unknown user'}: ${comment.body ?? ''}`;
                  sourceURL = comment.html_url || sourceURL;
                } catch {
                  // The comment may have been deleted since GitHub sent the notification.
                }
              }
              break;
            }

            case 'manual':
              title = `${username} subscribed to ${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}: ${githubData.title}`;
              break;

            case 'mention':
              title = `${githubData.user?.login} mentioned ${username} in ${repository.full_name} ${isIssue ? 'issue' : 'PR'} #${githubData.number}: ${githubData.body}`;
              break;

            case 'review_requested':
              title = `${username} requested to review PR #${githubData.number} in ${repository.full_name}: ${githubData.title}`;
              break;

            case 'state_change': {
              let stateInfo = '';
              let actor = githubData.user?.login || 'someone';
              if (githubData.state) {
                stateInfo = `to ${githubData.state}`;
              } else if (githubData.merged) {
                stateInfo = 'to merged';
              } else if (githubData.closed_at) {
                stateInfo = 'to closed';
              }
              title = `${actor} changed ${isIssue ? 'issue' : 'PR'} #${githubData.number} state ${stateInfo} in ${repository.full_name}: ${githubData.title}`;
              break;
            }

            case 'subscribed':
              if (isComment) {
                title = `${githubData.user?.login} commented on watched ${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}: ${githubData.body}`;
              } else if (isPullRequest) {
                title = `New PR #${githubData.number} created in watched repo ${repository.full_name}: ${githubData.title}`;
              } else if (isIssue) {
                title = `New issue #${githubData.number} created in watched repo ${repository.full_name}: ${githubData.title}`;
              } else {
                title = `Update on watched ${isIssue ? 'issue' : 'PR'} #${githubData.number} in ${repository.full_name}: ${githubData.title}`;
              }
              break;

            case 'team_mention':
              title = `${username}'s team mentioned in ${repository.full_name} ${isIssue ? 'issue' : 'PR'} #${githubData.number}: ${githubData.title}`;
              break;

            default:
              title = `GitHub notification for ${username} in ${repository.full_name}`;
              break;
          }

          if (title && sourceURL) {
            activities.push(
              createActivityMessage({
                text: title,
                sourceURL: sourceURL,
              }),
            );
          }
        } catch (error) {
          // Silently ignore errors to prevent stdout pollution
        }
      }
    } catch (error) {
      // Silently ignore errors to prevent stdout pollution
      hasMorePages = false;
    }
  }

  return activities;
}

/**
 * Processes user events (PRs, issues, comments) into activity messages
 */
async function processUserEvents(
  username: string,
  accessToken: string,
  lastUserEventTime: string,
): Promise<any[]> {
  const activities = [];
  let page = 1;
  let activeLanes: readonly SearchLane[] = searchLanes;

  while (activeLanes.length > 0) {
    const { events, remainingLanes } = await getUserEvents(
      username,
      page,
      accessToken,
      lastUserEventTime,
      activeLanes,
    );
    activeLanes = remainingLanes;
    page++;

    for (const event of events) {
      try {
        let title = '';
        const sourceURL = event.html_url || '';
        const repo = event.repository?.full_name;
        const repoStr = repo ? ` in ${repo}` : '';

        switch (event.type) {
          case 'pr':
            title = `${username} created PR #${event.number}${repoStr}: ${event.title}`;
            break;
          case 'issue':
            title = `${username} created issue #${event.number}${repoStr}: ${event.title}`;
            break;
          case 'pr_comment':
            title = `${username} commented on PR #${event.number}${repoStr}: ${event.title}`;
            break;
          case 'issue_comment':
            title = `${username} commented on issue #${event.number}${repoStr}: ${event.title}`;
            break;
          case 'self_assigned_issue':
            title = `${username} assigned themselves to issue #${event.number}${repoStr}: ${event.title}`;
            break;
          default:
            title = `GitHub activity: ${event.title || 'Unknown'}`;
            break;
        }

        if (title && sourceURL) {
          activities.push(
            createActivityMessage({
              text: title,
              sourceURL: sourceURL,
            }),
          );
        }
      } catch (error) {
        // Silently ignore errors to prevent stdout pollution
      }
    }
  }

  return activities;
}

export async function handleSchedule(
  config?: Record<string, string>,
  state?: Record<string, string>,
) {
  try {
    const integrationConfiguration = config;

    // Check if we have a valid access token
    if (!integrationConfiguration?.access_token) {
      return [];
    }

    // Get settings or initialize if not present
    const settings: GitHubSettings = { ...state };

    // Default to 24 hours ago if no last sync times
    const lastSyncTime = settings.lastSyncTime || getDefaultSyncTime();
    const lastUserEventTime = settings.lastUserEventTime || getDefaultSyncTime();

    // Fetch user info to get username if not available
    let user;
    try {
      user = await fetchUserInfo(integrationConfiguration.access_token);
    } catch (error) {
      return [];
    }

    if (!user) {
      return [];
    }

    // Update username in settings if not present
    if (!settings.username && user.login) {
      settings.username = user.login;
    }

    const messages = [];
    const syncStartedAt = new Date().toISOString();
    let completed = false;

    try {
      const notificationActivities = await processNotifications(
        integrationConfiguration.access_token,
        lastSyncTime,
        settings.username || 'user',
      );
      messages.push(...notificationActivities);
      settings.lastSyncTime = syncStartedAt;
      completed = true;
    } catch (error) {
      console.error(
        'Error fetching GitHub notifications:',
        error instanceof Error ? error.message : 'Unknown error',
      );
    }

    if (settings.username) {
      try {
        const userEventActivities = await processUserEvents(
          settings.username,
          integrationConfiguration.access_token,
          lastUserEventTime,
        );
        messages.push(...userEventActivities);
        settings.lastUserEventTime = syncStartedAt;
        completed = true;
      } catch (error) {
        console.error(
          'Error fetching GitHub search activity:',
          error instanceof Error ? error.message : 'Unknown error',
        );
      }
    }

    if (completed) messages.push({ type: 'state', data: settings });

    return messages;
  } catch (error) {
    return [];
  }
}
