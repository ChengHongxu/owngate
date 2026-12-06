import type { DomainConnector, DomainError } from '../../packages/connector-runtime/src/domains/contract.js'
declare const createConnector: (runtime: { DomainError: typeof DomainError }) => DomainConnector
export default createConnector
