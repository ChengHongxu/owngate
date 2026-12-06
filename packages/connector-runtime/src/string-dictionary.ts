import { z } from 'zod';

/** Static string dictionaries retain all own keys without invoking accessors. */
export const stringDictionarySchema = z.custom<Record<string, string>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return typeof key === 'string' && descriptor.enumerable && 'value' in descriptor && typeof descriptor.value === 'string';
  });
}, 'Expected a dictionary of static strings').transform(value => Object.fromEntries(Object.entries(value)));

export const stringDictionaryJsonSchema = { type: 'object' as const, additionalProperties: { type: 'string' as const } };
