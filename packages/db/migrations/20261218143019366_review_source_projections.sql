-- Migration: review_source_projections
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Both a source trigger and the operator's bounded reconciliation call this
-- function. Lock order is always source, then inbox. Never copy held inputs,
-- raw permission arguments or connector responses into Review.
CREATE FUNCTION kortix.project_review_source(source_kind text, source_id uuid, scope_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, kortix
AS $$
DECLARE
  v_account uuid;
  v_session text;
  v_agent text;
  v_requester uuid;
  v_reviewer uuid;
  v_decider uuid;
  v_status text := 'human_review';
  v_result text;
  v_risk text := 'medium';
  v_ask text;
  v_label text;
  v_visual jsonb := '{}'::jsonb;
  v_part jsonb;
  v_created timestamptz;
  v_changed timestamptz;
  v_expires timestamptz;
  v_revision integer;
  v_item uuid;
  v_new_revision boolean;
  v_prior kortix.review_inbox_items%ROWTYPE;
  src record;
  assessed_base text;
  rating jsonb;
  override_rating jsonb;
  held boolean;
  ready boolean := false;
BEGIN
  -- review_v2 is default-off, always available, with no parent flag.
  SELECT account_id INTO v_account FROM kortix.projects
    WHERE project_id = scope_id AND metadata #> '{experimental,review_v2}' = 'true'::jsonb;
  IF NOT FOUND THEN RETURN false; END IF;

  CASE source_kind
  WHEN 'change_request' THEN
    SELECT cr.* INTO src FROM kortix.change_requests cr
      WHERE cr.cr_id = source_id AND cr.project_id = scope_id AND cr.account_id = v_account FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    v_session := src.origin_session_id;
    v_requester := src.created_by;
    v_created := src.created_at;
    v_changed := src.updated_at;
    held := src.head_ref LIKE 'held:%' OR coalesce(src.metadata ? 'held_change',false);
    v_ask := CASE WHEN held THEN 'Review change #' || src.number ELSE src.title END;
    v_label := 'Change #' || src.number;
    rating := src.metadata->'risk';
    override_rating := src.metadata->'risk_override';
    IF src.status <> 'open' THEN
      v_status := 'done';
      v_result := src.status::text;
      v_decider := coalesce(src.merged_by,src.closed_by);
    END IF;
    -- base_commit_sha is the base when the request opened. The assessment
    -- records the tip the reviewer actually saw, which may have advanced.
    -- The merge service reclassifies the exact commits before each push.
    IF NOT held AND rating->>'rules_version' = '4'
      AND rating->>'head_sha' = src.head_commit_sha
      AND nullif(rating->>'base_sha','') IS NOT NULL
      AND rating->>'level' IN ('low','medium','high') THEN
      assessed_base := rating->>'base_sha';
      v_risk := rating->>'level';
      IF override_rating->>'head_sha' = src.head_commit_sha AND override_rating->>'level' IN ('medium','high') THEN
        IF v_risk <> 'high' THEN v_risk := override_rating->>'level'; END IF;
      END IF;
      ready := v_risk = 'low' AND src.status = 'open' AND rating->'ready' = 'true'::jsonb
        AND coalesce(jsonb_typeof(rating->'blocked'),'null') = 'null';
      IF v_risk = 'low' AND src.status = 'open' THEN
        v_expires := greatest(
          coalesce(kortix.try_timestamptz(src.metadata->>'last_activity_at'),src.created_at) + interval '7 days',
          kortix.try_timestamptz(src.metadata #>> '{auto_merge_lease,expires_at}'));
      END IF;
    END IF;
    v_visual := jsonb_build_object('head',src.head_commit_sha,'base',coalesce(assessed_base,src.base_commit_sha),
      'head_branch',src.head_ref,'base_branch',src.base_ref,'ready',coalesce(ready,false),
      'held_revision',src.metadata #>> '{held_change,revision}');
  WHEN 'connector' THEN
    SELECT c.session_id, c.acting_user_id, c.approved_by, c.risk, c.status, c.created_at, c.resolved_at, c.expires_at, c.action_path
      INTO src FROM kortix.connector_calls c
      WHERE c.execution_id = source_id AND c.project_id = scope_id AND c.account_id = v_account FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    v_session := src.session_id::text;
    IF v_session IS NULL THEN v_requester := src.acting_user_id; END IF;
    v_created := src.created_at;
    v_changed := coalesce(src.resolved_at,src.created_at);
    v_expires := src.expires_at;
    v_risk := CASE src.risk WHEN 'read' THEN 'low' WHEN 'destructive' THEN 'high' ELSE 'medium' END;
    v_ask := 'Allow ' || src.action_path || '?';
    v_label := 'Connector approval';
    IF src.status <> 'pending_approval' THEN
      v_status := CASE WHEN src.status = 'expired' THEN 'expired' ELSE 'done' END;
      v_result := src.status::text;
      v_decider := src.approved_by;
    END IF;
  WHEN 'question' THEN
    SELECT q.session_id, q.asked_at, q.answered_at, q.answers IS NOT NULL AS answered, q.updated_at,
      q.expires_at, q.request_id, q.questions INTO src FROM kortix.session_pending_questions q
      WHERE q.id = source_id AND q.project_id = scope_id AND q.account_id = v_account FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    v_session := src.session_id;
    v_created := src.asked_at;
    v_changed := src.updated_at;
    v_expires := src.expires_at;
    v_risk := 'none';
    v_ask := coalesce(nullif(src.questions #>> '{0,question}',''),src.questions #>> '{0,header}');
    v_label := 'Question';
    v_visual := jsonb_build_object('request_id',src.request_id);
    v_part := jsonb_build_object('type','question','questions',src.questions);
    IF src.answered_at IS NOT NULL THEN
      v_status := CASE WHEN src.answered THEN 'done' ELSE 'dismissed' END;
      v_result := CASE WHEN src.answered THEN 'answered' ELSE 'dismissed' END;
    END IF;
  WHEN 'permission' THEN
    SELECT p.session_id, p.asked_at, p.updated_at, p.expires_at, p.tool, p.request_id, p.decision,
      p.decided_at, p.decided_by, p.args_hash INTO src FROM kortix.session_pending_permissions p
      WHERE p.id = source_id AND p.project_id = scope_id AND p.account_id = v_account FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    v_session := src.session_id;
    v_created := src.asked_at;
    v_changed := src.updated_at;
    v_expires := src.expires_at;
    v_risk := 'high';
    v_ask := 'Allow ' || src.tool || '?';
    v_label := 'Tool permission';
    v_visual := jsonb_build_object('request_id',src.request_id);
    v_part := jsonb_build_object('type','text','digest',src.args_hash,'text',v_label);
    IF src.decided_at IS NOT NULL THEN
      v_status := CASE src.decision WHEN 'expired' THEN 'expired' WHEN 'withdrawn' THEN 'dismissed' ELSE 'done' END;
      v_result := src.decision;
      v_decider := src.decided_by;
    END IF;
  ELSE RAISE EXCEPTION 'Unknown review source';
  END CASE;

  SELECT * INTO v_prior FROM kortix.review_inbox_items
    WHERE project_id = scope_id AND kind = source_kind AND source_key = source_id::text FOR UPDATE;
  -- Terminal audit rows are not evidence that a decision was requested.
  IF v_prior.id IS NULL AND v_status <> 'human_review' THEN RETURN false; END IF;
  IF source_kind = 'change_request' AND v_expires IS NOT NULL AND v_prior.id IS NOT NULL THEN
    -- A new head or reopen starts a new idle window. Bookkeeping does not.
    IF v_prior.main_visual->>'head' IS DISTINCT FROM v_visual->>'head' OR v_prior.outcome = 'closed' THEN
      v_expires := greatest(v_expires, now() + interval '7 days');
    ELSE
      v_expires := greatest(v_expires, v_prior.expires_at);
    END IF;
  END IF;
  IF v_status = 'human_review' AND v_expires <= now() THEN
    v_status := 'expired';
    v_result := 'expired';
  END IF;
  -- Missing session identity must never turn a wrapper into the reviewer.
  IF v_session IS NOT NULL THEN
    SELECT agent_name, CASE WHEN origin <> 'backend' THEN created_by END INTO v_agent,v_reviewer
      FROM kortix.project_sessions WHERE session_id = v_session AND project_id = scope_id AND account_id = v_account;
  ELSIF source_kind IN ('change_request','connector') THEN
    v_reviewer := v_requester;
  END IF;
  v_requester := coalesce(v_requester, v_reviewer);
  v_agent := coalesce(v_agent,'');
  v_ask := coalesce(nullif(left(btrim(regexp_replace(v_ask,'[[:cntrl:]]+',' ','g')),200),''),v_label);
  v_visual := v_visual || jsonb_build_object('type','capture','source',source_kind,'label',v_label);
  v_new_revision := v_prior.id IS NULL OR v_prior.ask <> v_ask
    OR (v_prior.main_visual - 'ready') <> (v_visual - 'ready')
    OR (v_prior.phase IN ('done','expired','dismissed') AND v_status = 'human_review')
    OR (v_part IS NOT NULL AND v_part IS DISTINCT FROM (
      SELECT part FROM kortix.review_artifacts WHERE item_id = v_prior.id
        AND revision = v_prior.current_revision AND ordinal = 1));
  IF v_prior.id IS NOT NULL AND NOT v_new_revision
     AND (v_prior.phase,v_prior.outcome,v_prior.main_visual,v_prior.risk,v_prior.origin_session_id,
          v_prior.requester_id,v_prior.reviewer_id,v_prior.expires_at,v_prior.account_id)
       IS NOT DISTINCT FROM (v_status,v_result,v_visual,v_risk,v_session,
          v_requester,v_reviewer,v_expires,v_account)
  THEN RETURN false; END IF;
  v_revision := coalesce(v_prior.current_revision,0) + v_new_revision::int;
  IF v_prior.id IS NULL THEN
    INSERT INTO kortix.review_inbox_items
      (project_id,account_id,kind,source_key,subject_key,origin_agent,origin_session_id,requester_id,
       reviewer_id,phase,outcome,risk,ask,main_visual,current_revision,created_at,updated_at,expires_at)
    VALUES (scope_id,v_account,source_kind,source_id::text,source_kind || ':' || source_id,v_agent,
      v_session,v_requester,v_reviewer,v_status,v_result,v_risk,v_ask,v_visual,v_revision,v_created,v_changed,v_expires)
    RETURNING id INTO v_item;
  ELSE
    v_item := v_prior.id;
    UPDATE kortix.review_inbox_items SET account_id = v_account, origin_session_id = v_session,
      requester_id = v_requester, reviewer_id = v_reviewer, phase = v_status, outcome = v_result,
      risk = v_risk, ask = v_ask, main_visual = v_visual, current_revision = v_revision,
      updated_at = greatest(updated_at,v_changed), expires_at = v_expires WHERE id = v_item;
  END IF;
  IF v_new_revision THEN
    INSERT INTO kortix.review_revisions (item_id,revision,ask,created_at,created_by)
      VALUES (v_item,v_revision,v_ask,v_changed,v_requester);
    INSERT INTO kortix.review_artifacts (item_id,revision,ordinal,part) VALUES
      (v_item,v_revision,0,v_visual - 'head_branch' - 'base_branch');
    IF v_part IS NOT NULL THEN
      INSERT INTO kortix.review_artifacts (item_id,revision,ordinal,part) VALUES (v_item,v_revision,1,v_part);
    END IF;
    INSERT INTO kortix.review_events (item_id,revision,actor_id,actor_agent,event_type,created_at)
      VALUES (v_item,v_revision,v_requester,nullif(v_agent,''),'submitted',v_changed);
  END IF;
  IF v_result IS NOT NULL AND (v_prior.phase,v_prior.outcome) IS DISTINCT FROM (v_status,v_result) THEN
    INSERT INTO kortix.review_events (item_id,revision,actor_id,event_type,created_at)
      VALUES (v_item,v_revision,v_decider,v_result,CASE WHEN v_status = 'expired' THEN coalesce(v_expires,v_changed) ELSE v_changed END);
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION kortix.review_source_changed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, kortix
AS $$
DECLARE
  row_id uuid;
  row_project uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_project := OLD.project_id;
    IF TG_ARGV[0] = 'change_request' THEN
      row_id := OLD.cr_id;
    ELSIF TG_ARGV[0] = 'connector' THEN
      row_id := OLD.execution_id;
    ELSE
      row_id := OLD.id;
    END IF;
    DELETE FROM kortix.review_inbox_items
      WHERE project_id = row_project AND kind = TG_ARGV[0] AND source_key = row_id::text;
    RETURN OLD;
  END IF;
  -- Most connector calls run immediately. Keep them out of Review.
  IF TG_ARGV[0] = 'connector' THEN
    IF NEW.status <> 'pending_approval' AND (TG_OP = 'INSERT' OR OLD.status <> 'pending_approval') THEN RETURN NEW; END IF;
    row_id := NEW.execution_id;
  ELSIF TG_ARGV[0] = 'change_request' THEN
    row_id := NEW.cr_id;
  ELSE
    row_id := NEW.id;
  END IF;
  PERFORM kortix.project_review_source(TG_ARGV[0],row_id,NEW.project_id);
  RETURN NEW;
END
$$;

CREATE TRIGGER review_change_request AFTER INSERT OR UPDATE OR DELETE ON kortix.change_requests
  FOR EACH ROW EXECUTE FUNCTION kortix.review_source_changed('change_request');
CREATE TRIGGER review_connector AFTER INSERT OR UPDATE OR DELETE ON kortix.connector_calls
  FOR EACH ROW EXECUTE FUNCTION kortix.review_source_changed('connector');
CREATE TRIGGER review_question AFTER INSERT OR UPDATE OR DELETE ON kortix.session_pending_questions
  FOR EACH ROW EXECUTE FUNCTION kortix.review_source_changed('question');
CREATE TRIGGER review_permission AFTER INSERT OR UPDATE OR DELETE ON kortix.session_pending_permissions
  FOR EACH ROW EXECUTE FUNCTION kortix.review_source_changed('permission');

REVOKE EXECUTE ON FUNCTION kortix.project_review_source(text,uuid,uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION kortix.review_source_changed() FROM PUBLIC;
