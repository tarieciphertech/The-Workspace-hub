-- Additive identity and membership foundation for the Oracle PostgreSQL DB.
-- Review and test with a schema-owner role before applying anywhere.
-- The runtime role (synexis_app) must not own these tables or have BYPASSRLS.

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
    RAISE EXCEPTION 'Run this migration with a separate schema-owner role, not synexis_app';
  END IF;
END
$migration$;

CREATE SCHEMA IF NOT EXISTS workspace_auth AUTHORIZATION CURRENT_USER;
REVOKE ALL ON SCHEMA workspace_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA workspace_auth TO synexis_app;

CREATE TABLE IF NOT EXISTS workspace_auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_auth.external_identities (
  issuer text NOT NULL CHECK (issuer ~ '^https://'),
  subject text NOT NULL CHECK (length(subject) > 0),
  user_id uuid NOT NULL REFERENCES workspace_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE IF NOT EXISTS workspace_auth.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_auth.memberships (
  user_id uuid NOT NULL REFERENCES workspace_auth.users(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_-]{0,63}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, organization_id)
);

-- Opaque browser sessions and one-time OIDC transactions. Payloads are
-- application-encrypted with AES-256-GCM; IDs stored here are SHA-256 hashes.
CREATE TABLE IF NOT EXISTS workspace_auth.oidc_private_data (
  kind text NOT NULL CHECK (kind IN ('session', 'transaction')),
  id_hash text NOT NULL CHECK (id_hash ~ '^[a-f0-9]{64}$'),
  iv bytea NOT NULL CHECK (octet_length(iv) = 12),
  auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
  ciphertext bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, id_hash)
);
CREATE INDEX IF NOT EXISTS oidc_private_data_expiry_idx
  ON workspace_auth.oidc_private_data(expires_at);

CREATE INDEX IF NOT EXISTS external_identities_user_id_idx
  ON workspace_auth.external_identities(user_id);
CREATE INDEX IF NOT EXISTS memberships_organization_status_idx
  ON workspace_auth.memberships(organization_id, status, user_id);

-- Only these fixed SECURITY DEFINER functions expose identity/membership data
-- to the API role. The API role receives no direct access to those tables.
CREATE OR REPLACE FUNCTION workspace_auth.resolve_identity(p_issuer text, p_subject text)
RETURNS TABLE (
  user_id uuid,
  organization_id uuid,
  organization_slug text,
  organization_name text,
  membership_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
  SELECT u.id, o.id, o.slug, o.display_name, m.role
  FROM workspace_auth.external_identities AS e
  JOIN workspace_auth.users AS u ON u.id = e.user_id AND u.status = 'active'
  JOIN workspace_auth.memberships AS m ON m.user_id = u.id AND m.status = 'active'
  JOIN workspace_auth.organizations AS o ON o.id = m.organization_id AND o.status = 'active'
  WHERE e.issuer = p_issuer AND e.subject = p_subject
  ORDER BY o.slug
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.authorize_membership(
  p_issuer text,
  p_subject text,
  p_organization_id uuid
)
RETURNS TABLE (
  user_id uuid,
  organization_id uuid,
  organization_slug text,
  organization_name text,
  membership_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
  SELECT u.id, o.id, o.slug, o.display_name, m.role
  FROM workspace_auth.external_identities AS e
  JOIN workspace_auth.users AS u ON u.id = e.user_id AND u.status = 'active'
  JOIN workspace_auth.memberships AS m ON m.user_id = u.id AND m.status = 'active'
  JOIN workspace_auth.organizations AS o ON o.id = m.organization_id AND o.status = 'active'
  WHERE e.issuer = p_issuer
    AND e.subject = p_subject
    AND o.id = p_organization_id
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.can_access_current_organization(p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM workspace_auth.memberships AS m
    JOIN workspace_auth.users AS u ON u.id = m.user_id AND u.status = 'active'
    WHERE m.organization_id = p_organization_id
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.status = 'active'
      AND p_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  )
$function$;

REVOKE ALL ON ALL TABLES IN SCHEMA workspace_auth FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA workspace_auth FROM PUBLIC;
GRANT SELECT ON workspace_auth.organizations TO synexis_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_auth.oidc_private_data TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.resolve_identity(text, text) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.authorize_membership(text, text, uuid) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.can_access_current_organization(uuid) TO synexis_app;

ALTER TABLE workspace_auth.organizations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS organization_member_read ON workspace_auth.organizations;
CREATE POLICY organization_member_read ON workspace_auth.organizations
  FOR SELECT TO synexis_app
  USING (
    status = 'active'
    AND
    id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND workspace_auth.can_access_current_organization(id)
  );

COMMIT;
