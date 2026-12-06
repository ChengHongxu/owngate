/** Reject values or properties that JSON serialization would discard or reinterpret. */
export function assertJson(value: unknown, ancestors = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error('Invalid JSON');
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    throw new Error('Invalid JSON object');
  ancestors.add(value);
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (Array.isArray(value) && key === 'length') continue;
      if (Array.isArray(value) && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))
        throw new Error('Invalid JSON array property');
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
        throw new Error('Invalid JSON property');
      assertJson(descriptor.value, ancestors);
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++)
        if (!Object.hasOwn(value, index)) throw new Error('Sparse JSON array');
    }
  } finally {
    ancestors.delete(value);
  }
}
