import { describe, it, expect } from 'vitest';
import { scanAndRedactDlp, isSafeDlpPattern } from '../src/index.js';

describe('Output DLP Guard', () => {
  it('redacts cloud AK/SK, AI/GitHub/Cloudflare tokens, JWTs, PEM private keys, and DB URLs', () => {
    const tencentTestId = `AKID${'Test'.repeat(8)}`;
    const sample = {
      logs: [
        'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        `ALI=LTAI5tAbCdEfGhIjKlMnOpQr TENCENT=${tencentTestId}`,
        'OPENAI=sk-proj-abc123456789012345678901234567890',
        'ANTHROPIC=sk-ant-api03-abcdef1234567890123456789012345',
        'GITHUB=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
        'CF=cf_api_1234567890abcdefghijklmnopqr',
        'JWT=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        'DB=postgres://admin:superSecretPass@db.internal:5432/prod',
      ],
      pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----',
    };

    const res = scanAndRedactDlp(sample, { includePii: true });
    expect(res.untrusted).toBe(true);
    expect(res.redacted_secret_count).toBeGreaterThanOrEqual(10);
    expect(res.redacted_pii_count).toBe(0);
    const serialized = JSON.stringify(res.data);
    expect(serialized).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(serialized).not.toContain('wJalrXUtnFEMI');
    expect(serialized).not.toContain('LTAI5tAbCdEfGhIjKlMnOpQr');
    expect(serialized).not.toContain(tencentTestId);
    expect(res.findings).toContainEqual({ path: 'logs[1]', rule: 'tencent_secret_id', category: 'secret', count: 1 });
    expect(serialized).not.toContain('sk-proj-');
    expect(serialized).not.toContain('sk-ant-api03-');
    expect(serialized).not.toContain('ghp_1234567890');
    expect(serialized).not.toContain('cf_api_1234567890');
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(serialized).not.toContain('superSecretPass');
    expect(serialized).not.toContain('MIIEowIBAAKCAQEAtestkeydata');
    expect(serialized).toContain('[REDACTED:secret]');
    // Findings never store raw matched secrets
    expect(JSON.stringify(res.findings)).not.toContain('superSecretPass');
    expect(JSON.stringify(res.findings)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('redacts Chinese mobile phone, valid 18-digit ID card, and Luhn-valid bank cards when includePii is false, and preserves when true', () => {
    // 11010519491231002X is a classic checksum-valid sample CN ID; 4111-1111-1111-1111 is Luhn-valid test card
    const sample = {
      note: '联系人手机 13812345678，身份证 11010519491231002X，卡号 4111-1111-1111-1111，普通时间戳 1732980000123456',
    };

    const hidden = scanAndRedactDlp(sample, { includePii: false });
    expect(hidden.redacted_pii_count).toBe(3);
    expect(hidden.data.note).not.toContain('13812345678');
    expect(hidden.data.note).not.toContain('11010519491231002X');
    expect(hidden.data.note).not.toContain('4111-1111-1111-1111');
    // Ordinary non-Luhn timestamp should remain untouched
    expect(hidden.data.note).toContain('1732980000123456');
    expect(hidden.data.note).toContain('[REDACTED:pii]');

    const visible = scanAndRedactDlp(sample, { includePii: true });
    expect(visible.redacted_pii_count).toBe(0);
    expect(visible.data.note).toContain('13812345678');
    expect(visible.data.note).toContain('11010519491231002X');
  });

  it('supports connection-level custom regex rules and guards against ReDoS patterns', () => {
    expect(isSafeDlpPattern('corp-internal-[0-9]{4}')).toBe(true);
    expect(isSafeDlpPattern('(a+)+$')).toBe(false);

    const res = scanAndRedactDlp(
      { host: 'db.corp-internal-9042.lan', user: 'emp-8821' },
      {
        includePii: false,
        customRules: [
          { name: 'internal_host', pattern: 'corp-internal-\\d+', category: 'secret' },
          { name: 'employee_id', pattern: 'emp-\\d{4}', category: 'pii' },
        ],
      },
    );
    expect(res.data.host).toBe('db.[REDACTED:secret].lan');
    expect(res.data.user).toBe('[REDACTED:pii]');
    expect(res.findings.map((f) => f.rule)).toEqual(['custom:internal_host', 'custom:employee_id']);
  });
});
