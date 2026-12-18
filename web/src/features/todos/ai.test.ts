import { expect, it } from 'vitest'
import { parseScanTasks } from './ai'

it('扫描输出必须区分有效空列表和损坏的结果', () => {
  expect(parseScanTasks('{"tasks":[]}', [])).toEqual([])
  for (const raw of [
    '{}',
    '{"tasks":[{}]}',
    '[{"title":"x","evidence":[1,2]}]',
    '[{"title":"x"}]',
  ]) {
    expect(() => parseScanTasks(raw, ['a'])).toThrow()
  }
})

it('待办候选保留原始消息编号，剔除他人事项并遵守接口长度上限', () => {
  const result = parseScanTasks(
    JSON.stringify({
      tasks: [
        { title: 'x', attribution: 'other', evidence: [1] },
        { title: 'a'.repeat(201), evidence: ['#2', 2], dueHint: 'b'.repeat(300) },
      ],
    }),
    ['a', 'b'],
  )
  expect(result).toHaveLength(1)
  expect(result[0]?.evidenceMessageIds).toEqual(['b'])
  expect(result[0]?.title).toHaveLength(200)
  expect(result[0]?.dueHint).toHaveLength(200)
  expect(result[0]?.attribution).toBe('uncertain')
})
