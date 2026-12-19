import i18n from '@/lib/i18n'
/** 契约里 int32 的上界：整数那几格超了它，服务端不收。 */
export const MAX_INT32 = 2147483647

/**
 * 上下文长度、输出上限这类整数格子：填的原文哪里不对。
 *
 * 空着不算问题（留空表示继承，或者不知道这一格）。返回的是「哪里不对」那半句，
 * 前面那句「是哪一格」由调用方拼 —— 摆在格子下面的时候不用再说一遍字段名。
 *
 * 两个弹窗（自定义模型、主路由模型）照同一处判：分成两份写，迟早一边收了
 * 1.5、另一边收了 -1。
 */
/** 整数格原文的问题：认得出的三种，各对应一句词条。 */
export type IntFieldProblem = 'notInteger' | 'notNegative' | 'exceedsMax'

export function intFieldProblem(text: string): IntFieldProblem | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || !Number.isInteger(value)) return 'notInteger'
  if (value < 0) return 'notNegative'
  if (value > MAX_INT32) return 'exceedsMax'
  return null
}

/** 问题那半句话：词条在 intField.* 下，两个弹窗共用同一份。 */
export function intFieldProblemText(problem: IntFieldProblem): string {
  switch (problem) {
    case 'notInteger':
      return i18n.t('intField.notInteger')
    case 'notNegative':
      return i18n.t('intField.notNegative')
    case 'exceedsMax':
      return i18n.t('intField.exceedsMax', { max: MAX_INT32 })
  }
}

/** 整数格原文 × 词条：空着或没问题时返回 null。 */
export function describeIntField(text: string): string | null {
  const problem = intFieldProblem(text)
  return problem === null ? null : intFieldProblemText(problem)
}
