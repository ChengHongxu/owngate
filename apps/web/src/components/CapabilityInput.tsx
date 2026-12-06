import { useId, useState } from 'react'
import { inputFields } from '../lib/schema-fields'
import { parseJsonInput, usesInputFields, type CapabilityInputValue } from '../lib/capability-input'
import { SchemaFields } from './SchemaFields'

/** The same schema-driven input is used by ordinary and durable capability calls. */
export function CapabilityInput({ schema, value, onChange, disabled = false }: {
  schema: Record<string, unknown>
  value: CapabilityInputValue
  onChange: (value: CapabilityInputValue) => void
  disabled?: boolean
}) {
  const id = useId()
  const [blurred, setBlurred] = useState(false)
  if (usesInputFields(schema)) return <SchemaFields fields={inputFields(schema)} values={value.fields}
    onChange={fields => onChange({ ...value, fields })} disabled={disabled} />
  let error = ''
  if (blurred) {
    try { parseJsonInput(value.json) } catch (cause) { error = (cause as Error).message }
  }
  return <div className="schema-field">
    <label htmlFor={id}>输入（JSON）</label>
    <textarea id={id} name="input_json" className="mono" rows={5} value={value.json} disabled={disabled} spellCheck={false}
      aria-invalid={error ? true : undefined} aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`}
      onBlur={() => setBlurred(true)} onChange={event => onChange({ ...value, json: event.target.value })} />
    <p id={`${id}-help`} className="muted small">按能力声明填写 JSON；字符串需要双引号。</p>
    {error && <p id={`${id}-error`} className="error-text" role="alert">{error}</p>}
    <details><summary>输入结构</summary><pre className="gateway-result">{JSON.stringify(schema, null, 2)}</pre></details>
  </div>
}
