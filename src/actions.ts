import { macParameters, checkMac, describeMac, macDescription } from './mac-actions.ts'
import { z } from 'zod'

// The Mac tool accepts catalog names only, never paths, script strings or arbitrary key chords.
const operand = z.number().int().min(0).max(9999)
export const multiplication = z.strictObject({ left: operand, right: operand })
const draft = z.strictObject({
  value: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
})
export const action = z.discriminatedUnion('kind', [
  multiplication.extend({ kind: z.literal('multiply') }),
  draft.extend({ kind: z.literal('draft') }),
  macParameters.extend({ kind: z.literal('mac') }),
])
export type Action = Readonly<z.infer<typeof action>>
export type Kind = Action['kind']

export function toolFor(kind: Kind) {
  const schema = kind === 'mac' ? macParameters : kind === 'multiply' ? multiplication : draft
  return {
    type: 'function',
    function: {
      name: 'preview_' + kind,
      description:
        kind === 'mac'
          ? macDescription
          : kind === 'multiply'
            ? '预览乘法。left 和 right 分别为用户给出的两个非负整数，不要自行计算或猜测。'
            : '预览一个单行草稿，value 是用户明确要求填入的文本，不执行提交。',
      parameters: z.toJSONSchema(schema, { target: 'draft-7' }),
    },
  }
}

export function parseCall(kind: Kind, name: string, args: string): Action {
  if (name !== 'preview_' + kind || args.length > 2048) throw Error('invalid_tool')
  try {
    if (kind === 'mac') return checkMac(JSON.parse(args))
    const parsed = (kind === 'multiply' ? multiplication : draft).parse(JSON.parse(args))
    return Object.freeze(action.parse({ kind, ...parsed }))
  } catch {
    throw Error('invalid_tool_arguments')
  }
}

export function preview(a: Action): string {
  if (a.kind === 'mac') return describeMac(a)
  return a.kind === 'multiply' ? [a.left, '×', a.right].join(' ') : a.value
}

export function expected(a: Action): string {
  if (a.kind === 'mac') throw Error('native_readback_required')
  return a.kind === 'multiply' ? String(a.left * a.right) : a.value
}
