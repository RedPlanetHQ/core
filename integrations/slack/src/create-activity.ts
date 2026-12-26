// import { IntegrationAccount } from '@redplanethq/sol-sdk';
import axios from 'axios';

import { getUserDetails } from './utils';

interface SlackActivityCreateParams {
  text: string;
  sourceURL: string;
}
/**
 * Creates an activity message based on Linear data
 */
function createActivityMessage(params: SlackActivityCreateParams) {
  return {
    type: 'activity',
    data: {
      text: params.text,
      sourceURL: params.sourceURL,
    },
  };
}

interface SlackTextElement {
  type: string;
  text?: string | SlackTextElement;
  url?: string;
  user_id?: string;
  channel_id?: string;
  name?: string;
  alt_text?: string;
  title?: SlackTextElement;
  accessory?: SlackTextElement;
  range?: string;
  usergroup_id?: string;
  timestamp?: number;
  format?: string;
  fallback?: string;
  elements?: SlackTextElement[];
  fields?: SlackTextElement[];
}

type RenderMention = (userId: string) => string;

function renderMrkdwn(text: string, mention: RenderMention) {
  return text.replace(/<@([UW]\w+)>/g, (_match, id: string) => mention(id));
}

function readBlockText(element: SlackTextElement, mention: RenderMention): string {
  if (element.type === 'user' && element.user_id) return mention(element.user_id);
  if (element.type === 'broadcast' && element.range) return `@${element.range}`;
  if (element.type === 'usergroup' && element.usergroup_id)
    return `<!subteam^${element.usergroup_id}>`;
  if (element.type === 'date' && element.timestamp != null) {
    return element.fallback || `<!date^${element.timestamp}^${element.format || '{date_short}'}>`;
  }
  if (element.type === 'channel' && element.channel_id) return `<#${element.channel_id}>`;
  if (element.type === 'emoji' && element.name) return `:${element.name}:`;
  if (element.type === 'link' && element.url) {
    return typeof element.text === 'string' && element.text && element.text !== element.url
      ? `<${element.url}|${element.text}>`
      : `<${element.url}>`;
  }
  if (typeof element.text === 'string') {
    return element.type === 'mrkdwn' ? renderMrkdwn(element.text, mention) : element.text;
  }
  const parts = [
    ...(element.title ? [element.title] : []),
    ...(element.text ? [element.text] : []),
    ...(element.fields ?? []),
    ...(element.elements ?? []),
    ...(element.accessory ? [element.accessory] : []),
  ];
  const text = parts.map((part) => readBlockText(part, mention)).filter(Boolean);
  if (element.alt_text) text.push(element.alt_text);
  const inline = ['rich_text_section', 'rich_text_quote', 'rich_text_preformatted'].includes(
    element.type,
  );
  const separator = inline ? '' : '\n';
  return text.join(separator);
}

function normalizeSlackText(text: string): string {
  return text
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/<#([A-Z0-9]+)\|[^>]*>/g, '<#$1>')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readMessageText(
  message: { text?: string; blocks?: SlackTextElement[] },
  mention: RenderMention,
): string {
  const fallback = renderMrkdwn(message.text ?? '', mention);
  const blockText = (message.blocks ?? [])
    .map((block) => readBlockText(block, mention))
    .filter(Boolean)
    .join('\n');
  const comparable = normalizeSlackText(fallback);
  if (!blockText || fallback.includes(blockText) || comparable.includes(blockText)) return fallback;
  // Some fallbacks contain only the visible label of a formatted link.
  const visibleText = blockText.replace(
    /<([a-z][a-z0-9+.-]*:[^<>|]*)(?:\|([^<>]*))?>/gi,
    (_link, url: string, label?: string) => label ?? url,
  );
  if (comparable && comparable === normalizeSlackText(visibleText)) return fallback;
  if (!fallback || blockText.includes(fallback) || blockText.includes(comparable)) return blockText;
  return `${fallback}\n${blockText}`;
}

async function getMessage(accessToken: string, channel: string, ts: string) {
  const result = await axios.get('https://slack.com/api/conversations.history', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    params: {
      channel,
      latest: ts,
      inclusive: true,
      limit: 1,
    },
  });

  return result.data.messages?.[0];
}

async function getConversationInfo(accessToken: string, channel: string) {
  const result = await axios.get('https://slack.com/api/conversations.info', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    params: {
      channel,
    },
  });

  return result.data.channel;
}

export const createActivityEvent = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  eventData: any,
  config: any,
) => {
  if (eventData.event.type === 'reaction_added' && eventData.event.reaction === 'eyes') {
    const event = eventData.event;

    if (!config) {
      throw new Error('Integration configuration not found');
    }

    const accessToken = config.access_token;
    const channel = event.item.channel;
    const ts = event.item.ts;

    const eventMessage = await getMessage(accessToken, channel, ts);
    const userIds = new Set<string>();
    if (eventMessage.user) userIds.add(eventMessage.user);
    readMessageText(eventMessage, (id) => {
      userIds.add(id);
      return `<@${id}>`;
    });

    const [profiles, conversationInfo] = await Promise.all([
      Promise.allSettled([...userIds].map((id) => getUserDetails([id], accessToken))),
      getConversationInfo(accessToken, channel),
    ]);
    const userIdMap = new Map<string, { real_name: string }>();
    for (const profile of profiles) {
      if (profile.status === 'fulfilled') {
        const user = profile.value[0];
        if (user?.real_name) userIdMap.set(user.id, user);
      }
    }
    const eventMessageText = readMessageText(eventMessage, (id) => {
      const user = userIdMap.get(id);
      return user ? `@${user.real_name}|${id}` : `<@${id}>`;
    });

    function displayUser(id?: string) {
      if (!id) return 'unknown';
      const user = userIdMap.get(id);
      return user ? `${user.real_name}(${id})` : id;
    }

    let conversationContext;
    if (conversationInfo.is_im) {
      conversationContext = `direct message with ${displayUser(conversationInfo.user)}`;
    } else if (conversationInfo.is_group) {
      conversationContext = `private channel ${conversationInfo.name}(${conversationInfo.id})`;
    } else {
      conversationContext = `channel ${conversationInfo.name}(${conversationInfo.id})`;
    }

    const text = `User ${displayUser(eventMessage.user)} reacted with eyes emoji in ${conversationContext} at ${eventMessage.ts}. Content: '${eventMessageText}'`;

    const permalinkResponse = await axios.get(
      `https://slack.com/api/chat.getPermalink?channel=${channel}&message_ts=${ts}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );

    const activity = {
      sourceURL: permalinkResponse.data.permalink,
      source: 'slack',
      text,
      integrationAccountId: config.integrationAccountId,
    };

    return [createActivityMessage(activity)];
  }

  return [];
};
