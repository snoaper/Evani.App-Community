// Small open-source and cloud models often fill a tool call a little loosely: an optional field sent as null,
// a number as "1", a list as a JSON string ('["a","b"]'). Claude never does, and the tool schema the model
// sees says otherwise, so the call used to be refused and the model had to guess what went wrong.
// This tidies those slips before the zod check (docs/tool-compatibility.md): the advertised JSON schema is
// unchanged (a test compares every tool's schema before and after), and anything that is still wrong after
// tidying (a wrong type, a missing field, a value over a limit) is refused exactly as before.
import { z } from 'zod'

type Any = any // zod's internals are untyped here on purpose

const PEEL = new Set(['optional', 'nullable', 'default', 'prefault', 'readonly', 'nonoptional', 'catch'])
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

// What the schema is underneath optional, nullable and default wrappers, and whether it takes null itself.
function peel(schema: Any): { core: Any; nullable: boolean } {
  let core = schema, nullable = false
  for (let i = 0; i < 8; i++) {
    const def = core?._zod?.def
    if (!def || !PEEL.has(def.type)) break
    if (def.type === 'nullable') nullable = true
    core = def.innerType
  }
  return { core, nullable }
}

const typesOf = (core: Any, into = new Set<string>()): Set<string> => {
  const def = core?._zod?.def
  if (!def) return into
  if (def.type === 'union') for (const o of def.options ?? []) { const p = peel(o); typesOf(p.core, into); if (p.nullable) into.add('null') }
  else into.add(def.type)
  return into
}

// JSON text as a small model writes it: single-quoted strings (Python style, '["a", \'b\']') and a comma before a
// closing bracket. Exact JSON is parsed as it is; throws when even the tidied text is not JSON.
export function looseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (first) {
    let out = ''
    let quote: '"' | "'" | null = null
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (quote) {
        if (c === '\\' && i + 1 < text.length) {
          const n = text[i + 1]
          out += n === "'" && quote === "'" ? "'" : c + n // \' inside a single-quoted string is just '
          i++
        } else if (c === quote) { out += '"'; quote = null }
        else out += c === '"' && quote === "'" ? '\\"' : c
      } else if (c === '"' || c === "'") { quote = c; out += '"' }
      else out += c
    }
    if (quote) throw first
    return JSON.parse(out.replace(/,(\s*[\]}])/g, '$1'))
  }
}

// The value as the schema most likely meant it; the value itself when there is nothing to tidy.
export function tidy(schema: Any, value: unknown, depth = 0): unknown {
  if (depth > 8) return value
  const { core, nullable } = peel(schema)
  if (value === null) return nullable || typesOf(core).has('null') ? null : undefined
  const def = core?._zod?.def
  if (!def) return value
  const types = typesOf(core)
  if (typeof value === 'string') {
    const t = value.trim()
    if (types.has('string') || types.has('enum') || types.has('literal') || types.has('any') || types.has('unknown')) return value
    if (types.has('number') && /^-?\d+(\.\d+)?$/.test(t)) return Number(t)
    if (types.has('boolean') && (t === 'true' || t === 'false')) return t === 'true'
    if ((types.has('array') || types.has('object') || types.has('record')) && /^[\[{]/.test(t)) {
      try {
        const parsed = looseJson(t)
        if (Array.isArray(parsed) ? types.has('array') : isObject(parsed) && (types.has('object') || types.has('record'))) return tidy(schema, parsed, depth + 1)
      } catch { /* not JSON: left as it was, so the check says what is wrong */ }
    }
    return value
  }
  if (def.type === 'union') {
    // The first variant the tidied value fits; otherwise the value untouched.
    for (const option of def.options ?? []) {
      const tried = tidy(option, value, depth + 1)
      if (tried !== value && (option as Any).safeParse?.(tried).success) return tried
    }
    return value
  }
  if (def.type === 'array' && Array.isArray(value)) return value.map((item) => tidy(def.element, item, depth + 1))
  if (def.type === 'object' && isObject(value)) {
    const shape = (def.shape ?? {}) as Record<string, Any>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (!(k in shape)) { out[k] = v; continue }
      const tidied = tidy(shape[k], v, depth + 1)
      if (tidied !== undefined) out[k] = tidied
    }
    return out
  }
  if (def.type === 'record' && isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tidy(def.valueType, v, depth + 1)]).filter(([, v]) => v !== undefined))
  return value
}

const WRAPPED = new WeakSet<object>()

// A tool's input shape with every field tidied first. The JSON schema it writes out is the same.
export function lenientShape<S extends Record<string, Any>>(shape: S): S {
  if (!isObject(shape)) return shape
  const out: Record<string, Any> = {}
  for (const [key, field] of Object.entries(shape)) {
    if (!field?._zod || WRAPPED.has(field)) { out[key] = field; continue }
    let wrapped: Any = z.preprocess((v) => tidy(field, v), field)
    // The field's description and other metadata live on the original; the JSON schema reads them from the wrapper.
    const meta = typeof field.meta === 'function' ? field.meta() : undefined
    if (meta && Object.keys(meta).length) wrapped = wrapped.meta(meta)
    WRAPPED.add(wrapped)
    out[key] = wrapped
  }
  return out as S
}

// The same tool definition with a lenient input. Anything that isn't a plain zod shape is left alone.
export function lenientDefinition<D extends { inputSchema?: unknown }>(def: D): D {
  const shape = def?.inputSchema
  if (!isObject(shape) || (shape as Any)._zod) return def
  return { ...def, inputSchema: lenientShape(shape as Record<string, Any>) }
}
