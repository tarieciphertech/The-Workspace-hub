-- Integration test for migration 002 on a disposable database only.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO workspace_auth.users (id) VALUES
  ('11111111-1111-4111-8111-111111111111'),
  ('44444444-4444-4444-8444-444444444444');
INSERT INTO workspace_auth.external_identities (issuer, subject, user_id) VALUES
  ('https://auth.synexistech.co.zw', 'admin-subject', '11111111-1111-4111-8111-111111111111'),
  ('https://auth.synexistech.co.zw', 'member-subject', '44444444-4444-4444-8444-444444444444');
INSERT INTO workspace_auth.organizations (id, slug, display_name) VALUES
  ('22222222-2222-4222-8222-222222222222', 'synexis-test', 'Synexis Test'),
  ('33333333-3333-4333-8333-333333333333', 'other-test', 'Other Test');
INSERT INTO workspace_auth.memberships (user_id, organization_id, role, status) VALUES
  ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'organization_admin', 'active'),
  ('44444444-4444-4444-8444-444444444444', '22222222-2222-4222-8222-222222222222', 'member', 'active');

SET LOCAL ROLE synexis_app;
DO $test$
DECLARE v_count integer; v_invitation uuid; v_hash text := repeat('a', 64);
BEGIN
  PERFORM set_config('app.user_id', '11111111-1111-4111-8111-111111111111', true);
  PERFORM set_config('app.organization_id', '22222222-2222-4222-8222-222222222222', true);
  IF NOT workspace_auth.has_current_permission('finance.manage') THEN
    RAISE EXCEPTION 'organization administrator should have finance management permission';
  END IF;
  PERFORM set_config('app.user_id', '44444444-4444-4444-8444-444444444444', true);
  IF workspace_auth.has_current_permission('finance.manage') THEN
    RAISE EXCEPTION 'member must not have finance management permission';
  END IF;

  SELECT count(*) INTO v_count FROM workspace_auth.admin_list_members(
    'https://auth.synexistech.co.zw', 'admin-subject', '22222222-2222-4222-8222-222222222222'
  );
  IF v_count <> 2 THEN RAISE EXCEPTION 'admin should list both organization memberships'; END IF;

  SELECT count(*) INTO v_count FROM workspace_auth.admin_list_members(
    'https://auth.synexistech.co.zw', 'member-subject', '22222222-2222-4222-8222-222222222222'
  );
  IF v_count <> 2 THEN RAISE EXCEPTION 'active members should see the organization directory'; END IF;

  BEGIN
    PERFORM * FROM workspace_auth.admin_list_audit(
      'https://auth.synexistech.co.zw', 'member-subject', '22222222-2222-4222-8222-222222222222', 10
    );
    RAISE EXCEPTION 'non-admin member must not read the audit trail';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_list_invitations(
      'https://auth.synexistech.co.zw', 'unprovisioned-subject', '22222222-2222-4222-8222-222222222222'
    );
    RAISE EXCEPTION 'unprovisioned identity must not read invitations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_list_invitations(
      'https://auth.synexistech.co.zw', 'member-subject', '22222222-2222-4222-8222-222222222222'
    );
    RAISE EXCEPTION 'ordinary member must not read invitations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_list_invitations(
      'https://auth.synexistech.co.zw', 'admin-subject', '33333333-3333-4333-8333-333333333333'
    );
    RAISE EXCEPTION 'administrator of another organization must not read invitations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_set_membership(
      'https://auth.synexistech.co.zw', 'member-subject',
      'https://auth.synexistech.co.zw', 'admin-subject',
      '22222222-2222-4222-8222-222222222222', 'member', NULL
    );
    RAISE EXCEPTION 'non-admin member must not assign roles';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_set_membership(
      'https://auth.synexistech.co.zw', 'admin-subject',
      'https://other-issuer.example', 'member-subject',
      '22222222-2222-4222-8222-222222222222', 'manager', NULL
    );
    RAISE EXCEPTION 'administrator must not modify identities from another issuer';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_list_members(
      'https://auth.synexistech.co.zw', 'admin-subject', '33333333-3333-4333-8333-333333333333'
    );
    RAISE EXCEPTION 'membership in another organization must not authorize member listing';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM workspace_auth.admin_set_membership(
      'https://auth.synexistech.co.zw', 'admin-subject',
      'https://auth.synexistech.co.zw', 'admin-subject',
      '22222222-2222-4222-8222-222222222222', NULL, 'suspended'
    );
    RAISE EXCEPTION 'last active organization administrator must not be suspended';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM * FROM workspace_auth.admin_set_membership(
    'https://auth.synexistech.co.zw', 'admin-subject',
    'https://auth.synexistech.co.zw', 'member-subject',
    '22222222-2222-4222-8222-222222222222', 'organization_admin', NULL
  );

  SELECT id INTO v_invitation FROM workspace_auth.admin_create_invitation(
    'https://auth.synexistech.co.zw', 'admin-subject',
    '22222222-2222-4222-8222-222222222222', 'Invitee@Example.test', 'member', v_hash
  );
  IF v_invitation IS NULL THEN RAISE EXCEPTION 'invitation should be created'; END IF;
  SELECT count(*) INTO v_count FROM workspace_auth.admin_list_invitations(
    'https://auth.synexistech.co.zw', 'admin-subject', '22222222-2222-4222-8222-222222222222'
  );
  IF v_count <> 1 THEN RAISE EXCEPTION 'authorized administrator should list the pending invitation'; END IF;

  BEGIN
    PERFORM * FROM workspace_auth.accept_invitation(
      'https://auth.synexistech.co.zw', 'invitee-subject', 'wrong@example.test', true, v_hash
    );
    RAISE EXCEPTION 'invitation email mismatch must be rejected';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  PERFORM * FROM workspace_auth.accept_invitation(
    'https://auth.synexistech.co.zw', 'invitee-subject', 'invitee@example.test', true, v_hash
  );

  SELECT id INTO v_invitation FROM workspace_auth.admin_create_invitation(
    'https://auth.synexistech.co.zw', 'admin-subject',
    '22222222-2222-4222-8222-222222222222', 'revoke@example.test', 'manager', repeat('b', 64)
  );
  IF NOT workspace_auth.admin_revoke_invitation(
    'https://auth.synexistech.co.zw', 'admin-subject',
    '22222222-2222-4222-8222-222222222222', v_invitation
  ) THEN RAISE EXCEPTION 'administrator should revoke a pending invitation'; END IF;

  SELECT count(*) INTO v_count FROM workspace_auth.admin_list_audit(
    'https://auth.synexistech.co.zw', 'admin-subject', '22222222-2222-4222-8222-222222222222', 100
  );
  IF v_count <> 5 THEN RAISE EXCEPTION 'administrator should read all five audit records; got %', v_count; END IF;

  BEGIN
    PERFORM * FROM workspace_auth.accept_invitation(
      'https://auth.synexistech.co.zw', 'unverified-subject', 'other@example.test', false, v_hash
    );
    RAISE EXCEPTION 'unverified email must not accept an invitation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM workspace_auth.audit_events;
    RAISE EXCEPTION 'runtime role must not read audit storage directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM workspace_auth.invitations;
    RAISE EXCEPTION 'runtime role must not read invitation storage directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$test$;
RESET ROLE;

DO $verify$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM workspace_auth.audit_events
    WHERE organization_id = '22222222-2222-4222-8222-222222222222';
  IF v_count <> 5 THEN RAISE EXCEPTION 'membership and invitation changes should be audited, got %', v_count; END IF;
  SELECT count(*) INTO v_count FROM workspace_auth.memberships m
    JOIN workspace_auth.external_identities e ON e.user_id = m.user_id
    WHERE e.subject = 'invitee-subject' AND m.role = 'member' AND m.status = 'active';
  IF v_count <> 1 THEN RAISE EXCEPTION 'verified invitee should receive only the invited active membership'; END IF;
END
$verify$;

ROLLBACK;
