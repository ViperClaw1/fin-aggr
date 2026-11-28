import type Anthropic from '@anthropic-ai/sdk';

/** Shared by the page and the PDF proposals (ADR-027): one model, structured output. */

export const ONBOARD_MODEL = 'claude-opus-5-5';

export type Create = (
  params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
) => Promise<Anthropic.Beta.Messages.BetaMessage>;

export type Message = Anthropic.Beta.Messages.BetaMessage;

export const str = { type: 'string' } as const;
export const int = { type: 'integer' } as const;
export const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export function askModel(
  create: Create,
  input: { system: string; schema: unknown; content: string },
): Promise<Message> {
  return create({
    model: ONBOARD_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: {
      effort: 'high',
      format: { type: 'json_schema', schema: input.schema as Record<string, unknown> },
    },
    system: input.system,
    messages: [{ role: 'user', content: input.content }],
  });
}

/** The structured answer; a refusal or a cut-off answer is an error, not an empty answer. */
export function answerOf(message: Message): unknown {
  if (message.stop_reason === 'refusal') throw new Error('onboard model refused');
  if (message.stop_reason === 'max_tokens') throw new Error('onboard answer was cut off');
  const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
  return JSON.parse(text.join('')) as unknown;
}

export function usageOf(messages: readonly Message[]): {
  inputTokens: number;
  outputTokens: number;
} {
  return {
    inputTokens: messages.reduce((sum, m) => sum + m.usage.input_tokens, 0),
    outputTokens: messages.reduce((sum, m) => sum + m.usage.output_tokens, 0),
  };
}

/** Whitespace collapsed, as every pattern and quote is matched (`html_table`, ADR-028). */
export function flatText(text: string): string {
  return text.replaceAll(' ', ' ').replace(/\s+/g, ' ').trim();
}
