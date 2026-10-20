import type { ChatItem, LlmProvider, LlmRequest, LlmResult } from './types.js';

/** OpenAI Chat Completions with function calling, over HTTP. */
export class OpenAiProvider implements LlmProvider {
  readonly name = 'openai' as const;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  static toMessages(system: string, items: ChatItem[]) {
    return [
      { role: 'system', content: system },
      ...items.map((m) => {
        if (m.role === 'user') return { role: 'user', content: m.content };
        if (m.role === 'tool')
          return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
        return {
          role: 'assistant',
          content: m.content || null,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
                })),
              }
            : {}),
        };
      }),
    ];
  }

  async next(req: LlmRequest): Promise<LlmResult> {
    const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        messages: OpenAiProvider.toMessages(req.system, req.messages),
        tools: req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
        tool_choice: 'auto',
        max_completion_tokens: 600,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      model?: string;
      error?: { message?: string };
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: { id: string; function: { name: string; arguments: string } }[];
        };
      }[];
    };
    if (!res.ok)
      throw new Error(`OpenAI request failed (${res.status}): ${json.error?.message ?? ''}`);
    const message = json.choices?.[0]?.message ?? {};
    return {
      text: message.content ?? '',
      model: json.model ?? this.model,
      toolCalls: (message.tool_calls ?? []).map((c) => {
        let args: unknown = null;
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {
          args = { __invalidJson: c.function.arguments };
        }
        return { id: c.id, name: c.function.name, args };
      }),
    };
  }
}
