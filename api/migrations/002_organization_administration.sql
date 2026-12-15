-- Additive administration foundation. Apply only after review and on the
-- Workspace Hub database with a schema-owner role (never synexis_app).
BEGIN;

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'synexis_app') THEN
    RAISE EXCEPTION 'Required runtime role synexis_app does not exist';
  END IF;
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'synexis_app') THEN
    RAISE EXCEPTION 'Runtime role synexis_app must not be superuser or BYPASSRLS';
  END IF;
  IF current_user = 'synexis_app' THEN
    RAISE EXCEPTION 'Run this migration with a separate schema-owner role';
  END IF;
  IF to_regclass('workspace_auth.organizations') IS NULL
     OR to_regclass('workspace_auth.memberships') IS NULL
     OR to_regclass('workspace_auth.external_identities') IS NULL THEN
    RAISE EXCEPTION 'OIDC identity foundation migration 001 must be applied first';
  END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS workspace_auth.role_definitions (
  role_key text PRIMARY KEY CHECK (role_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  display_name text NOT NULL,
  permissions text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO workspace_auth.role_definitions (role_key, display_name, permissions) VALUES
  ('organization_admin', 'Organization Administrator', ARRAY[
    'organization.read', 'organization.settings.manage',
    'members.read', 'members.manage', 'roles.assign', 'invitations.manage',
    'projects.read', 'projects.manage', 'tasks.read', 'tasks.manage',
    'opportunities.read', 'opportunities.manage',
    'finance.read', 'finance.manage', 'management.read', 'management.manage',
    'audit.read', 'governance.manage'
  ]),
  ('manager', 'Manager', ARRAY[
    'organization.read', 'projects.read', 'projects.manage',
    'tasks.read', 'tasks.manage', 'opportunities.read', 'opportunities.manage', 'members.read'
  ]),
  ('finance_manager', 'Finance Manager', ARRAY[
    'organization.read', 'finance.read', 'finance.manage'
  ]),
  ('finance_viewer', 'Finance Viewer', ARRAY[
    'organization.read', 'finance.read'
  ]),
  ('member', 'Member', ARRAY[
    'organization.read', 'projects.read', 'tasks.read', 'opportunities.read', 'members.read'
  ])
ON CONFLICT (role_key) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  permissions = EXCLUDED.permissions;

CREATE TABLE IF NOT EXISTS workspace_auth.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  actor_issuer text NOT NULL,
  actor_subject text NOT NULL,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.-]{1,95}$'),
  target_issuer text,
  target_subject text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_org_time_idx
  ON workspace_auth.audit_events (organization_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS workspace_auth.invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  email_normalized text NOT NULL CHECK (email_normalized = lower(trim(email_normalized))),
  role text NOT NULL REFERENCES workspace_auth.role_definitions(role_key),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  invited_by_issuer text NOT NULL,
  invited_by_subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by_issuer text,
  accepted_by_subject text,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((accepted_at IS NULL) = (accepted_by_subject IS NULL))
);
CREATE INDEX IF NOT EXISTS invitations_org_pending_idx
  ON workspace_auth.invitations (organization_id, expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS invitations_one_pending_per_email_idx
  ON workspace_auth.invitations (organization_id, email_normalized)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE OR REPLACE FUNCTION workspace_auth.has_permission(
  p_issuer text, p_subject text, p_organization_id uuid, p_permission text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM workspace_auth.external_identities e
    JOIN workspace_auth.users u ON u.id = e.user_id AND u.status = 'active'
    JOIN workspace_auth.memberships m ON m.user_id = u.id AND m.status = 'active'
    JOIN workspace_auth.organizations o ON o.id = m.organization_id AND o.status = 'active'
    JOIN workspace_auth.role_definitions r ON r.role_key = m.role
    WHERE e.issuer = p_issuer AND e.subject = p_subject
      AND o.id = p_organization_id AND p_permission = ANY(r.permissions)
  )
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.has_current_permission(p_permission text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM workspace_auth.memberships m
    JOIN workspace_auth.users u ON u.id = m.user_id AND u.status = 'active'
    JOIN workspace_auth.role_definitions r ON r.role_key = m.role
    JOIN workspace_auth.organizations o ON o.id = m.organization_id AND o.status = 'active'
    WHERE m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND m.status = 'active'
      AND p_permission = ANY(r.permissions)
  )
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_list_members(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid
) RETURNS TABLE (
  issuer text, subject text, role text, status text, created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'members.read') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT e.issuer, e.subject, m.role, m.status, m.created_at
    FROM workspace_auth.memberships m
    JOIN workspace_auth.users u ON u.id = m.user_id
    JOIN workspace_auth.external_identities e ON e.user_id = u.id
    WHERE m.organization_id = p_organization_id
    ORDER BY m.created_at, e.subject;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_set_membership(
  p_actor_issuer text, p_actor_subject text,
  p_target_issuer text, p_target_subject text,
  p_organization_id uuid, p_role text, p_status text
) RETURNS TABLE (issuer text, subject text, role text, status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE
  v_actor_user uuid;
  v_target_user uuid;
  v_old_role text;
  v_old_status text;
  v_count integer;
BEGIN
  PERFORM 1 FROM workspace_auth.organizations WHERE id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'organization not found' USING ERRCODE = 'P0002'; END IF;
  SELECT e.user_id INTO v_actor_user
    FROM workspace_auth.external_identities e
    JOIN workspace_auth.memberships m ON m.user_id = e.user_id
    WHERE e.issuer = p_actor_issuer AND e.subject = p_actor_subject
      AND m.organization_id = p_organization_id AND m.status = 'active'
      AND m.role = 'organization_admin';
  IF v_actor_user IS NULL THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF p_target_issuer <> p_actor_issuer THEN
    RAISE EXCEPTION 'cross-issuer membership changes are not allowed' USING ERRCODE = '42501';
  END IF;
  IF (p_role IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workspace_auth.role_definitions r WHERE r.role_key = p_role))
     OR (p_status IS NOT NULL AND p_status NOT IN ('active', 'suspended'))
     OR (p_role IS NULL AND p_status IS NULL) THEN
    RAISE EXCEPTION 'invalid membership role or status' USING ERRCODE = '22023';
  END IF;
  SELECT e.user_id INTO v_target_user FROM workspace_auth.external_identities e
    WHERE e.issuer = p_target_issuer AND e.subject = p_target_subject;
  IF v_target_user IS NULL THEN RAISE EXCEPTION 'identity not found' USING ERRCODE = 'P0002'; END IF;
  SELECT m.role, m.status INTO v_old_role, v_old_status
    FROM workspace_auth.memberships m
    WHERE m.user_id = v_target_user AND m.organization_id = p_organization_id
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'membership not found' USING ERRCODE = 'P0002'; END IF;
  IF v_old_role = 'organization_admin' AND v_old_status = 'active'
     AND (coalesce(p_role, v_old_role) <> 'organization_admin' OR coalesce(p_status, v_old_status) <> 'active') THEN
    SELECT count(*) INTO v_count FROM workspace_auth.memberships m
      WHERE m.organization_id = p_organization_id AND m.role = 'organization_admin' AND m.status = 'active';
    IF v_count <= 1 THEN RAISE EXCEPTION 'cannot remove the last active organization administrator' USING ERRCODE = '23514'; END IF;
  END IF;
  UPDATE workspace_auth.memberships m SET role = coalesce(p_role, v_old_role), status = coalesce(p_status, v_old_status)
    WHERE m.user_id = v_target_user AND m.organization_id = p_organization_id;
  INSERT INTO workspace_auth.audit_events (
    organization_id, actor_issuer, actor_subject, action, target_issuer, target_subject, details
  ) VALUES (
    p_organization_id, p_actor_issuer, p_actor_subject, 'membership.updated',
    p_target_issuer, p_target_subject,
    jsonb_build_object('oldRole', v_old_role, 'newRole', coalesce(p_role, v_old_role), 'oldStatus', v_old_status, 'newStatus', coalesce(p_status, v_old_status))
  );
  RETURN QUERY SELECT p_target_issuer, p_target_subject, coalesce(p_role, v_old_role), coalesce(p_status, v_old_status);
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_create_invitation(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid,
  p_email text, p_role text, p_token_hash text
) RETURNS TABLE (id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_id uuid; v_expires timestamptz;
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'invitations.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_email IS NULL OR length(trim(p_email)) > 254 OR p_email !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
     OR p_role IS NULL OR NOT EXISTS (SELECT 1 FROM workspace_auth.role_definitions r WHERE r.role_key = p_role)
     OR p_token_hash IS NULL OR p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid invitation' USING ERRCODE = '22023';
  END IF;
  UPDATE workspace_auth.invitations AS i SET revoked_at = now()
    WHERE i.organization_id = p_organization_id AND i.email_normalized = lower(trim(p_email))
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at <= now();
  INSERT INTO workspace_auth.invitations (
    organization_id, email_normalized, role, token_hash, invited_by_issuer, invited_by_subject, expires_at
  ) VALUES (
    p_organization_id, lower(trim(p_email)), p_role, p_token_hash, p_actor_issuer, p_actor_subject, now() + interval '7 days'
  ) RETURNING invitations.id, invitations.expires_at INTO v_id, v_expires;
  INSERT INTO workspace_auth.audit_events (
    organization_id, actor_issuer, actor_subject, action, details
  ) VALUES (
    p_organization_id, p_actor_issuer, p_actor_subject, 'invitation.created',
    jsonb_build_object('invitationId', v_id, 'email', lower(trim(p_email)), 'role', p_role)
  );
  RETURN QUERY SELECT v_id, v_expires;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_list_invitations(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid
) RETURNS TABLE (
  id uuid, email text, role text, created_at timestamptz, expires_at timestamptz,
  accepted_at timestamptz, revoked_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'invitations.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT i.id, i.email_normalized, i.role, i.created_at, i.expires_at, i.accepted_at, i.revoked_at
    FROM workspace_auth.invitations i WHERE i.organization_id = p_organization_id
    ORDER BY i.created_at DESC LIMIT 200;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_revoke_invitation(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid, p_invitation_id uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_email text;
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'invitations.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE workspace_auth.invitations i SET revoked_at = now()
    WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
    RETURNING i.email_normalized INTO v_email;
  IF NOT FOUND THEN RAISE EXCEPTION 'pending invitation not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO workspace_auth.audit_events (organization_id, actor_issuer, actor_subject, action, details)
    VALUES (p_organization_id, p_actor_issuer, p_actor_subject, 'invitation.revoked',
      jsonb_build_object('invitationId', p_invitation_id, 'email', v_email));
  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.accept_invitation(
  p_issuer text, p_subject text, p_email text, p_email_verified boolean, p_token_hash text
) RETURNS TABLE (organization_id uuid, organization_slug text, organization_name text, role text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_inv workspace_auth.invitations%ROWTYPE; v_user uuid; v_user_status text;
BEGIN
  IF p_email_verified IS DISTINCT FROM true OR p_email IS NULL OR p_subject IS NULL OR p_issuer !~ '^https://'
     OR p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'verified OIDC email and identity are required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_inv FROM workspace_auth.invitations i
    WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL
      AND i.expires_at > now()
    FOR UPDATE;
  IF NOT FOUND OR v_inv.email_normalized <> lower(trim(p_email)) THEN
    RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE = 'P0002';
  END IF;
  IF p_issuer <> v_inv.invited_by_issuer THEN
    RAISE EXCEPTION 'invitation issuer mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT e.user_id, u.status INTO v_user, v_user_status
    FROM workspace_auth.external_identities e JOIN workspace_auth.users u ON u.id = e.user_id
    WHERE e.issuer = p_issuer AND e.subject = p_subject FOR UPDATE OF e, u;
  IF v_user IS NULL THEN
    INSERT INTO workspace_auth.users DEFAULT VALUES RETURNING id INTO v_user;
    INSERT INTO workspace_auth.external_identities (issuer, subject, user_id) VALUES (p_issuer, p_subject, v_user);
  ELSIF v_user_status <> 'active' THEN
    RAISE EXCEPTION 'identity account is suspended' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM workspace_auth.memberships m WHERE m.user_id = v_user AND m.organization_id = v_inv.organization_id) THEN
    RAISE EXCEPTION 'identity already has organization membership' USING ERRCODE = '23505';
  END IF;
  INSERT INTO workspace_auth.memberships (user_id, organization_id, role, status)
    VALUES (v_user, v_inv.organization_id, v_inv.role, 'active');
  UPDATE workspace_auth.invitations SET accepted_at = now(), accepted_by_issuer = p_issuer,
    accepted_by_subject = p_subject WHERE id = v_inv.id;
  INSERT INTO workspace_auth.audit_events (
    organization_id, actor_issuer, actor_subject, action, target_issuer, target_subject, details
  ) VALUES (
    v_inv.organization_id, p_issuer, p_subject, 'invitation.accepted', p_issuer, p_subject,
    jsonb_build_object('invitationId', v_inv.id, 'role', v_inv.role)
  );
  RETURN QUERY SELECT o.id, o.slug, o.display_name, v_inv.role
    FROM workspace_auth.organizations o WHERE o.id = v_inv.organization_id;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_list_audit(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid, p_limit integer DEFAULT 100
) RETURNS TABLE (
  id uuid, action text, actor_issuer text, actor_subject text,
  target_issuer text, target_subject text, details jsonb, occurred_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'audit.read') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT a.id, a.action, a.actor_issuer, a.actor_subject,
      a.target_issuer, a.target_subject, a.details, a.occurred_at
    FROM workspace_auth.audit_events a WHERE a.organization_id = p_organization_id
    ORDER BY a.occurred_at DESC LIMIT greatest(1, least(coalesce(p_limit, 100), 200));
END
$function$;

REVOKE ALL ON workspace_auth.role_definitions, workspace_auth.audit_events, workspace_auth.invitations FROM PUBLIC, synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.has_permission(text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.has_current_permission(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_members(text,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_set_membership(text,text,text,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_create_invitation(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_invitations(text,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_revoke_invitation(text,text,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.accept_invitation(text,text,text,boolean,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_audit(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_members(text,text,uuid) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_set_membership(text,text,text,text,uuid,text,text) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_create_invitation(text,text,uuid,text,text,text) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_invitations(text,text,uuid) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_revoke_invitation(text,text,uuid,uuid) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.accept_invitation(text,text,text,boolean,text) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_audit(text,text,uuid,integer) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.has_current_permission(text) TO synexis_app;

COMMIT;
