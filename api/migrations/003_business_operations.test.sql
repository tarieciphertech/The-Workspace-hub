-- Integration test for migration 003. Run only on a disposable database after
-- migrations 001 and 002. All fixture writes are rolled back.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO workspace_auth.users(id, display_name) VALUES
 ('11111111-1111-4111-8111-111111111111', 'Admin'),
 ('44444444-4444-4444-8444-444444444444', 'Finance viewer'),
 ('55555555-5555-4555-8555-555555555555', 'Foreign member');
INSERT INTO workspace_auth.external_identities(issuer, subject, user_id) VALUES
 ('https://auth.synexistech.co.zw', 'admin-subject', '11111111-1111-4111-8111-111111111111'),
 ('https://auth.synexistech.co.zw', 'finance-subject', '44444444-4444-4444-8444-444444444444'),
 ('https://auth.synexistech.co.zw', 'foreign-subject', '55555555-5555-4555-8555-555555555555');
INSERT INTO workspace_auth.organizations(id, slug, display_name) VALUES
 ('22222222-2222-4222-8222-222222222222', 'synexis-test', 'Synexis Test'),
 ('33333333-3333-4333-8333-333333333333', 'other-test', 'Other Test');
INSERT INTO workspace_auth.memberships(user_id, organization_id, role, status) VALUES
 ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'organization_admin', 'active'),
 ('44444444-4444-4444-8444-444444444444', '22222222-2222-4222-8222-222222222222', 'finance_viewer', 'active'),
 ('55555555-5555-4555-8555-555555555555', '33333333-3333-4333-8333-333333333333', 'member', 'active');

SET LOCAL ROLE synexis_app;
DO $test$
DECLARE v_project uuid; v_task uuid; v_count integer; v_version integer;
BEGIN
  PERFORM set_config('app.user_id', '11111111-1111-4111-8111-111111111111', true);
  PERFORM set_config('app.organization_id', '22222222-2222-4222-8222-222222222222', true);
  PERFORM set_config('app.actor_issuer', 'https://auth.synexistech.co.zw', true);
  PERFORM set_config('app.actor_subject', 'admin-subject', true);

  INSERT INTO workspace_auth.projects(organization_id, title, created_by_issuer, created_by_subject)
   VALUES ('22222222-2222-4222-8222-222222222222', 'Test project', 'https://auth.synexistech.co.zw', 'admin-subject')
   RETURNING id INTO v_project;
  INSERT INTO workspace_auth.tasks(organization_id, project_id, title, assignee_subject, created_by_issuer, created_by_subject)
   VALUES ('22222222-2222-4222-8222-222222222222', v_project, 'Test task', 'finance-subject', 'https://auth.synexistech.co.zw', 'admin-subject')
   RETURNING id INTO v_task;
  INSERT INTO workspace_auth.opportunities(organization_id, organization_name, created_by_issuer, created_by_subject)
   VALUES ('22222222-2222-4222-8222-222222222222', 'Prospect', 'https://auth.synexistech.co.zw', 'admin-subject');
  INSERT INTO workspace_auth.finance_entries(organization_id, title, entry_type, amount, currency, created_by_issuer, created_by_subject)
   VALUES ('22222222-2222-4222-8222-222222222222', 'Test expense', 'expense', 12.50, 'USD', 'https://auth.synexistech.co.zw', 'admin-subject');

  UPDATE workspace_auth.tasks SET status = 'done' WHERE id = v_task RETURNING version INTO v_version;
  IF v_version <> 2 THEN RAISE EXCEPTION 'task updates must increment optimistic version'; END IF;
  SELECT count(*) INTO v_count FROM workspace_auth.admin_list_audit(
    'https://auth.synexistech.co.zw', 'admin-subject', '22222222-2222-4222-8222-222222222222', 100
  ) WHERE action IN ('tasks.insert','tasks.update') AND actor_subject = 'admin-subject';
  IF v_count <> 2 THEN RAISE EXCEPTION 'task create and update must have actor-attributed audit events'; END IF;

  BEGIN
    INSERT INTO workspace_auth.tasks(organization_id, title, assignee_subject, created_by_issuer, created_by_subject)
     VALUES ('22222222-2222-4222-8222-222222222222', 'Bad assignment', 'foreign-subject', 'https://auth.synexistech.co.zw', 'admin-subject');
    RAISE EXCEPTION 'cross-organization assignee must be rejected';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO workspace_auth.projects(organization_id, title, created_by_issuer, created_by_subject)
     VALUES ('33333333-3333-4333-8333-333333333333', 'Cross tenant', 'https://auth.synexistech.co.zw', 'admin-subject');
    RAISE EXCEPTION 'cross-organization write must be rejected';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM set_config('app.user_id', '44444444-4444-4444-8444-444444444444', true);
  PERFORM set_config('app.actor_subject', 'finance-subject', true);
  SELECT count(*) INTO v_count FROM workspace_auth.finance_entries;
  IF v_count <> 1 THEN RAISE EXCEPTION 'finance viewer should read finance entries'; END IF;
  BEGIN
    UPDATE workspace_auth.finance_entries SET status = 'paid';
    RAISE EXCEPTION 'finance viewer must not update finance entries';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO workspace_auth.projects(organization_id, title, created_by_issuer, created_by_subject)
     VALUES ('22222222-2222-4222-8222-222222222222', 'Unauthorized project', 'https://auth.synexistech.co.zw', 'finance-subject');
    RAISE EXCEPTION 'finance viewer must not create projects';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM workspace_auth.audit_events;
    RAISE EXCEPTION 'runtime role must not read audit storage directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$test$;
RESET ROLE;
ROLLBACK;
