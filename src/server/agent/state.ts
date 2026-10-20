export const INTENTS = [
  'BOOK',
  'RESCHEDULE',
  'CANCEL',
  'FAQ',
  'CALLBACK_REQUEST',
  'HUMAN',
  'OTHER',
] as const;
export type Intent = (typeof INTENTS)[number];

export interface SlotOption {
  /** ISO instant (UTC). */
  start: string;
  staffId: string;
  staffName: string;
  /** Human label in the business timezone, e.g. "Fri 14 Nov, 3:30 PM". */
  label: string;
}

export interface PendingConfirmation {
  action: 'BOOK' | 'RESCHEDULE' | 'CANCEL';
  serviceId?: string;
  staffId?: string;
  slotStart?: string;
  bookingId?: string;
  summary: string;
  /** When the confirmation question went out; a booking needs a customer reply after this. */
  askedAt: string;
}

/** Structured conversation memory (spec §4.3), stored in `conversations.state`. */
export interface AgentState {
  intent?: Intent;
  customerName?: string;
  serviceId?: string;
  serviceName?: string;
  staffId?: string;
  staffName?: string;
  when?: { text: string; from: string; to: string; label: string; confirmed: boolean };
  offeredSlots?: SlotOption[];
  pending?: PendingConfirmation;
  bookingId?: string;
  /** Private scratch space of the mock LLM's state machine. */
  mock?: Record<string, unknown>;
}
