import { CliUsageError } from './errors.js';

/** JSON.parse can overflow a valid numeric token; never send that value as null. */
export function parseJsonInput(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new CliUsageError('JSON 输入的数字必须为有限值。', '减小数值；字符串需要使用双引号。');
    return value;
  }) as unknown;
}
