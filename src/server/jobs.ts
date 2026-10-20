import { logger } from '../lib/logger.js';
import { runAgent } from './agent/agent.js';
import { sendFollowUp, sendGreeting } from './conversations.js';
import { notifyBooking, notifyHandoff, sendReminder, syncCalendar } from './notifications.js';
import type { JobName, JobPayloads } from './queue.js';
import { runSummaryTick } from './reports.js';

type Handlers = { [N in JobName]: (data: JobPayloads[N]) => Promise<void> };

const handlers: Handlers = {
  greeting: async ({ callId }) => sendGreeting(callId),
  'agent-reply': async ({ conversationId }) => {
    await runAgent(conversationId);
  },
  'follow-up': async ({ conversationId, afterMessageId }) =>
    sendFollowUp(conversationId, afterMessageId),
  reminder: async ({ bookingId, startsAt }) => sendReminder(bookingId, startsAt),
  'notify-booking': async ({ bookingId, event, by }) => notifyBooking(bookingId, event, by),
  'notify-handoff': async ({ conversationId, reason }) => notifyHandoff(conversationId, reason),
  'calendar-sync': async ({ bookingId, event }) => syncCalendar(bookingId, event),
  'summary-tick': async () => {
    await runSummaryTick();
  },
};

export async function runJob<N extends JobName>(name: N, data: JobPayloads[N]): Promise<void> {
  const handler = handlers[name] as ((d: JobPayloads[N]) => Promise<void>) | undefined;
  if (!handler) throw new Error(`No handler for job ${name}`);
  const started = performance.now();
  await handler(data);
  logger.debug({ job: name, ms: Math.round(performance.now() - started) }, 'job done');
}
