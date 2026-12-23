import test from 'node:test'
import assert from 'node:assert/strict'
import { qqSelection } from '../connectors/qq-selection.mjs'

test('reject missing, mixed, duplicate, over-limit and foreign selections before spawn', () => {
  const account = '12345'
  const ids = Array.from({ length: 201 }, (_, i) => `qq:${account}:group:${i}`)
  for (const media of [false, true]) {
    for (const sessions of [undefined, [], ['bad'], [ids[0], 'bad'], [ids[0], ids[0]],
      ['qq:54321:private:peer'], ids]) {
      assert.equal(qqSelection({ account, sessions }, media), null)
    }
    assert.deepEqual(qqSelection({ account, sessions: ids.slice(0, 200) }, media), ids.slice(0, 200))
  }
})

test('pass through only valid coverage or page keys, without integer rounding', () => {
  const account = '12345'
  const externalId = 'qq:12345:private:peer'
  const proof = { externalId, coverage: { count: 2, digest: 'a'.repeat(64) } }
  const cursor = { externalId, afterTs: 99, afterId: '9007199254740993' }
  for (const spec of [proof, cursor]) {
    assert.deepEqual(qqSelection({ account, sessions: [spec] }), [spec])
    assert.equal(qqSelection({ account, sessions: [spec] }, true), null)
  }
  assert.equal(qqSelection({ account, sessions: [{ ...proof, ...cursor }] }), null)
})
