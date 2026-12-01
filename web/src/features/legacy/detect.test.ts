import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openDatabase, resetRelationDatabaseForTests } from '@/lib/db'
import { detectLegacyData, legacyCounts } from '@/features/legacy/detect'

describe('旧本地数据检测', () => {
  beforeEach(async () => {
    await resetRelationDatabaseForTests()
  })

  afterEach(async () => {
    await resetRelationDatabaseForTests()
  })

  it('识别 Persona 档案与顾问历史，保留模拟会话但不上传', async () => {
    const db = await openDatabase()
    await db.personas.put({
      id: 'p1',
      contactId: 'local-contact-1',
      mode: 'style',
      updatedAt: 100,
      styleProfile: { summary: '说话简短', language: [] },
      sampleMessageIds: ['m1'],
    })
    await db.advisorSessions.put({
      id: '11111111-1111-4111-8111-111111111111',
      contactId: 'local-contact-1',
      updatedAt: 300,
      problem: '怎么回复对方',
      otherMessage: '在吗',
      intent: '想表达关心',
      messages: [
        { id: 'a1', role: 'user', text: '第一条', at: 200 },
        { id: 'a2', role: 'assistant', text: '建议', at: 250 },
      ],
      feedback: { helpful: true },
    })
    await db.advisorMessages.put({
      id: 'a2',
      sessionId: '11111111-1111-4111-8111-111111111111',
      contactId: 'local-contact-1',
      role: 'assistant',
      text: '建议',
      at: 250,
    })
    await db.simulationSessions.put({ id: 'sim1', personaId: 'p1', contactId: 'local-contact-1' })
    await db.simulationMessages.put({ id: 'sm1', sessionId: 'sim1', contactId: 'local-contact-1' })

    const snapshot = await detectLegacyData('user-1')
    expect(snapshot.personaProfiles).toHaveLength(1)
    expect(snapshot.personaProfiles[0]).toMatchObject({
      legacyId: 'p1',
      status: 'ok',
    })
    expect(snapshot.personaProfiles[0]?.profile.summary).toBe('说话简短')
    expect(snapshot.personaProfiles[0]?.sampleMessageIds).toEqual(['m1'])

    expect(snapshot.advisorSessions).toHaveLength(1)
    const session = snapshot.advisorSessions[0]
    expect(session?.status).toBe('ok')
    expect(session?.messages.map((message) => message.id)).toEqual(['a1', 'a2'])
    expect(session?.accountMatch).toBeNull()

    expect(snapshot.simulationSessions).toBe(1)
    expect(snapshot.simulationMessages).toBe(1)
    expect(legacyCounts(snapshot)).toMatchObject({ persona: 1, advisor: 1, simulation: 2 })
  })

  it('结构无法确认的记录标记为保留本机，不删除也不上传', async () => {
    const db = await openDatabase()
    await db.personas.put({ id: 'p2', contactId: 'c2', mode: 'deep', updatedAt: 1 })
    await db.advisorSessions.put({
      id: '22222222-2222-4222-8222-222222222222',
      contactId: 'c2',
      updatedAt: 2,
      problem: '',
      messages: [],
    })

    const snapshot = await detectLegacyData('user-1')
    expect(snapshot.personaProfiles[0]?.status).toBe('unsupported')
    expect(snapshot.advisorSessions[0]?.status).toBe('unsupported')
    expect(await db.personas.count()).toBe(1)
    expect(await db.advisorSessions.count()).toBe(1)
  })
})
