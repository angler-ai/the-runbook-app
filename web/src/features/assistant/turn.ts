import { readEventStream, type SseEvent } from '../../lib/sse';
import { replyError } from './replyStatus';
import type { Action, Block, Card, CostEvent, EndReason, Message } from './types';

export async function streamTurn(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  receive: (event: SseEvent) => void,
): Promise<EndReason> {
  for await (const event of readEventStream(body, signal)) {
    if (event.event === 'end') return JSON.parse(event.data).reason;
    if (event.event === 'error') {
      const { code, message } = JSON.parse(event.data);
      throw new Error(replyError(code, message));
    }
    receive(event);
  }
  throw new Error('The connection closed before the reply finished.');
}

// A tool can finish after intervening text. An action can finish in a
// different turn. Replace either in its original position.
export function applyEvent(messages: Message[], { event, data }: SseEvent): Message[] {
  const value = JSON.parse(data);
  const reply = messages.at(-1)!;
  const blocks = reply.blocks.slice();
  const previous = blocks.at(-1);
  let update: Block;
  switch (event) {
    case 'text':
      if (previous?.type === 'text')
        blocks[blocks.length - 1] = { type: 'text', text: previous.text + value.delta };
      else blocks.push({ type: 'text', text: value.delta });
      break;
    case 'cost': {
      const { turn_usd, model }: CostEvent = value;
      return [
        ...messages.slice(0, -1),
        { ...reply, cost_usd: turn_usd, model: model ?? reply.model },
      ];
    }
    case 'card':
      blocks.push({ type: 'card', card: value as Card });
      break;
    case 'action': {
      const action = value as Action;
      update = { type: 'action', action };
      const matching = (b: Block) => b.type === 'action' && b.action.id === action.id;
      if (messages.some((m) => m.blocks.some(matching)))
        return messages.map((m) => ({
          ...m,
          blocks: m.blocks.map((b) => (matching(b) ? update : b)),
        }));
      blocks.push(update);
      break;
    }
    case 'tool': {
      const index = blocks.findIndex((b) => b.type === 'tool' && b.id === value.id);
      update = { ...value, type: 'tool' };
      if (index < 0) blocks.push(update);
      else blocks[index] = update;
      break;
    }
    default:
      return messages;
  }
  return [...messages.slice(0, -1), { ...reply, blocks }];
}
