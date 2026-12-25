import type { VercelRequest, VercelResponse } from '@vercel/node';
import Anthropic from '@anthropic-ai/sdk';
import {
  RATE_LIMIT_PER_DAY,
  RATE_LIMIT_PER_MINUTE,
  buildSystemPrompt,
  conversationPrefix,
  lastUserText,
  parseConversationId,
  parseKnowledge,
  parseLocale,
  parseMessages,
  parseRole,
  parseUserKey,
  portalSecretMatches,
  runPortalChat,
} from '../lib/portal/portalAssistant.js';
import { loadSiteSettingsRow } from '../lib/server/siteSettings.js';
import { persistChatTurn } from '../lib/server/dialogueStore.js';
import { prisma, isDatabaseConfigured } from '../lib/server/prisma.js';

/** Counts this user's stored questions; the Portal's conversations are stored under `portal_<userKey>_…`. */
async function rateLimited(userKey: string): Promise<boolean> {
  if (!isDatabaseConfigured()) return false;
  const prefix = conversationPrefix(userKey);
  const now = Date.now();
  const count = (ms: number) =>
    prisma.chatMessage.count({
      where: { role: 'user', conversationId: { startsWith: prefix }, createdAt: { gte: new Date(now - ms) } },
    });
  try {
    const [minute, day] = await Promise.all([count(60_000), count(86_400_000)]);
    return minute >= RATE_LIMIT_PER_MINUTE || day >= RATE_LIMIT_PER_DAY;
  } catch (e) {
    console.error('portal-chat rate limit', e);
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  if (!portalSecretMatches(req.headers.authorization)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body ?? {});
  } catch {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  const userKey = parseUserKey(body.userKey);
  const role = parseRole(body.role);
  const messages = parseMessages(body.messages);
  if (!userKey || !role || !messages) {
    res.status(400).json({ error: 'Invalid request' });
    return;
  }
  const locale = parseLocale(body.locale);
  const conversationId = parseConversationId(body.conversationId, userKey) ?? undefined;
  const ordersEnabled = body.ordersEnabled === true && (role === 'doctor' || role === 'clinic_staff');
  const last = messages[messages.length - 1];
  const isNewQuestion = last.role === 'user' && typeof last.content === 'string';

  if (isNewQuestion && (await rateLimited(userKey))) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }

  // The Portal sends its FAQ as the knowledge; the Information agent prompt is only a fallback.
  const portalFaq = parseKnowledge(body.knowledge);
  const settings = portalFaq ? null : await loadSiteSettingsRow();
  const system = buildSystemPrompt(settings?.promptInformationAgent ?? '', locale, role, ordersEnabled, portalFaq);

  try {
    const result = await runPortalChat({ system, messages, ordersEnabled, userKey });
    if (result.type === 'reply' && result.reply) {
      await persistChatTurn(conversationId, lastUserText(messages), result.reply);
    }
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: 'provider_busy' });
    } else if (err instanceof Anthropic.APIError) {
      console.error('portal-chat provider error', err.status, err.message);
      res.status(502).json({ error: 'provider_error' });
    } else {
      console.error('portal-chat error', err);
      res.status(500).json({ error: 'server_error' });
    }
  }
}
