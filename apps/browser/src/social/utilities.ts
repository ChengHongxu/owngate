import * as values from './types.js'
import * as normalization from './normalize.js'
import { authFailureResult } from '../exec.js'
import { workerError } from '../errors.js'

/** Pure helpers supplied to reviewed connector modules, never installed packages. */
export const socialUtilities = { ...values, ...normalization, authFailureResult, workerError }
