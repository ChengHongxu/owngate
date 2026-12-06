import { renderTemplate } from './template.js';

/** The upstream base belongs to the connector and its connection, never a caller. */
export function validateHttpBase(base: string): void {
  const literal = base.replace(/\{\{\s*config\.[a-zA-Z0-9_]+\s*\}\}/g, '');
  if (literal.includes('{{') || literal.includes('}}')) throw new Error('HTTP base allows only config templates');
  if (literal === base) checkedUrl(base);
}

function checkedUrl(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Invalid HTTP site base');
  }
  return url;
}

export function resolveHttpBase(base: string, config: Record<string, unknown>): URL {
  validateHttpBase(base);
  const rendered = renderTemplate(base, { config, secret: {}, input: {} });
  if (rendered.warnings.length) throw new Error('Invalid HTTP base template');
  return checkedUrl(rendered.value);
}
