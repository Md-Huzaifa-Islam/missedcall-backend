import { config } from '../../../config.js';
import { AnthropicProvider } from './anthropic.js';
import { MockLlmProvider } from './mock.js';
import { OpenAiProvider } from './openai.js';
import type { LlmProvider } from './types.js';

let instance: LlmProvider | undefined;

export function llm(): LlmProvider {
  if (!instance) {
    const c = config();
    instance =
      c.LLM_PROVIDER === 'openai'
        ? new OpenAiProvider(c.OPENAI_API_KEY!, c.OPENAI_MODEL)
        : c.LLM_PROVIDER === 'anthropic'
          ? new AnthropicProvider(c.ANTHROPIC_API_KEY!, c.ANTHROPIC_MODEL)
          : new MockLlmProvider();
  }
  return instance;
}

/** Tests plug in scripted providers. */
export function setLlm(p: LlmProvider | undefined): void {
  instance = p;
}
