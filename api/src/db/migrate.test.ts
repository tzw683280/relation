import { describe, expect, it } from 'vitest'

import { assertNoDestructiveSql, checksumSql } from './migrate.js'

describe('迁移文件校验和', () => {
  it('同一内容稳定，内容变化后不同', () => {
    expect(checksumSql('CREATE TABLE a (id int);')).toBe(
      checksumSql('CREATE TABLE a (id int);'),
    )
    expect(checksumSql('CREATE TABLE a (id int);')).not.toBe(
      checksumSql('CREATE TABLE a (id bigint);'),
    )
  })
})

describe('迁移危险语句检查', () => {
  it('拒绝清空或删除用户数据的语句', () => {
    expect(() => assertNoDestructiveSql('DROP TABLE messages;')).toThrow('删除表')
    expect(() => assertNoDestructiveSql('ALTER TABLE messages DROP COLUMN content;')).toThrow(
      '删除字段',
    )
    expect(() => assertNoDestructiveSql('TRUNCATE messages;')).toThrow('清空表')
    expect(() => assertNoDestructiveSql('DELETE FROM messages;')).toThrow('删除业务数据')
    expect(() => assertNoDestructiveSql('DROP SCHEMA public CASCADE;')).toThrow('删除 schema')
  })

  it('允许新增结构与重建约束', () => {
    expect(() =>
      assertNoDestructiveSql(
        `ALTER TABLE archive_stages
           ADD COLUMN IF NOT EXISTS report_link_source TEXT;
         ALTER TABLE archive_stages DROP CONSTRAINT IF EXISTS archive_stages_status_check;
         ALTER TABLE archive_stages ADD CONSTRAINT archive_stages_status_check
           CHECK (status IN ('pending','completed','failed'));`,
      ),
    ).not.toThrow()
  })

  it('忽略注释中的危险字样', () => {
    expect(() =>
      assertNoDestructiveSql('-- 这里说明不会 DROP TABLE messages\nCREATE TABLE demo (id int);'),
    ).not.toThrow()
  })
})
