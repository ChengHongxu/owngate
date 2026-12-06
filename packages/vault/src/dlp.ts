// Unified Output DLP Guard — scans unstructured and general capability outputs
// for high-confidence secrets and PII, redacting according to client visibility.

export type DlpCategory = 'secret' | 'pii';

export interface DlpCustomRule {
  id?: string | undefined;
  name: string;
  pattern: string;
  flags?: string | undefined;
  category: DlpCategory;
}

export interface DlpFinding {
  path: string;
  rule: string;
  category: DlpCategory;
  count: number;
}

export interface DlpOptions {
  /** When true, PII matches are preserved; secrets are ALWAYS redacted. */
  includePii?: boolean | undefined;
  /** Optional connection-scoped custom regex patterns. */
  customRules?: readonly DlpCustomRule[] | undefined;
  /** Maximum recursion depth for nested objects/arrays (default 32). */
  maxDepth?: number | undefined;
}

export interface DlpScanResult<T = unknown> {
  data: T;
  findings: DlpFinding[];
  redacted_secret_count: number;
  redacted_pii_count: number;
  untrusted: true;
}

interface CompiledDlpRule {
  name: string;
  category: DlpCategory;
  regex: RegExp;
  validate?: (match: string) => boolean;
}

const MAX_CUSTOM_PATTERN_LENGTH = 256;

/** Check whether a custom regex pattern is safe to compile (guards against catastrophic backtracking). */
export function isSafeDlpPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_CUSTOM_PATTERN_LENGTH) {
    return false;
  }
  // Reject nested quantifiers such as (a+)+, (.+)*, (\w+){2,}
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) {
    return false;
  }
  try {
    new RegExp(pattern, 'g');
    return true;
  } catch {
    return false;
  }
}

/** Validate Luhn checksum for payment/bank card numbers (13-19 digits). */
function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '');
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  // Reject all-identical digits (e.g. 0000000000000000)
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/** Validate 18-digit Chinese Resident ID checksum to keep false positives near zero. */
function isValidChineseIdCard(raw: string): boolean {
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(raw)) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkMap = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += (raw.charCodeAt(i) - 48) * weights[i]!;
  }
  return checkMap[sum % 11] === raw[17]!.toUpperCase();
}

const BUILTIN_SECRET_RULES: readonly CompiledDlpRule[] = [
  {
    name: 'pem_private_key',
    category: 'secret',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/g,
  },
  {
    name: 'database_url_credentials',
    category: 'secret',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql):\/\/[^:\s/@'"]+:[^@\s/'"]+@[^\s'"]+/gi,
  },
  {
    name: 'jwt_token',
    category: 'secret',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    name: 'aws_access_key_id',
    category: 'secret',
    regex: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  },
  {
    name: 'alibaba_access_key_id',
    category: 'secret',
    regex: /\bLTAI[A-Za-z0-9]{16,24}\b/g,
  },
  {
    name: 'tencent_secret_id',
    category: 'secret',
    regex: /\bAKID[A-Za-z0-9]{32}\b/g,
  },
  {
    name: 'anthropic_api_key',
    category: 'secret',
    regex: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    name: 'openai_api_key',
    category: 'secret',
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    name: 'github_token',
    category: 'secret',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    name: 'cloudflare_token',
    category: 'secret',
    regex: /\b(?:cf_(?:api_)?[A-Za-z0-9_-]{24,}|(?:cf_api_token|cloudflare_api_token|cf_token)\s*[:=]\s*['"]?[A-Za-z0-9_-]{24,}['"]?)\b/gi,
  },
  {
    name: 'slack_token',
    category: 'secret',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    name: 'google_api_key',
    category: 'secret',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    name: 'cloud_secret_assignment',
    category: 'secret',
    regex: /\b(?:aws_secret_access_key|aws_secret_key|secret_access_key|access_key_secret|tencent_secret_key|client_secret|api_secret)\s*[:=]\s*['"]?[A-Za-z0-9_\-/+=]{16,}['"]?/gi,
  },
  {
    name: 'bearer_token',
    category: 'secret',
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  },
  {
    name: 'cookie_header',
    category: 'secret',
    regex: /\b(?:Set-Cookie|Cookie)\s*:\s*[^\r\n]+/gi,
  },
];

const BUILTIN_PII_RULES: readonly CompiledDlpRule[] = [
  {
    name: 'cn_id_card',
    category: 'pii',
    regex: /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
    validate: isValidChineseIdCard,
  },
  {
    name: 'cn_mobile_phone',
    category: 'pii',
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  },
  {
    name: 'bank_card_number',
    category: 'pii',
    regex: /(?<!\d)(?:\d{4}[\s-]?){3,4}\d{1,4}(?!\d)/g,
    validate: isValidLuhn,
  },
];

function compileCustomRules(customRules?: readonly DlpCustomRule[]): CompiledDlpRule[] {
  if (!customRules || customRules.length === 0) return [];
  const compiled: CompiledDlpRule[] = [];
  for (const rule of customRules) {
    if (!isSafeDlpPattern(rule.pattern)) continue;
    const rawFlags = (rule.flags ?? '').replace(/[^imsu]/g, '');
    const flags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`;
    try {
      compiled.push({
        name: `custom:${rule.name}`,
        category: rule.category === 'pii' ? 'pii' : 'secret',
        regex: new RegExp(rule.pattern, flags),
      });
    } catch {
      // Ignore malformed patterns; validated on save as well.
    }
  }
  return compiled;
}

/**
 * Recursively scan and redact unstructured or general outputs using high-confidence
 * secret/PII patterns and optional connection-specific custom regexes.
 *
 * Secrets are ALWAYS replaced with `[REDACTED:secret]`.
 * PII is replaced with `[REDACTED:pii]` unless `options.includePii === true`.
 */
export function scanAndRedactDlp<T>(value: T, options: DlpOptions = {}): DlpScanResult<T> {
  const includePii = options.includePii === true;
  const maxDepth = options.maxDepth ?? 32;
  const customCompiled = compileCustomRules(options.customRules);
  const activeRules: CompiledDlpRule[] = [
    ...BUILTIN_SECRET_RULES,
    ...customCompiled.filter((r) => r.category === 'secret'),
    ...(includePii ? [] : BUILTIN_PII_RULES),
    ...(includePii ? [] : customCompiled.filter((r) => r.category === 'pii')),
  ];

  const findings: DlpFinding[] = [];
  let redactedSecretCount = 0;
  let redactedPiiCount = 0;

  const scanString = (text: string, path: string): string => {
    let out = text;
    for (const rule of activeRules) {
      rule.regex.lastIndex = 0;
      let hitCount = 0;
      const replacement = rule.category === 'secret' ? '[REDACTED:secret]' : '[REDACTED:pii]';
      out = out.replace(rule.regex, (matched) => {
        if (rule.validate && !rule.validate(matched)) return matched;
        hitCount++;
        return replacement;
      });
      if (hitCount > 0) {
        findings.push({
          path: path || '$',
          rule: rule.name,
          category: rule.category,
          count: hitCount,
        });
        if (rule.category === 'secret') redactedSecretCount += hitCount;
        else redactedPiiCount += hitCount;
      }
    }
    return out;
  };

  const walk = (node: unknown, path: string, depth: number): unknown => {
    if (depth > maxDepth) return node;
    if (typeof node === 'string') return scanString(node, path);
    if (Array.isArray(node)) {
      return node.map((item, idx) => walk(item, `${path}[${idx}]`, depth + 1));
    }
    if (typeof node === 'object' && node !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        const childPath = path ? `${path}.${k}` : k;
        out[k] = walk(v, childPath, depth + 1);
      }
      return out;
    }
    return node;
  };

  const data = walk(value, '', 0) as T;
  return {
    data,
    findings,
    redacted_secret_count: redactedSecretCount,
    redacted_pii_count: redactedPiiCount,
    untrusted: true,
  };
}
