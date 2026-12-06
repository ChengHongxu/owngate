import type { ResultEnvelope } from '@owngate/core';
import { DomainError } from './contract.js';

/** Carries only host-owned attribution, never upstream error data. */
export class DomainInvocationError extends DomainError {
  readonly source?: Pick<ResultEnvelope['source'], 'plugin'>;

  constructor(result: { source: Pick<ResultEnvelope['source'], 'plugin'>; error?: ResultEnvelope['error'] }, code = result.error?.code ?? 'QUERY_FAILED') {
    super(code);
    if (result.source.plugin)
      this.source = { plugin: { ...result.source.plugin } };
  }
}
