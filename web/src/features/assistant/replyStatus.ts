import type { Message } from './types';

export const replyStatus = {
  stopped: 'Reply stopped.',
  failed: 'The reply could not finish.',
  output_limit:
    'The model reached its output limit. Ask for a smaller change or split it into steps.',
} satisfies Record<NonNullable<Message['termination']>, string>;

// Errors can arrive before the stream opens or as an event during the reply.
export function replyError(code: string, fallback: string) {
  switch (code) {
    case 'assistant.length':
      return replyStatus.output_limit;
    case 'assistant.request_invalid':
      return 'The model could not process the request. Send your message again.';
    case 'assistant.model_unavailable':
      return 'The model is busy or unavailable. Try again shortly.';
    case 'assistant.profile_changed':
      return 'Settings just changed. Send your message again.';
    default:
      return fallback;
  }
}
