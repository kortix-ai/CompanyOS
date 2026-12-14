-- Migration: invitation_origin_handoff
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Account and directory writers set these fields, including older API pods.
-- Project grant merges and project resends do not. Invalidate provenance even
-- when the assigned value is unchanged: the statement expresses new ownership.
CREATE FUNCTION kortix.clear_project_invitation_origin() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_for_project_id := NULL;
  RETURN NEW;
END;
$$;

CREATE TRIGGER account_invitations_origin_handoff
BEFORE UPDATE OF invited_by, initial_role ON kortix.account_invitations
FOR EACH ROW EXECUTE FUNCTION kortix.clear_project_invitation_origin();
