import type { AgentState } from '../state.js';

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

/** Provider-neutral transcript item. */
export type ChatItem =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ToolCall[];
      /** Provider-native content (e.g. Claude blocks incl. thinking), replayed unchanged within a turn. */
      raw?: unknown;
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

/** Business data the agent may use. Real models read it from the system prompt; the mock reads it directly. */
export interface AgentContext {
  now: Date;
  business: {
    id: string;
    name: string;
    timezone: string;
    tone: 'FRIENDLY' | 'PROFESSIONAL';
    about: string;
    address: string;
  };
  services: {
    id: string;
    name: string;
    durationMin: number;
    priceCents: number;
    staff: { id: string; name: string }[];
  }[];
  staff: { id: string; name: string }[];
  faqs: { question: string; answer: string }[];
  customer: { name: string | null };
  upcomingBookings: {
    id: string;
    serviceId: string;
    serviceName: string;
    staffName: string;
    startsAt: string;
    label: string;
  }[];
  state: AgentState;
  /** SMS conversation or live phone call (replies are spoken). */
  channel?: 'SMS' | 'VOICE';
}

export interface LlmRequest {
  system: string;
  messages: ChatItem[];
  tools: ToolSpec[];
  context: AgentContext;
}

export interface LlmResult {
  text: string;
  toolCalls: ToolCall[];
  model: string;
  raw?: unknown;
  /** Mock only: its private state-machine memory, persisted in `state.mock`. */
  memory?: Record<string, unknown>;
}

export interface LlmProvider {
  readonly name: 'mock' | 'openai' | 'anthropic';
  next(request: LlmRequest): Promise<LlmResult>;
}
