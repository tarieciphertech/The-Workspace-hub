-- Durable, encrypted email jobs and provider reconciliation. Apply after 001-004
-- with the Workspace Hub schema owner, only after review and backup verification.
BEGIN;

DO $migration$
BEGIN
  IF current_user='synexis_app' THEN RAISE EXCEPTION 'Run as a separate schema owner'; END IF;
  IF to_regclass('workspace_auth.invitations') IS NULL
     OR to_regclass('workspace_auth.notifications') IS NULL
     OR to_regprocedure('workspace_auth.has_permission(text,text,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'Migrations 001-004 must be applied first';
  END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS workspace_auth.email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  job_type text NOT NULL CHECK(job_type IN ('invitation','notification')),
  resource_type text NOT NULL CHECK(resource_type IN ('invitation','notifications')),
  resource_id uuid NOT NULL,
  idempotency_key text NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 256),
  recipient_hash text NOT NULL CHECK(recipient_hash ~ '^[a-f0-9]{64}$'),
  encrypted_iv bytea,
  auth_tag bytea,
  ciphertext bytea,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','sent','failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 10),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  last_error_code text,
  provider_message_id text,
  provider_status text CHECK(provider_status IS NULL OR provider_status IN ('sent','delivered','delivery_delayed','bounced','complained','failed')),
  provider_status_at timestamptz,
  actor_issuer text,
  actor_subject text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  failed_at timestamptz,
  CHECK ((status IN ('pending','processing') AND encrypted_iv IS NOT NULL AND octet_length(encrypted_iv)=12 AND auth_tag IS NOT NULL AND octet_length(auth_tag)=16 AND ciphertext IS NOT NULL)
      OR (status IN ('sent','failed') AND encrypted_iv IS NULL AND auth_tag IS NULL AND ciphertext IS NULL)),
  CHECK ((locked_at IS NULL)=(locked_by IS NULL)),
  CHECK ((job_type='invitation' AND actor_issuer IS NOT NULL AND actor_subject IS NOT NULL) OR job_type='notification')
);
CREATE INDEX IF NOT EXISTS email_outbox_pending_idx ON workspace_auth.email_outbox(next_attempt_at,created_at) WHERE status IN ('pending','processing');
CREATE INDEX IF NOT EXISTS email_outbox_org_status_idx ON workspace_auth.email_outbox(organization_id,status,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_provider_message_idx ON workspace_auth.email_outbox(provider_message_id) WHERE provider_message_id IS NOT NULL;
REVOKE ALL ON workspace_auth.email_outbox FROM PUBLIC,synexis_app;

CREATE TABLE IF NOT EXISTS workspace_auth.email_provider_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  svix_id text NOT NULL UNIQUE CHECK(length(svix_id) BETWEEN 1 AND 256),
  provider_message_id text NOT NULL,
  event_type text NOT NULL CHECK(event_type IN ('email.sent','email.delivered','email.delivery_delayed','email.bounced','email.complained','email.failed')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_provider_events_message_time_idx
  ON workspace_auth.email_provider_events(provider_message_id,occurred_at DESC,svix_id DESC);
REVOKE ALL ON workspace_auth.email_provider_events FROM PUBLIC,synexis_app;

CREATE OR REPLACE FUNCTION workspace_auth.enqueue_email_job(
  p_organization_id uuid,p_job_type text,p_resource_type text,p_resource_id uuid,p_idempotency_key text,
  p_recipient_hash text,p_encrypted_iv bytea,p_auth_tag bytea,p_ciphertext bytea,
  p_actor_issuer text DEFAULT NULL,p_actor_subject text DEFAULT NULL,p_max_attempts integer DEFAULT 5
) RETURNS TABLE(id uuid,status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_existing workspace_auth.email_outbox%ROWTYPE; v_active_count integer;
BEGIN
  IF p_job_type NOT IN ('invitation','notification') OR p_max_attempts NOT BETWEEN 1 AND 10
     OR p_idempotency_key IS NULL OR length(p_idempotency_key) NOT BETWEEN 1 AND 256
     OR p_recipient_hash !~ '^[a-f0-9]{64}$' OR octet_length(p_encrypted_iv)<>12
     OR octet_length(p_auth_tag)<>16 OR octet_length(p_ciphertext) NOT BETWEEN 1 AND 65536 THEN
    RAISE EXCEPTION 'invalid email job' USING ERRCODE='22023';
  END IF;
  IF p_job_type='invitation' THEN
    IF p_resource_type<>'invitation' OR p_actor_issuer IS NULL OR p_actor_subject IS NULL
       OR NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,'invitations.manage')
       OR NOT EXISTS(SELECT 1 FROM workspace_auth.invitations i WHERE i.id=p_resource_id AND i.organization_id=p_organization_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'invitation job is not authorized' USING ERRCODE='42501';
    END IF;
  ELSE
    IF p_resource_type<>'notifications' OR p_actor_issuer IS NULL OR p_actor_subject IS NULL
       OR NOT EXISTS(SELECT 1 FROM workspace_auth.notifications n WHERE n.id=p_resource_id AND n.organization_id=p_organization_id AND n.recipient_issuer=p_actor_issuer AND n.recipient_subject=p_actor_subject) THEN
      RAISE EXCEPTION 'notification job does not match its recipient' USING ERRCODE='42501';
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_organization_id::text, 773941));
  SELECT j.* INTO v_existing FROM workspace_auth.email_outbox j WHERE j.idempotency_key=p_idempotency_key;
  IF FOUND THEN
    IF v_existing.organization_id IS DISTINCT FROM p_organization_id
       OR v_existing.resource_id IS DISTINCT FROM p_resource_id OR v_existing.resource_type IS DISTINCT FROM p_resource_type
       OR v_existing.job_type IS DISTINCT FROM p_job_type OR v_existing.recipient_hash IS DISTINCT FROM p_recipient_hash
       OR v_existing.actor_issuer IS DISTINCT FROM p_actor_issuer OR v_existing.actor_subject IS DISTINCT FROM p_actor_subject THEN
      RAISE EXCEPTION 'email idempotency conflict' USING ERRCODE='23505';
    END IF;
    id:=v_existing.id; status:=v_existing.status;
    RETURN NEXT; RETURN;
  END IF;
  SELECT count(*) INTO v_active_count FROM workspace_auth.email_outbox j
    WHERE j.organization_id=p_organization_id AND j.status IN ('pending','processing');
  IF v_active_count>=1000 THEN RAISE EXCEPTION 'organization email queue is full' USING ERRCODE='54000'; END IF;
  INSERT INTO workspace_auth.email_outbox(organization_id,job_type,resource_type,resource_id,idempotency_key,recipient_hash,encrypted_iv,auth_tag,ciphertext,max_attempts,actor_issuer,actor_subject)
    VALUES(p_organization_id,p_job_type,p_resource_type,p_resource_id,p_idempotency_key,p_recipient_hash,p_encrypted_iv,p_auth_tag,p_ciphertext,p_max_attempts,p_actor_issuer,p_actor_subject)
    ON CONFLICT(idempotency_key) DO NOTHING RETURNING email_outbox.id,email_outbox.status INTO id,status;
  IF FOUND THEN
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
      VALUES(p_organization_id,p_actor_issuer,p_actor_subject,'email.queued',
        jsonb_build_object('deliveryId',id,'jobType',p_job_type,'resourceId',p_resource_id));
    RETURN NEXT; RETURN;
  END IF;
  SELECT j.* INTO v_existing FROM workspace_auth.email_outbox j WHERE j.idempotency_key=p_idempotency_key;
  IF NOT FOUND OR v_existing.organization_id IS DISTINCT FROM p_organization_id
     OR v_existing.resource_id IS DISTINCT FROM p_resource_id OR v_existing.resource_type IS DISTINCT FROM p_resource_type
     OR v_existing.job_type IS DISTINCT FROM p_job_type OR v_existing.recipient_hash IS DISTINCT FROM p_recipient_hash
     OR v_existing.actor_issuer IS DISTINCT FROM p_actor_issuer OR v_existing.actor_subject IS DISTINCT FROM p_actor_subject THEN
    RAISE EXCEPTION 'email idempotency conflict' USING ERRCODE='23505';
  END IF;
  id:=v_existing.id; status:=v_existing.status;
  RETURN NEXT;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.claim_email_jobs(p_worker text,p_limit integer DEFAULT 10)
RETURNS TABLE(id uuid,organization_id uuid,idempotency_key text,job_type text,resource_type text,resource_id uuid,encrypted_iv bytea,auth_tag bytea,ciphertext bytea,attempt_count integer,actor_issuer text,actor_subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_expired workspace_auth.email_outbox%ROWTYPE;
BEGIN
  IF p_worker IS NULL OR length(p_worker) NOT BETWEEN 1 AND 128 OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'invalid worker claim' USING ERRCODE='22023';
  END IF;
  FOR v_expired IN
    UPDATE workspace_auth.email_outbox j SET status='failed',failed_at=now(),last_error_code='worker_lease_expired',
      locked_at=NULL,locked_by=NULL,encrypted_iv=NULL,auth_tag=NULL,ciphertext=NULL,updated_at=now()
    WHERE j.status='processing' AND j.locked_at<clock_timestamp()-interval '5 minutes' AND j.attempt_count>=j.max_attempts
    RETURNING j.*
  LOOP
    IF v_expired.job_type='invitation' THEN
      UPDATE workspace_auth.invitations SET revoked_at=coalesce(revoked_at,now()) WHERE id=v_expired.resource_id AND organization_id=v_expired.organization_id AND accepted_at IS NULL;
      INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
        VALUES(v_expired.organization_id,v_expired.actor_issuer,v_expired.actor_subject,'invitation.delivery_failed',jsonb_build_object('invitationId',v_expired.resource_id,'errorCode','worker_lease_expired'));
    END IF;
    INSERT INTO workspace_auth.email_delivery_events(organization_id,actor_issuer,actor_subject,recipient_hash,template,status,error_code)
      VALUES(v_expired.organization_id,v_expired.actor_issuer,v_expired.actor_subject,v_expired.recipient_hash,v_expired.job_type,'failed','worker_lease_expired');
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
      VALUES(v_expired.organization_id,v_expired.actor_issuer,v_expired.actor_subject,'email.delivery_failed',
        jsonb_build_object('deliveryId',v_expired.id,'jobType',v_expired.job_type,'resourceId',v_expired.resource_id,'errorCode','worker_lease_expired'));
  END LOOP;
  RETURN QUERY
  WITH picked AS (
    SELECT j.id FROM workspace_auth.email_outbox j
    WHERE ((j.status='pending' AND j.next_attempt_at<=clock_timestamp()) OR (j.status='processing' AND j.locked_at<clock_timestamp()-interval '5 minutes'))
      AND j.attempt_count<j.max_attempts
    ORDER BY j.next_attempt_at,j.created_at
    FOR UPDATE SKIP LOCKED LIMIT p_limit
  ), claimed AS (
    UPDATE workspace_auth.email_outbox j SET status='processing',locked_at=now(),locked_by=p_worker,
      attempt_count=j.attempt_count+1,updated_at=now()
    FROM picked WHERE j.id=picked.id
    RETURNING j.id,j.organization_id,j.idempotency_key,j.job_type,j.resource_type,j.resource_id,j.encrypted_iv,j.auth_tag,j.ciphertext,j.attempt_count,j.actor_issuer,j.actor_subject
  ), audited AS (
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
    SELECT c.organization_id,c.actor_issuer,c.actor_subject,'email.delivery_attempt',
      jsonb_build_object('deliveryId',c.id,'jobType',c.job_type,'attempt',c.attempt_count)
    FROM claimed c
    RETURNING details
  ) SELECT c.* FROM claimed c JOIN audited a ON a.details->>'deliveryId'=c.id::text;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.finish_email_job(
  p_id uuid,p_worker text,p_success boolean,p_provider_message_id text,p_error_code text,p_base_delay_seconds integer DEFAULT 15
) RETURNS TABLE(status text,next_attempt_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_job workspace_auth.email_outbox%ROWTYPE; v_delay integer; v_status text; v_safe_error_code text;
  v_latest_status text; v_latest_at timestamptz;
BEGIN
  IF p_success AND (p_provider_message_id IS NULL OR length(p_provider_message_id) NOT BETWEEN 1 AND 256) THEN
    RAISE EXCEPTION 'invalid provider message id' USING ERRCODE='22023';
  END IF;
  IF p_success THEN PERFORM pg_advisory_xact_lock(hashtextextended(p_provider_message_id,773942)); END IF;
  SELECT * INTO v_job FROM workspace_auth.email_outbox WHERE email_outbox.id=p_id FOR UPDATE;
  IF NOT FOUND OR v_job.status<>'processing' OR v_job.locked_by<>p_worker THEN RAISE EXCEPTION 'email job lease lost' USING ERRCODE='42501'; END IF;
  IF p_base_delay_seconds NOT BETWEEN 1 AND 3600 THEN RAISE EXCEPTION 'invalid retry delay' USING ERRCODE='22023'; END IF;
  v_safe_error_code:=CASE WHEN p_error_code ~ '^[A-Za-z0-9_.-]{1,80}$' THEN p_error_code ELSE 'email_delivery_failed' END;
  IF p_success THEN
    UPDATE workspace_auth.email_outbox SET status='sent',provider_message_id=left(p_provider_message_id,256),provider_status='sent',sent_at=now(),
      locked_at=NULL,locked_by=NULL,encrypted_iv=NULL,auth_tag=NULL,ciphertext=NULL,last_error_code=NULL,updated_at=now()
      WHERE email_outbox.id=p_id RETURNING email_outbox.status,email_outbox.next_attempt_at INTO status,next_attempt_at;
    SELECT CASE e.event_type WHEN 'email.sent' THEN 'sent' WHEN 'email.delivered' THEN 'delivered'
        WHEN 'email.delivery_delayed' THEN 'delivery_delayed' WHEN 'email.bounced' THEN 'bounced'
        WHEN 'email.complained' THEN 'complained' WHEN 'email.failed' THEN 'failed' END,e.occurred_at
      INTO v_latest_status,v_latest_at
      FROM workspace_auth.email_provider_events e
      WHERE e.provider_message_id=p_provider_message_id
      ORDER BY e.occurred_at DESC,
        CASE e.event_type WHEN 'email.sent' THEN 1 WHEN 'email.delivery_delayed' THEN 2
          WHEN 'email.delivered' THEN 3 WHEN 'email.bounced' THEN 4 WHEN 'email.failed' THEN 5
          WHEN 'email.complained' THEN 6 END DESC,e.svix_id DESC
      LIMIT 1;
    IF FOUND THEN
      UPDATE workspace_auth.email_outbox SET provider_status=v_latest_status,provider_status_at=v_latest_at WHERE id=p_id;
      INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
        SELECT v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'email.provider_event',
          jsonb_build_object('deliveryId',v_job.id,'eventId',e.svix_id,'eventType',e.event_type,'occurredAt',e.occurred_at)
        FROM workspace_auth.email_provider_events e WHERE e.provider_message_id=p_provider_message_id;
    END IF;
    INSERT INTO workspace_auth.email_delivery_events(organization_id,actor_issuer,actor_subject,recipient_hash,template,status,provider_message_id)
      VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,v_job.recipient_hash,v_job.job_type,'sent',p_provider_message_id);
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
      VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'email.delivery_sent',
        jsonb_build_object('deliveryId',v_job.id,'jobType',v_job.job_type,'resourceId',v_job.resource_id));
    IF v_job.job_type='invitation' THEN
      INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
        VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'invitation.delivery_sent',jsonb_build_object('invitationId',v_job.resource_id,'deliveryId',v_job.id));
    END IF;
    RETURN NEXT; RETURN;
  END IF;
  IF v_job.attempt_count>=v_job.max_attempts THEN
    v_status:='failed';
    UPDATE workspace_auth.email_outbox SET status='failed',last_error_code=v_safe_error_code,failed_at=now(),
      locked_at=NULL,locked_by=NULL,encrypted_iv=NULL,auth_tag=NULL,ciphertext=NULL,updated_at=now()
      WHERE email_outbox.id=p_id RETURNING email_outbox.status,email_outbox.next_attempt_at INTO status,next_attempt_at;
    INSERT INTO workspace_auth.email_delivery_events(organization_id,actor_issuer,actor_subject,recipient_hash,template,status,error_code)
      VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,v_job.recipient_hash,v_job.job_type,'failed',v_safe_error_code);
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
      VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'email.delivery_failed',
        jsonb_build_object('deliveryId',v_job.id,'jobType',v_job.job_type,'resourceId',v_job.resource_id,'errorCode',v_safe_error_code));
    IF v_job.job_type='invitation' THEN
      UPDATE workspace_auth.invitations SET revoked_at=coalesce(revoked_at,now()) WHERE id=v_job.resource_id AND organization_id=v_job.organization_id AND accepted_at IS NULL;
      INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
        VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'invitation.delivery_failed',jsonb_build_object('invitationId',v_job.resource_id,'errorCode',v_safe_error_code));
    END IF;
  ELSE
    v_delay:=least(p_base_delay_seconds*power(2::numeric,least(v_job.attempt_count-1,10))::integer,21600);
    v_status:='pending';
    UPDATE workspace_auth.email_outbox SET status='pending',last_error_code=v_safe_error_code,
      next_attempt_at=clock_timestamp()+make_interval(secs=>v_delay),locked_at=NULL,locked_by=NULL,updated_at=now()
      WHERE email_outbox.id=p_id RETURNING email_outbox.status,email_outbox.next_attempt_at INTO status,next_attempt_at;
    INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
      VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'email.delivery_retry_scheduled',
        jsonb_build_object('deliveryId',v_job.id,'jobType',v_job.job_type,'attempt',v_job.attempt_count,'errorCode',v_safe_error_code,'nextAttemptAt',next_attempt_at));
  END IF;
  RETURN NEXT;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.list_due_notification_email_candidates(p_limit integer DEFAULT 50)
RETURNS TABLE(organization_id uuid,notification_id uuid,issuer text,subject text,email text,title text,body text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
  SELECT n.organization_id,n.id,e.issuer,e.subject,u.verified_email,n.title,n.body
  FROM workspace_auth.notifications n
  JOIN workspace_auth.external_identities e ON e.issuer=n.recipient_issuer AND e.subject=n.recipient_subject
  JOIN workspace_auth.users u ON u.id=e.user_id AND u.status='active' AND u.email_verified=true AND u.verified_email IS NOT NULL
  JOIN workspace_auth.memberships m ON m.user_id=u.id AND m.organization_id=n.organization_id AND m.status='active'
  JOIN workspace_auth.notification_preferences p ON p.organization_id=n.organization_id AND p.issuer=e.issuer AND p.subject=e.subject AND p.email_enabled=true
  WHERE coalesce((p.categories->>n.category)::boolean,true)
    AND NOT EXISTS(SELECT 1 FROM workspace_auth.email_outbox j WHERE j.idempotency_key='notification:'||n.id::text)
  ORDER BY n.created_at LIMIT greatest(1,least(coalesce(p_limit,50),200))
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.admin_list_email_jobs(p_actor_issuer text,p_actor_subject text,p_organization_id uuid,p_limit integer DEFAULT 100)
RETURNS TABLE(id uuid,job_type text,resource_type text,resource_id uuid,status text,attempt_count integer,max_attempts integer,next_attempt_at timestamptz,last_error_code text,provider_status text,provider_status_at timestamptz,sent_at timestamptz,failed_at timestamptz,created_at timestamptz,updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,'invitations.manage') THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT j.id,j.job_type,j.resource_type,j.resource_id,j.status,j.attempt_count,j.max_attempts,j.next_attempt_at,j.last_error_code,j.provider_status,j.provider_status_at,j.sent_at,j.failed_at,j.created_at,j.updated_at
    FROM workspace_auth.email_outbox j WHERE j.organization_id=p_organization_id ORDER BY j.created_at DESC LIMIT greatest(1,least(coalesce(p_limit,100),200));
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.reconcile_email_provider_event(p_svix_id text,p_email_id text,p_event_type text,p_occurred_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_status text; v_latest_at timestamptz; v_job workspace_auth.email_outbox%ROWTYPE; v_inserted boolean;
BEGIN
  v_status:=CASE p_event_type WHEN 'email.sent' THEN 'sent' WHEN 'email.delivered' THEN 'delivered' WHEN 'email.delivery_delayed' THEN 'delivery_delayed' WHEN 'email.bounced' THEN 'bounced' WHEN 'email.complained' THEN 'complained' WHEN 'email.failed' THEN 'failed' ELSE NULL END;
  IF v_status IS NULL OR p_email_id IS NULL OR length(p_email_id) NOT BETWEEN 1 AND 256
     OR p_svix_id IS NULL OR length(p_svix_id) NOT BETWEEN 1 AND 256 OR p_occurred_at IS NULL THEN
    RAISE EXCEPTION 'invalid provider event' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_email_id,773942));
  INSERT INTO workspace_auth.email_provider_events(svix_id,provider_message_id,event_type,occurred_at) VALUES(p_svix_id,p_email_id,p_event_type,p_occurred_at)
    ON CONFLICT(svix_id) DO NOTHING;
  v_inserted:=FOUND;
  SELECT CASE e.event_type WHEN 'email.sent' THEN 'sent' WHEN 'email.delivered' THEN 'delivered'
      WHEN 'email.delivery_delayed' THEN 'delivery_delayed' WHEN 'email.bounced' THEN 'bounced'
      WHEN 'email.complained' THEN 'complained' WHEN 'email.failed' THEN 'failed' END,e.occurred_at
    INTO v_status,v_latest_at
    FROM workspace_auth.email_provider_events e
    WHERE e.provider_message_id=p_email_id
    ORDER BY e.occurred_at DESC,
      CASE e.event_type WHEN 'email.sent' THEN 1 WHEN 'email.delivery_delayed' THEN 2
        WHEN 'email.delivered' THEN 3 WHEN 'email.bounced' THEN 4 WHEN 'email.failed' THEN 5
        WHEN 'email.complained' THEN 6 END DESC,e.svix_id DESC
    LIMIT 1;
  FOR v_job IN SELECT j.* FROM workspace_auth.email_outbox j WHERE j.provider_message_id=p_email_id FOR UPDATE LOOP
    UPDATE workspace_auth.email_outbox SET provider_status=v_status,provider_status_at=v_latest_at,updated_at=now()
      WHERE id=v_job.id;
    IF v_inserted THEN
      INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
        VALUES(v_job.organization_id,v_job.actor_issuer,v_job.actor_subject,'email.provider_event',
          jsonb_build_object('deliveryId',v_job.id,'eventId',p_svix_id,'eventType',p_event_type,'occurredAt',p_occurred_at));
    END IF;
  END LOOP;
  RETURN v_inserted;
END
$function$;

REVOKE ALL ON FUNCTION workspace_auth.enqueue_email_job(uuid,text,text,uuid,text,text,bytea,bytea,bytea,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.enqueue_email_job(uuid,text,text,uuid,text,text,bytea,bytea,bytea,text,text,integer) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.claim_email_jobs(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.claim_email_jobs(text,integer) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.finish_email_job(uuid,text,boolean,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.finish_email_job(uuid,text,boolean,text,text,integer) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.list_due_notification_email_candidates(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.list_due_notification_email_candidates(integer) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_email_jobs(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_email_jobs(text,text,uuid,integer) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.reconcile_email_provider_event(text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.reconcile_email_provider_event(text,text,text,timestamptz) TO synexis_app;
COMMIT;
