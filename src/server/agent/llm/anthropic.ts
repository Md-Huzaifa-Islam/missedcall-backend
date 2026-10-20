import Anthropic from '@anthropic-ai/sdk';

import type { ChatItem, LlmProvider, LlmRequest, LlmResult } from './types.js';

type Param = Anthropic.Beta.BetaMessageParam;

/**
 * Claude tool use through the official SDK (manual loop: the agent runner executes tools and
 * feeds results back). Effort is `low` for snappy SMS replies; thinking stays on (it can't be
 * disabled on current Opus models) and the assistant's content blocks, thinking included, are
 * replayed unchanged within a turn. Server-side refusal fallbacks are enabled.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    this.client = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 2 });
  }

  /** Consecutive tool results are merged into one user message, as the API expects. */
  static toMessages(items: ChatItem[]): Param[] {
    const out: Param[] = [];
    for (const m of items) {
      if (m.role === 'user') {
        out.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        if (m.raw)
          out.push({ role: 'assistant', content: m.raw as Anthropic.Beta.BetaContentBlockParam[] });
        else if (m.content) out.push({ role: 'assistant', content: m.content });
      } else {
        const block: Anthropic.Beta.BetaToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content,
        };
        const prev = out.at(-1);
        if (
          prev?.role === 'user' &&
          Array.isArray(prev.content) &&
          prev.content.every((b) => b.type === 'tool_result')
        ) {
          prev.content.push(block);
        } else {
          out.push({ role: 'user', content: [block] });
        }
      }
    }
    return out;
  }

  async next(req: LlmRequest): Promise<LlmResult> {
    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 4_000,
      system: req.system,
      messages: AnthropicProvider.toMessages(req.messages),
      tools: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
      })),
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (response.stop_reason === 'refusal') {
      throw new Error(
        `Claude declined the request (${response.stop_details?.category ?? 'unspecified'})`,
      );
    }
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const toolCalls = response.content.flatMap((b) =>
      b.type === 'tool_use' ? [{ id: b.id, name: b.name, args: b.input }] : [],
    );
    return { text, toolCalls, model: response.model, raw: response.content };
  }
}
