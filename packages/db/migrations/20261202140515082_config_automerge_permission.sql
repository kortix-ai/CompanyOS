-- Migration: config_automerge_permission
--
-- NEW project.config.automerge: an agent's own configuration change request
-- merges without review, where the hidden workspace flag
-- change_request_automerge is on. No route asserts it yet (a later change adds
-- the check), so this row changes no verdict today.
--
-- Separate from project.gitops.merge, which also merges other sessions' change
-- requests: neither implies the other (implies = {}).
--
-- Who holds it: exactly the roles that hold project.gitops.merge, system AND
-- custom (in the seed: project Manager; owner and admin reach it through their
-- implicit Manager). A person who can merge today can grant it to an agent; a
-- person who cannot merge cannot. An agent with kortix_permissions "*" holds it
-- through the default agent ceiling (every grantable action).
--
-- mixed-version-safe: additive only. An old API replica's catalog loader drops
-- a row whose action it does not know (VALID_ACTIONS filter in iam/catalog.ts),
-- and a role_permissions row it does not know grants nothing it asserts.
--
-- backfill-safe: kortix.permissions gets one catalog row; kortix.role_permissions
-- gets one row per role that holds project.gitops.merge (the built-in Manager
-- plus custom roles: tens of rows). Catalog tables written only by migrations
-- and the role editor; no user data or hot table is scanned.
set lock_timeout = '2s';
set statement_timeout = '30s';

INSERT INTO kortix.permissions
  (action, scope_type, resource_type, delegable, description, area, level, implies)
VALUES ('project.config.automerge', 'project', 'project', true,
  'Merge your own configuration change requests without review, where change request auto-merge is on.',
  'git', 'edit', '{}'::text[])
ON CONFLICT (action) DO NOTHING;

INSERT INTO kortix.role_permissions (role_id, action)
SELECT rp.role_id, 'project.config.automerge'
  FROM kortix.role_permissions rp
 WHERE rp.action = 'project.gitops.merge'
ON CONFLICT (role_id, action) DO NOTHING;
