// Zero built-in browser adapters. Platform adapters are installed as verified plugins.
import { createTrustedResolver } from './trusted-adapter.js'

export const resolveTrustedAdapter = createTrustedResolver([])
