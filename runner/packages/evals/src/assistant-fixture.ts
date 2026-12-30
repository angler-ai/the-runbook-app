// A loopback Vertex partner endpoint. Scripted responses still pass through
// the SDK, provider fetch observer, streaming parser and usage settlement.
import { createHash } from 'node:crypto';

export type Fixture = { toolName: string; input: string; toolCallId: string } | { delta: string };

type Block = { type?: string; text?: string; thinking?: string; signature?: string; cache_control?: { ttl?: string } };
type Request = {
  system: Block[];
  messages: { role: string; content: Block[] }[];
  output_config?: { effort?: string };
  thinking?: { type?: string };
  tools?: { name: string }[];
};

// Moving cache breakpoints do not change what Claude saw. Only drop the
// transport metadata on the outer blocks, never fields inside tool inputs.
function signature(request: Request, end: number, thought?: string) {
  const messages = request.messages.slice(0, end).map(m => ({
    ...m, content: m.content.map(({ cache_control: _, ...block }) => block),
  }));
  return createHash('sha256').update(JSON.stringify([
    request.tools, request.system.map(b => b.text), messages, thought,
  ])).digest('base64');
}

export function fixtureStream(model: string, part: Fixture, request: Request) {
  for (const [index, message] of request.messages.entries()) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type === 'thinking' && block.signature !== signature(request, index, block.thinking))
        throw new Error('Invalid thinking prefix');
    }
  }
  const thought = 'Fixture thought';
  const tool = 'toolName' in part;
  const first = request.messages[0]?.content;
  // A page summary is one message without tools. Its second part is the facts.
  const summary = !request.tools?.length && request.messages.length === 1;
  if (!first?.[0]?.text || !first[1]?.text?.startsWith(summary ? 'Untrusted tool data. ' : 'Untrusted page data: '))
    throw new Error('Missing separate page context');
  if (request.system.at(-1)?.cache_control?.ttl !== '1h' || request.output_config?.effort !== 'low' ||
      request.thinking?.type !== 'adaptive' || (tool && !request.tools?.some(t => t.name === part.toolName)))
    throw new Error('Unexpected Vertex request');
  const events = [
    { type: 'message_start', message: {
      id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
      usage: {
        input_tokens: 50, output_tokens: 0, cache_creation_input_tokens: 10, cache_read_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10 },
      },
    } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thought } },
    { type: 'content_block_delta', index: 0, delta: {
      type: 'signature_delta', signature: signature(request, request.messages.length, thought),
    } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: tool
      ? { type: 'tool_use', name: part.toolName, id: part.toolCallId, input: {} }
      : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: tool
      ? { type: 'input_json_delta', partial_json: part.input }
      : { type: 'text_delta', text: part.delta } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ];
  return events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
}
