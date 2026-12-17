-- Migration: access_guest_role_seed
--
-- Drive-style Access Plan AD88 (guest role) and AD89 (create permissions),
-- task B2. The catalog half; the enum value and the App agent allow-list are
-- in 20261217065312000_access_guest_role.
--
-- 1. The `guest` system roles, below member on the one ladder (AD88):
--    - account `guest`: `account.read` only. No `member.read` or
--      `group.read` (a guest sees themselves in the directory, as a member
--      does), no `billing.read`, no token actions.
--    - project `guest`: open the workspace, read the agents IAM lets it use,
--      start, read and stop its sessions, and list the Apps it may open.
--      Agents are closed by default, and the engine closes every other
--      object type to a guest unless a grant names them
--      (apps/api/src/iam/authorize.ts, `guestTier`). No member, change
--      request, trigger, room, artifact, gateway or git action.
--    An account guest reaches the account's one workspace at the project
--    `guest` tier, as an account member reaches it at the `member` tier.
--    Nobody holds either role until a person invites a guest.
--
-- 2. `project.agent.create` and `project.connector.create` (AD89): with
--    `path_access` on, either one lets a person create a new agent or
--    connector without manage on its folder; the creator manages the new
--    file only (AD19). The project roles `member` and `manager` get both
--    (owners and admins hold the project manager role implicitly); `guest`
--    gets neither. A custom role that writes agents (`project.agent.write`)
--    or connectors (`project.connector.write`) gets the matching create
--    action, so the role editor's Customize Edit cell does not turn partial
--    (precedent: 20261202140515082_config_automerge_permission). No route
--    asks either action while `path_access` is off.
--
-- 3. kortix.account_members ranks `guest` below `member` when a principal
--    holds more than one account-scope system role. Account roles are
--    written exclusive, so this is a tie-break only; the columns and their
--    types are unchanged.
--
-- mixed-version-safe: additive. An old API replica during the rollout:
--   * its catalog loader drops the two unknown actions (iam/catalog.ts,
--     VALID_ACTIONS filter); every verdict it knows is unchanged;
--   * it loads the two `guest` roles with the other system roles and never
--     assigns them: no request body it parses names `guest`;
--   * a guest invited on a new replica and served by an old one meets the
--     old engine, which ranks an unknown account role 0 and gives it no
--     project tier (`effectiveProjectRole`): the old replica denies the
--     guest, it never widens them.
-- backfill-safe: catalog tables only (kortix.roles, kortix.permissions,
--   kortix.role_permissions), written by migrations and the role editor; two
--   role rows, two permission rows, and one role_permissions row per role
--   that holds the matching write action. No user data or hot table is
--   scanned. The view is replaced in place.
set lock_timeout = '2s';
set statement_timeout = '30s';

INSERT INTO kortix.roles (account_id, key, name, description, scope_type, is_system)
SELECT * FROM (VALUES
  (NULL::uuid, 'guest', 'Guest', 'Sees only what is shared with them: no general access, no members list.', 'account', true),
  (NULL::uuid, 'guest', 'Guest', 'Uses only the agents, folders, config paths and Apps shared with them. Creates nothing.', 'project', true)
) AS v(account_id, key, name, description, scope_type, is_system)
WHERE NOT EXISTS (
  SELECT 1 FROM kortix.roles r
   WHERE r.account_id IS NULL AND r.key = v.key AND r.scope_type = v.scope_type
);

INSERT INTO kortix.role_permissions (role_id, action)
SELECT r.role_id, v.action
  FROM (VALUES
    ('account', 'account.read'),
    ('project', 'project.read'),
    ('project', 'project.agent.read'),
    ('project', 'project.app.read'),
    ('project', 'project.session.read'),
    ('project', 'project.session.start'),
    ('project', 'project.session.stop')
  ) AS v(scope_type, action)
  JOIN kortix.roles r
    ON r.account_id IS NULL AND r.key = 'guest' AND r.scope_type = v.scope_type
ON CONFLICT (role_id, action) DO NOTHING;

INSERT INTO kortix.permissions
  (action, scope_type, resource_type, delegable, description, area, level, implies)
VALUES
  ('project.agent.create', 'project', 'project', true,
   'Create a new agent. With Drive-style access on, the creator manages the new agent''s file only.',
   'customize', 'edit', '{}'::text[]),
  ('project.connector.create', 'project', 'project', true,
   'Create a new connector. With Drive-style access on, the creator manages the new connector''s file only.',
   'customize', 'edit', '{}'::text[])
ON CONFLICT (action) DO NOTHING;

-- The system project roles member and manager.
INSERT INTO kortix.role_permissions (role_id, action)
SELECT r.role_id, v.action
  FROM kortix.roles r
 CROSS JOIN (VALUES ('project.agent.create'), ('project.connector.create')) AS v(action)
 WHERE r.account_id IS NULL AND r.scope_type = 'project' AND r.key IN ('member', 'manager')
ON CONFLICT (role_id, action) DO NOTHING;

-- Every other role that writes agents or connectors (custom roles).
INSERT INTO kortix.role_permissions (role_id, action)
SELECT rp.role_id, 'project.agent.create'
  FROM kortix.role_permissions rp
 WHERE rp.action = 'project.agent.write'
ON CONFLICT (role_id, action) DO NOTHING;

INSERT INTO kortix.role_permissions (role_id, action)
SELECT rp.role_id, 'project.connector.create'
  FROM kortix.role_permissions rp
 WHERE rp.action = 'project.connector.write'
ON CONFLICT (role_id, action) DO NOTHING;

CREATE OR REPLACE VIEW kortix.account_members AS
SELECT m.user_id,
    m.account_id,
    COALESCE((
      SELECT r.key::kortix.account_role AS key
        FROM kortix.role_assignments ra
        JOIN kortix.roles r ON r.role_id = ra.role_id
       WHERE ra.account_id = m.account_id
         AND ra.principal_type::text = 'user'
         AND ra.principal_id = m.user_id
         AND ra.scope_type::text = ANY (ARRAY['account', 'workspace'])
         AND ra.object_type IS NULL
         AND r.account_id IS NULL
         AND r.scope_type::text = 'account'
         AND (ra.expires_at IS NULL OR ra.expires_at > now())
       ORDER BY (CASE r.key WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 WHEN 'member' THEN 1 ELSE 0 END) DESC
       LIMIT 1), 'member'::kortix.account_role) AS account_role,
    m.joined_at,
    m.is_super_admin,
    m.scim_external_id
   FROM kortix.account_memberships m;
