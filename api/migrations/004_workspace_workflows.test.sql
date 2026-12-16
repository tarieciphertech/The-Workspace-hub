-- Disposable database integration tests for migration 004. All fixture writes roll back.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO workspace_auth.users(id,display_name) VALUES ('11111111-1111-4111-8111-111111111111','Admin');
INSERT INTO workspace_auth.external_identities(issuer,subject,user_id) VALUES ('https://auth.synexistech.co.zw','admin-subject','11111111-1111-4111-8111-111111111111');
INSERT INTO workspace_auth.organizations(id,slug,display_name) VALUES ('22222222-2222-4222-8222-222222222222','workflow-test','Workflow Test');
INSERT INTO workspace_auth.memberships(user_id,organization_id,role,status) VALUES ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','organization_admin','active');
SET LOCAL ROLE synexis_app;
DO $test$
DECLARE v_project uuid; v_task uuid; v_project_comment uuid; v_opportunity uuid; v_category uuid; v_approval uuid; v_count integer; v_version integer; v_created integer;
BEGIN
  PERFORM set_config('app.user_id','11111111-1111-4111-8111-111111111111',true);
  PERFORM set_config('app.organization_id','22222222-2222-4222-8222-222222222222',true);
  PERFORM set_config('app.actor_issuer','https://auth.synexistech.co.zw',true);
  PERFORM set_config('app.actor_subject','admin-subject',true);

  INSERT INTO workspace_auth.finance_categories(organization_id,name,entry_type,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Operations','expense','https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_category;
  INSERT INTO workspace_auth.finance_entries(organization_id,title,entry_type,amount,currency,category_id,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Expense','expense',123.45,'USD',v_category,'https://auth.synexistech.co.zw','admin-subject');
  INSERT INTO workspace_auth.decisions(organization_id,title,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Release decision','https://auth.synexistech.co.zw','admin-subject');
  INSERT INTO workspace_auth.projects(organization_id,title,due_date,owner_subject,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Project',current_date+3,'admin-subject','https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_project;
  INSERT INTO workspace_auth.tasks(organization_id,project_id,title,assignee_subject,due_date,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222',v_project,'Task','admin-subject',current_date,'https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_task;
  INSERT INTO workspace_auth.project_comments(organization_id,project_id,body,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222',v_project,'Project note','https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_project_comment;
  UPDATE workspace_auth.tasks SET status='done' WHERE id=v_task RETURNING version INTO v_version;
  IF v_version<>2 OR (SELECT progress FROM workspace_auth.projects WHERE id=v_project)<>100 THEN RAISE EXCEPTION 'completion must update version and derived project progress'; END IF;
  INSERT INTO workspace_auth.opportunities(organization_id,organization_name,next_follow_up,owner_subject,created_by_issuer,created_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Prospect',current_date,'admin-subject','https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_opportunity;
  INSERT INTO workspace_auth.approval_requests(organization_id,title,requested_by_issuer,requested_by_subject)
    VALUES ('22222222-2222-4222-8222-222222222222','Approval','https://auth.synexistech.co.zw','admin-subject') RETURNING id INTO v_approval;
  UPDATE workspace_auth.approval_requests SET status='approved',reviewed_by_issuer='https://auth.synexistech.co.zw',reviewed_by_subject='admin-subject',reviewed_at=now() WHERE id=v_approval;

  v_created:=workspace_auth.enqueue_due_notifications(current_date);
  IF v_created<2 THEN RAISE EXCEPTION 'due task and opportunity notifications must be enqueued'; END IF;
  IF workspace_auth.enqueue_due_notifications(current_date)<>0 THEN RAISE EXCEPTION 'notification scheduling must be idempotent for a day'; END IF;
  SELECT count(*) INTO v_count FROM workspace_auth.notifications WHERE organization_id='22222222-2222-4222-8222-222222222222';
  IF v_count<2 THEN RAISE EXCEPTION 'notifications must persist'; END IF;
  IF (SELECT count(*) FROM workspace_auth.list_resource_activity('https://auth.synexistech.co.zw','admin-subject','22222222-2222-4222-8222-222222222222','tasks',v_task))<2 THEN RAISE EXCEPTION 'task activity must be browsable and actor attributable'; END IF;
  IF (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','admin-subject','22222222-2222-4222-8222-222222222222',100) WHERE resource_type='project_comments' AND resource_id=v_project_comment)<1 THEN RAISE EXCEPTION 'project comments must be audited'; END IF;
  IF (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','admin-subject','22222222-2222-4222-8222-222222222222',100) WHERE action LIKE 'approval_requests.%')<2 THEN RAISE EXCEPTION 'approval create and review must be audited'; END IF;

  BEGIN
    PERFORM * FROM workspace_auth.list_resource_activity('https://auth.synexistech.co.zw','admin-subject','33333333-3333-4333-8333-333333333333','tasks',v_task);
    RAISE EXCEPTION 'cross-organization activity access must fail';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$test$;
RESET ROLE;
ROLLBACK;
