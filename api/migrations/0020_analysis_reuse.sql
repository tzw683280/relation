ALTER TABLE analysis_sessions ADD COLUMN analysis_profile text;
CREATE INDEX analysis_profile_lookup ON analysis_sessions(user_id,contact_id,analysis_profile);
-- Keep metering separate from the bounded session diagnostics and encrypted result cache.
CREATE TABLE analysis_call_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES contacts(id) ON DELETE CASCADE,
  session_id uuid REFERENCES analysis_sessions(id) ON DELETE SET NULL,
  fingerprint text NOT NULL, wire_hash text NOT NULL, stage text NOT NULL, provider text NOT NULL, model text NOT NULL,
  attempt integer NOT NULL, status text NOT NULL DEFAULT 'pending',
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  input_tokens integer, output_tokens integer, reasoning_tokens integer, cached_tokens integer,
  write_tokens integer, local_hits integer NOT NULL DEFAULT 0,
  billed_amount numeric, currency text, tariff_version text, tariff_effective_at timestamptz
);
CREATE UNIQUE INDEX analysis_one_active ON analysis_call_usage(user_id,fingerprint) WHERE status='pending';
CREATE INDEX analysis_by_key ON analysis_call_usage(user_id,fingerprint,started_at DESC);
CREATE TABLE analysis_results (
  call_id uuid PRIMARY KEY REFERENCES analysis_call_usage(id) ON DELETE CASCADE,
  session_id uuid REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  result jsonb NOT NULL
);
-- Keep the original session and its evidence intact when only a range changes.
CREATE TABLE analysis_units (
  session_id uuid REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  first_id uuid NOT NULL, depends_on uuid, ids uuid[] NOT NULL, invalid boolean NOT NULL DEFAULT false,
  PRIMARY KEY(session_id,first_id)
);
CREATE INDEX analysis_unit_messages ON analysis_units USING gin(ids);
CREATE TABLE analysis_changes (
  message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION relation_analysis_invalidate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.content,OLD.sender_id,OLD.sender_name,OLD.sender_is_self,OLD.sent_at,OLD.seq,OLD.kind,OLD.external_id,OLD.conversation_id,OLD.metadata,OLD.media_url)
    IS NOT DISTINCT FROM (NEW.content,NEW.sender_id,NEW.sender_name,NEW.sender_is_self,NEW.sent_at,NEW.seq,NEW.kind,NEW.external_id,NEW.conversation_id,NEW.metadata,NEW.media_url)
  THEN RETURN NULL; END IF;
  -- A segment uses the previous segment's closing observations as a bridge.
  UPDATE analysis_units a SET invalid=true WHERE NOT a.invalid AND
    (a.ids @> ARRAY[OLD.id] OR (a.session_id,a.depends_on) IN (
      SELECT session_id,first_id FROM analysis_units WHERE ids @> ARRAY[OLD.id]
    ));
  IF TG_OP='UPDATE' THEN
    INSERT INTO analysis_changes(message_id,user_id) VALUES(OLD.id,OLD.user_id)
    ON CONFLICT(message_id) DO UPDATE SET changed_at=clock_timestamp();
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER analysis_message_change AFTER UPDATE OR DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION relation_analysis_invalidate();
