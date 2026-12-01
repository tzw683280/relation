-- 关系分析会话增加报告草稿：
-- 最终报告生成成功后先落库，若保存到报告表失败，可以只重试保存，不必再次调用模型。
ALTER TABLE analysis_sessions ADD COLUMN IF NOT EXISTS report_draft jsonb;
