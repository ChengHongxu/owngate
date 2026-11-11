// ChatGPT website adapter declaration; authentication remains in its browser manifest.
import { DomainError, type DomainConnector } from './contract.js';
export function chatgptConnector(): DomainConnector {
  return {
    definition: {
      contract: 2, id: 'chatgpt', version: '0.1.0',
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      resources: [{ type: 'conversation', identity: 'ChatGPT conversation URL id', pagination: 'none' }],
      config: { type: 'object', additionalProperties: false, properties: { egress_strict: { type: 'boolean', default: false, title: '仅允许站点域名' } } }, extensions: {},
      operations: [{
        id: 'send', domain: 'conversation', execution: 'request', effect: 'remote_mutation',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'managed-conversation',
        input: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: 30000 } } },
        output: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
        cache: null, retry: { max_attempts: 1, delay_ms: 1000 }, features: [],
      }],
    },
    async execute(_operation, c) {
      if (!c.state.remote?.['conversation_id'] && (c.state.messages?.filter(m => m.role === 'user').length ?? 0) > 1)
        throw new DomainError('CONTEXT_IMPORT_UNSUPPORTED');
      // The remote mapping belongs to this OwnGate conversation, never to caller input.
      const result = await c.protocol({ operation_id: c.operation_id, text: c.input['text'], conversation_id: c.state.remote?.['conversation_id'] }) as { text: string; conversation_id: string };
      if (typeof result.text !== 'string' || !result.text || typeof result.conversation_id !== 'string') throw new DomainError('UPSTREAM_FORMAT');
      await c.emit('mapping', { conversation_id: result.conversation_id });
      return { output: { text: result.text }, reply: result.text };
    },
  };
}
