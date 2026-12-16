-- Integration test for migration 005 on a disposable PostgreSQL database only.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO workspace_auth.users(id,verified_email,email_verified) VALUES
 ('11111111-1111-4111-8111-111111111111','queue-admin@example.test',true);
INSERT INTO workspace_auth.external_identities(issuer,subject,user_id) VALUES
 ('https://auth.synexistech.co.zw','queue-admin','11111111-1111-4111-8111-111111111111');
INSERT INTO workspace_auth.organizations(id,slug,display_name) VALUES
 ('22222222-2222-4222-8222-222222222222','email-queue-test','Email Queue Test'),
 ('33333333-3333-4333-8333-333333333333','email-queue-other','Other Tenant');
INSERT INTO workspace_auth.memberships(user_id,organization_id,role,status) VALUES
 ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','organization_admin','active');
INSERT INTO workspace_auth.notifications(
  id,organization_id,recipient_issuer,recipient_subject,category,title,body,resource_type,resource_id,dedupe_key
) VALUES (
 '44444444-4444-4444-8444-444444444444','22222222-2222-4222-8222-222222222222',
 'https://auth.synexistech.co.zw','queue-admin','task','Task reminder','Confidential reminder text',
 'tasks','55555555-5555-4555-8555-555555555555','email-test-reminder'
);
INSERT INTO workspace_auth.notification_preferences(organization_id,issuer,subject,email_enabled,categories)
VALUES ('22222222-2222-4222-8222-222222222222','https://auth.synexistech.co.zw','queue-admin',false,'{"task":true}'::jsonb);
CREATE TEMP TABLE test_jobs(name text PRIMARY KEY,id uuid NOT NULL);
GRANT SELECT,INSERT ON test_jobs TO synexis_app;
SET LOCAL ROLE synexis_app;
DO $create_jobs$
DECLARE
  v_invitation uuid; v_job uuid; v_claim record; v_hash text:=repeat('a',64);
  v_reminder_id uuid; v_reminder_job uuid; v_candidate_count integer;
BEGIN
  PERFORM set_config('app.user_id','11111111-1111-4111-8111-111111111111',true);
  PERFORM set_config('app.organization_id','22222222-2222-4222-8222-222222222222',true);
  PERFORM set_config('app.actor_issuer','https://auth.synexistech.co.zw',true);
  PERFORM set_config('app.actor_subject','queue-admin',true);
  SELECT count(*) INTO v_candidate_count FROM workspace_auth.list_due_notification_email_candidates(100);
  IF v_candidate_count<>0 THEN RAISE EXCEPTION 'email reminder must respect disabled preference'; END IF;
  UPDATE workspace_auth.notification_preferences SET email_enabled=true WHERE organization_id='22222222-2222-4222-8222-222222222222' AND issuer='https://auth.synexistech.co.zw' AND subject='queue-admin';
  IF (SELECT count(*) FROM workspace_auth.list_due_notification_email_candidates(100))<>1 THEN RAISE EXCEPTION 'eligible tenant notification should be schedulable'; END IF;
  UPDATE workspace_auth.notification_preferences SET categories='{"task":false}'::jsonb WHERE organization_id='22222222-2222-4222-8222-222222222222' AND issuer='https://auth.synexistech.co.zw' AND subject='queue-admin';
  IF (SELECT count(*) FROM workspace_auth.list_due_notification_email_candidates(100))<>0 THEN RAISE EXCEPTION 'email reminder must respect category preference'; END IF;
  UPDATE workspace_auth.notification_preferences SET categories='{"task":true}'::jsonb WHERE organization_id='22222222-2222-4222-8222-222222222222' AND issuer='https://auth.synexistech.co.zw' AND subject='queue-admin';
  SELECT notification_id INTO v_reminder_id FROM workspace_auth.list_due_notification_email_candidates(100);
  IF v_reminder_id IS DISTINCT FROM '44444444-4444-4444-8444-444444444444' THEN RAISE EXCEPTION 'candidate selection must stay within the matching tenant'; END IF;
  SELECT id INTO v_reminder_job FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','notification','notifications',v_reminder_id,
    'notification:'||v_reminder_id::text,v_hash,decode(repeat('01',12),'hex'),decode(repeat('02',16),'hex'),decode('aabbcc','hex'),
    'https://auth.synexistech.co.zw','queue-admin',3
  );
  IF v_reminder_job IS NULL THEN RAISE EXCEPTION 'reminder email should persist'; END IF;
  IF (SELECT status FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','notification','notifications',v_reminder_id,
    'notification:'||v_reminder_id::text,v_hash,decode(repeat('03',12),'hex'),decode(repeat('04',16),'hex'),decode('ddeeff','hex'),
    'https://auth.synexistech.co.zw','queue-admin',3
  ))<>'pending' THEN RAISE EXCEPTION 'reminder enqueue must be idempotent'; END IF;
  SELECT * INTO v_claim FROM workspace_auth.claim_email_jobs('reminder-worker',10) WHERE id=v_reminder_job;
  IF v_claim.id IS NULL THEN RAISE EXCEPTION 'scheduled reminder should be claimable'; END IF;
  PERFORM * FROM workspace_auth.finish_email_job(v_reminder_job,'reminder-worker',true,'reminder-provider-message',NULL);
  INSERT INTO test_jobs VALUES('reminder',v_reminder_job);

  SELECT id INTO v_invitation FROM workspace_auth.admin_create_invitation(
    'https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222','queue@example.test','member',v_hash
  );
  SELECT id INTO v_job FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','invitation','invitation',v_invitation,'invitation:'||v_invitation::text,v_hash,
    decode(repeat('01',12),'hex'),decode(repeat('02',16),'hex'),decode('aabbcc','hex'),
    'https://auth.synexistech.co.zw','queue-admin',3
  );
  IF v_job IS NULL THEN RAISE EXCEPTION 'invitation email should enqueue'; END IF;
  IF (SELECT status FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','invitation','invitation',v_invitation,'invitation:'||v_invitation::text,v_hash,
    decode(repeat('03',12),'hex'),decode(repeat('04',16),'hex'),decode('ddeeff','hex'),
    'https://auth.synexistech.co.zw','queue-admin',3
  ))<>'pending' THEN RAISE EXCEPTION 'invitation enqueue must be idempotent'; END IF;
  SELECT * INTO v_claim FROM workspace_auth.claim_email_jobs('worker-before-restart',10) WHERE id=v_job;
  IF v_claim.id IS NULL OR v_claim.attempt_count<>1 THEN RAISE EXCEPTION 'worker should claim and count attempt'; END IF;
  INSERT INTO test_jobs VALUES('restart',v_job);
END
$create_jobs$;
RESET ROLE;
UPDATE workspace_auth.email_outbox SET locked_at=clock_timestamp()-interval '6 minutes'
  WHERE id=(SELECT id FROM test_jobs WHERE name='restart');
SET LOCAL ROLE synexis_app;
DO $recover_and_verify$
DECLARE
  v_job uuid; v_second_invitation uuid; v_failed_job uuid; v_status text; v_claim record;
  v_event_time timestamptz:=clock_timestamp(); v_event_accepted boolean; v_provider_status text;
BEGIN
  PERFORM set_config('app.user_id','11111111-1111-4111-8111-111111111111',true);
  PERFORM set_config('app.organization_id','22222222-2222-4222-8222-222222222222',true);
  PERFORM set_config('app.actor_issuer','https://auth.synexistech.co.zw',true);
  PERFORM set_config('app.actor_subject','queue-admin',true);
  SELECT id INTO v_job FROM test_jobs WHERE name='restart';
  SELECT * INTO v_claim FROM workspace_auth.claim_email_jobs('worker-after-restart',10) WHERE id=v_job;
  IF v_claim.id IS NULL OR v_claim.attempt_count<>2 THEN RAISE EXCEPTION 'expired worker lease should recover after restart'; END IF;
  BEGIN
    PERFORM * FROM workspace_auth.finish_email_job(v_job,'worker-before-restart',false,NULL,'stale_worker',1);
    RAISE EXCEPTION 'stale worker must not finish a recovered job';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  SELECT status INTO v_status FROM workspace_auth.finish_email_job(v_job,'worker-after-restart',false,NULL,'provider_unavailable',1);
  IF v_status<>'pending' THEN RAISE EXCEPTION 'transient failure should be queued for retry'; END IF;
  PERFORM pg_sleep(2.1);
  SELECT * INTO v_claim FROM workspace_auth.claim_email_jobs('retry-worker',10) WHERE id=v_job;
  IF v_claim.attempt_count<>3 THEN RAISE EXCEPTION 'retry attempt should increment after backoff'; END IF;
  SELECT workspace_auth.reconcile_email_provider_event('svix-delivered','provider-message','email.delivered',v_event_time+interval '2 minutes')
    INTO v_event_accepted;
  IF NOT v_event_accepted THEN RAISE EXCEPTION 'provider event before send confirmation should be retained'; END IF;
  SELECT status INTO v_status FROM workspace_auth.finish_email_job(v_job,'retry-worker',true,'provider-message',NULL);
  IF v_status<>'sent' THEN RAISE EXCEPTION 'successful send should become terminal sent'; END IF;
  SELECT provider_status INTO v_provider_status
    FROM workspace_auth.admin_list_email_jobs('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100)
    WHERE id=v_job;
  IF v_provider_status<>'delivered' THEN RAISE EXCEPTION 'finish must reconcile a provider event received before send confirmation'; END IF;

  SELECT workspace_auth.reconcile_email_provider_event('svix-delivered','provider-message','email.delivered',v_event_time+interval '2 minutes')
    INTO v_event_accepted;
  IF v_event_accepted THEN RAISE EXCEPTION 'duplicate provider event must be ignored'; END IF;
  BEGIN
    PERFORM workspace_auth.reconcile_email_provider_event('invalid-id',repeat('x',257),'email.sent',v_event_time);
    RAISE EXCEPTION 'provider message IDs must be bounded';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  SELECT workspace_auth.reconcile_email_provider_event('svix-old-sent','provider-message','email.sent',v_event_time+interval '1 minute')
    INTO v_event_accepted;
  IF NOT v_event_accepted THEN RAISE EXCEPTION 'unique older event should remain in event history'; END IF;
  SELECT provider_status INTO v_provider_status
    FROM workspace_auth.admin_list_email_jobs('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100)
    WHERE id=v_job;
  IF v_provider_status<>'delivered' THEN RAISE EXCEPTION 'older provider event must not overwrite latest status'; END IF;
  SELECT workspace_auth.reconcile_email_provider_event('svix-bounced','provider-message','email.bounced',v_event_time+interval '2 minutes')
    INTO v_event_accepted;
  IF NOT v_event_accepted THEN RAISE EXCEPTION 'same-time provider event should be recorded'; END IF;
  SELECT provider_status INTO v_provider_status
    FROM workspace_auth.admin_list_email_jobs('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100)
    WHERE id=v_job;
  IF v_provider_status<>'bounced' THEN RAISE EXCEPTION 'equal-timestamp provider states must use deterministic precedence'; END IF;
  IF (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100) WHERE action='email.provider_event')<>3 THEN
    RAISE EXCEPTION 'provider events should be auditable'; END IF;

  SELECT id INTO v_second_invitation FROM workspace_auth.admin_create_invitation(
    'https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222','permanent@example.test','member',repeat('b',64)
  );
  SELECT id INTO v_failed_job FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','invitation','invitation',v_second_invitation,'invitation:'||v_second_invitation::text,repeat('b',64),
    decode(repeat('05',12),'hex'),decode(repeat('06',16),'hex'),decode('112233','hex'),
    'https://auth.synexistech.co.zw','queue-admin',1
  );
  SELECT * INTO v_claim FROM workspace_auth.claim_email_jobs('permanent-worker',10) WHERE id=v_failed_job;
  SELECT status INTO v_status FROM workspace_auth.finish_email_job(v_failed_job,'permanent-worker',false,NULL,'provider_permanent',1);
  IF v_status<>'failed' OR NOT EXISTS(
    SELECT 1 FROM workspace_auth.admin_list_invitations('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222')
    WHERE id=v_second_invitation AND revoked_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'permanent invitation failure must dead-letter and revoke invitation'; END IF;
  IF (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100) WHERE action='email.delivery_retry_scheduled')<>1
     OR (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100) WHERE action='email.delivery_sent')<2
     OR (SELECT count(*) FROM workspace_auth.admin_list_audit('https://auth.synexistech.co.zw','queue-admin','22222222-2222-4222-8222-222222222222',100) WHERE action='email.delivery_failed')<>1 THEN
    RAISE EXCEPTION 'queue attempts, retries, and terminal delivery outcomes must be auditable'; END IF;
  INSERT INTO test_jobs VALUES('failed',v_failed_job);
  BEGIN PERFORM 1 FROM workspace_auth.email_outbox; RAISE EXCEPTION 'runtime role must not read email outbox directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM * FROM workspace_auth.admin_list_email_jobs('https://auth.synexistech.co.zw','queue-admin','33333333-3333-4333-8333-333333333333',100);
    RAISE EXCEPTION 'admin delivery list must deny a foreign tenant';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$recover_and_verify$;
RESET ROLE;
INSERT INTO workspace_auth.email_outbox(
  organization_id,job_type,resource_type,resource_id,idempotency_key,recipient_hash,
  encrypted_iv,auth_tag,ciphertext
)
SELECT '22222222-2222-4222-8222-222222222222','notification','notifications',
  '44444444-4444-4444-8444-444444444444','capacity:'||n::text,repeat('c',64),
  decode(repeat('07',12),'hex'),decode(repeat('08',16),'hex'),decode('aabbcc','hex')
FROM generate_series(1,1000) AS n;
SET LOCAL ROLE synexis_app;
DO $capacity$
DECLARE v_status text;
BEGIN
  v_status:=(SELECT status FROM workspace_auth.enqueue_email_job(
    '22222222-2222-4222-8222-222222222222','notification','notifications','44444444-4444-4444-8444-444444444444',
    'notification:44444444-4444-4444-8444-444444444444',repeat('a',64),decode(repeat('09',12),'hex'),
    decode(repeat('0a',16),'hex'),decode('112233','hex'),'https://auth.synexistech.co.zw','queue-admin',3
  ));
  IF v_status<>'sent' THEN RAISE EXCEPTION 'idempotent queue calls must succeed at capacity'; END IF;
  BEGIN
    PERFORM * FROM workspace_auth.enqueue_email_job(
      '22222222-2222-4222-8222-222222222222','notification','notifications','44444444-4444-4444-8444-444444444444',
      'notification:capacity-overflow',repeat('a',64),decode(repeat('09',12),'hex'),decode(repeat('0a',16),'hex'),
      decode('112233','hex'),'https://auth.synexistech.co.zw','queue-admin',3
    );
    RAISE EXCEPTION 'pending queue growth must be bounded per tenant';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
END
$capacity$;
RESET ROLE;
DO $verify$
BEGIN
  IF EXISTS(SELECT 1 FROM workspace_auth.email_outbox j JOIN test_jobs t ON t.id=j.id WHERE t.name IN ('reminder','restart','failed') AND j.ciphertext IS NOT NULL) THEN
    RAISE EXCEPTION 'terminal jobs must erase encrypted payload';
  END IF;
  IF EXISTS(SELECT 1 FROM workspace_auth.email_outbox j JOIN test_jobs t ON t.id=j.id WHERE t.name='restart' AND position(convert_to('queue@example.test','UTF8') IN j.ciphertext)>0) THEN
    RAISE EXCEPTION 'plaintext recipient must not be stored in the queue';
  END IF;
END
$verify$;
ROLLBACK;
