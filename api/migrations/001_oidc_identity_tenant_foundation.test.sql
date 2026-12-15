-- Integration check for a disposable PostgreSQL 16 database after migration.
-- Run as postgres; all seeded rows are rolled back at the end.
\set ON_ERROR_STOP on

BEGIN;

INSERT INTO workspace_auth.users (id) VALUES
  ('11111111-1111-4111-8111-111111111111'),
  ('44444444-4444-4444-8444-444444444444');

INSERT INTO workspace_auth.external_identities (issuer, subject, user_id) VALUES
  ('https://auth.synexistech.co.zw', 'tenant-a-subject', '11111111-1111-4111-8111-111111111111'),
  ('https://auth.synexistech.co.zw', 'tenant-b-subject', '44444444-4444-4444-8444-444444444444');

INSERT INTO workspace_auth.organizations (id, slug, display_name) VALUES
  ('22222222-2222-4222-8222-222222222222', 'tenant-a', 'Tenant A'),
  ('33333333-3333-4333-8333-333333333333', 'tenant-b', 'Tenant B');

INSERT INTO workspace_auth.memberships (user_id, organization_id, role) VALUES
  ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'partner'),
  ('44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', 'member');

SELECT set_config('app.user_id', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('app.organization_id', '22222222-2222-4222-8222-222222222222', true);
SET LOCAL ROLE synexis_app;

DO $test$
DECLARE
  visible_organizations integer;
  matching_identity integer;
  authorized_membership integer;
  denied_membership integer;
BEGIN
  SELECT count(*) INTO visible_organizations FROM workspace_auth.organizations;
  IF visible_organizations <> 1 THEN
    RAISE EXCEPTION 'RLS must reveal only the request organization; got %', visible_organizations;
  END IF;

  SELECT count(*) INTO matching_identity
  FROM workspace_auth.resolve_identity('https://auth.synexistech.co.zw', 'tenant-a-subject');
  IF matching_identity <> 1 THEN
    RAISE EXCEPTION 'Expected one active membership for the issuer/subject pair';
  END IF;

  SELECT count(*) INTO authorized_membership
  FROM workspace_auth.authorize_membership(
    'https://auth.synexistech.co.zw', 'tenant-a-subject',
    '22222222-2222-4222-8222-222222222222'
  );
  IF authorized_membership <> 1 THEN
    RAISE EXCEPTION 'Expected member access to Tenant A';
  END IF;

  SELECT count(*) INTO denied_membership
  FROM workspace_auth.authorize_membership(
    'https://auth.synexistech.co.zw', 'tenant-a-subject',
    '33333333-3333-4333-8333-333333333333'
  );
  IF denied_membership <> 0 THEN
    RAISE EXCEPTION 'Tenant A identity must not receive Tenant B membership';
  END IF;

  BEGIN
    PERFORM 1 FROM workspace_auth.memberships;
    RAISE EXCEPTION 'Runtime role must not read membership rows directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$test$;

ROLLBACK;
