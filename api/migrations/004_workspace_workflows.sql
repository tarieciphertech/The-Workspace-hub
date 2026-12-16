-- Additive workflow, governance, notification, and finance enhancements.
-- Requires 001-003; run only as a dedicated schema owner.
BEGIN;

DO $migration$
BEGIN
  IF current_user = 'synexis_app' THEN RAISE EXCEPTION 'Run as a separate schema owner'; END IF;
  IF to_regclass('workspace_auth.finance_entries') IS NULL
     OR to_regprocedure('workspace_auth.has_current_permission(text)') IS NULL THEN
    RAISE EXCEPTION 'Migrations 001-003 must be applied first';
  END IF;
END
$migration$;

ALTER TABLE workspace_auth.organizations
  ADD COLUMN IF NOT EXISTS profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
DO $org_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='organizations_profile_object') THEN
    ALTER TABLE workspace_auth.organizations ADD CONSTRAINT organizations_profile_object CHECK (jsonb_typeof(profile)='object');
  END IF;
END
$org_check$;

CREATE TABLE IF NOT EXISTS workspace_auth.finance_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  entry_type text NOT NULL CHECK (entry_type IN ('budget','expense','invoice','income')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,entry_type,name)
);
CREATE TABLE IF NOT EXISTS workspace_auth.project_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  body text NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 5000),
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE(organization_id,id),
  FOREIGN KEY(organization_id,project_id) REFERENCES workspace_auth.projects(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS project_comments_project_idx ON workspace_auth.project_comments(organization_id,project_id,created_at);
ALTER TABLE workspace_auth.finance_entries
  ADD COLUMN IF NOT EXISTS category_id uuid;
DO $category_fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='finance_entries_category_fk') THEN
    ALTER TABLE workspace_auth.finance_entries ADD CONSTRAINT finance_entries_category_fk
      FOREIGN KEY (organization_id,category_id) REFERENCES workspace_auth.finance_categories(organization_id,id) ON DELETE RESTRICT;
  END IF;
END
$category_fk$;

CREATE TABLE IF NOT EXISTS workspace_auth.decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  description text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','rejected','closed','cancelled')),
  due_date date,
  owner_subject text,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,id)
);
ALTER TABLE workspace_auth.opportunities ADD COLUMN IF NOT EXISTS converted_project_id uuid;
DO $conversion_fk$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='opportunities_converted_project_fk') THEN
    ALTER TABLE workspace_auth.opportunities ADD CONSTRAINT opportunities_converted_project_fk
      FOREIGN KEY(organization_id,converted_project_id) REFERENCES workspace_auth.projects(organization_id,id) ON DELETE RESTRICT;
  END IF;
END
$conversion_fk$;

CREATE TABLE IF NOT EXISTS workspace_auth.approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  request_type text NOT NULL DEFAULT 'other' CHECK (request_type IN ('finance','external_message','access_change','purchase','deployment','data_change','other')),
  description text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  requested_by_issuer text NOT NULL,
  requested_by_subject text NOT NULL,
  reviewed_by_issuer text,
  reviewed_by_subject text,
  reviewed_at timestamptz,
  review_note text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,id),
  CHECK ((reviewed_at IS NULL) = (reviewed_by_subject IS NULL))
);
ALTER TABLE workspace_auth.approval_requests ADD COLUMN IF NOT EXISTS request_type text NOT NULL DEFAULT 'other'
  CHECK (request_type IN ('finance','external_message','access_change','purchase','deployment','data_change','other'));
CREATE INDEX IF NOT EXISTS approval_requests_org_status_idx ON workspace_auth.approval_requests(organization_id,status,created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_auth.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  recipient_issuer text NOT NULL,
  recipient_subject text NOT NULL,
  category text NOT NULL CHECK (category IN ('task','project','opportunity','approval','invitation','system')),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
  resource_type text,
  resource_id uuid,
  dedupe_key text NOT NULL UNIQUE,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_recipient_idx ON workspace_auth.notifications(organization_id,recipient_issuer,recipient_subject,created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_auth.notification_preferences (
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  issuer text NOT NULL,
  subject text NOT NULL,
  in_app_enabled boolean NOT NULL DEFAULT true,
  email_enabled boolean NOT NULL DEFAULT false,
  categories jsonb NOT NULL DEFAULT '{"task":true,"project":true,"opportunity":true,"approval":true,"invitation":true,"system":true}'::jsonb
    CHECK (jsonb_typeof(categories)='object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,issuer,subject)
);

CREATE TABLE IF NOT EXISTS workspace_auth.email_delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  actor_issuer text NOT NULL,
  actor_subject text NOT NULL,
  recipient_hash text NOT NULL CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
  template text NOT NULL CHECK (template IN ('invitation','notification')),
  status text NOT NULL CHECK (status IN ('sent','failed','not_configured')),
  provider_message_id text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Expand existing role permissions without changing memberships.
UPDATE workspace_auth.role_definitions SET permissions = ARRAY(
  SELECT DISTINCT p FROM unnest(permissions || ARRAY['approvals.request','notifications.read','notifications.manage']) p ORDER BY p
) WHERE role_key IN ('member','manager','finance_manager','finance_viewer');
UPDATE workspace_auth.role_definitions SET permissions = ARRAY(
  SELECT DISTINCT p FROM unnest(permissions || ARRAY[
    'decisions.read','decisions.manage','approvals.read','approvals.manage',
    'approvals.request','organization.profile.manage','finance.categories.manage','notifications.read','notifications.manage'
  ]) p ORDER BY p
) WHERE role_key='organization_admin';
UPDATE workspace_auth.role_definitions SET permissions = ARRAY(
  SELECT DISTINCT p FROM unnest(permissions || ARRAY['approvals.request','notifications.read']) p ORDER BY p
) WHERE role_key='member';
UPDATE workspace_auth.role_definitions SET permissions = ARRAY(
  SELECT DISTINCT p FROM unnest(permissions || ARRAY['approvals.read','approvals.manage','decisions.read','decisions.manage','notifications.read','notifications.manage']) p ORDER BY p
) WHERE role_key='manager';

-- Extend the existing authorized directory response with verified identity profile fields.
DROP FUNCTION workspace_auth.admin_list_members(text,text,uuid);
CREATE FUNCTION workspace_auth.admin_list_members(
  p_actor_issuer text,p_actor_subject text,p_organization_id uuid
) RETURNS TABLE(issuer text,subject text,display_name text,verified_email text,role text,status text,created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,'members.read') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT e.issuer,e.subject,u.display_name,u.verified_email,m.role,m.status,m.created_at
    FROM workspace_auth.memberships m JOIN workspace_auth.users u ON u.id=m.user_id
    JOIN workspace_auth.external_identities e ON e.user_id=u.id
    WHERE m.organization_id=p_organization_id ORDER BY m.created_at,e.subject;
END
$function$;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_members(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_members(text,text,uuid) TO synexis_app;

CREATE OR REPLACE FUNCTION workspace_auth.admin_update_organization_profile(
  p_actor_issuer text,p_actor_subject text,p_organization_id uuid,p_display_name text,p_profile jsonb
) RETURNS TABLE(id uuid,slug text,display_name text,profile jsonb,updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,'organization.profile.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  IF p_display_name IS NULL OR length(trim(p_display_name)) NOT BETWEEN 1 AND 160
     OR p_profile IS NULL OR jsonb_typeof(p_profile)<>'object' OR pg_column_size(p_profile)>8192 THEN
    RAISE EXCEPTION 'invalid organization profile' USING ERRCODE='22023';
  END IF;
  UPDATE workspace_auth.organizations o SET display_name=trim(p_display_name),profile=p_profile,updated_at=now()
    WHERE o.id=p_organization_id AND o.status='active'
    RETURNING o.id,o.slug,o.display_name,o.profile,o.updated_at INTO id,slug,display_name,profile,updated_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'organization not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
    VALUES(p_organization_id,p_actor_issuer,p_actor_subject,'organization.profile.updated',jsonb_build_object('displayName',display_name));
  RETURN NEXT;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.record_email_delivery(
  p_actor_issuer text,p_actor_subject text,p_organization_id uuid,p_recipient_hash text,
  p_template text,p_status text,p_message_id text,p_error_code text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_id uuid;
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,'invitations.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  INSERT INTO workspace_auth.email_delivery_events(organization_id,actor_issuer,actor_subject,recipient_hash,template,status,provider_message_id,error_code)
  VALUES(p_organization_id,p_actor_issuer,p_actor_subject,p_recipient_hash,p_template,p_status,p_message_id,left(p_error_code,80)) RETURNING id INTO v_id;
  INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,details)
  VALUES(p_organization_id,p_actor_issuer,p_actor_subject,'email.'||p_status,jsonb_build_object('template',p_template,'deliveryId',v_id));
  RETURN v_id;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.enqueue_due_notifications(p_today date DEFAULT current_date)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_inserted integer:=0; v_added integer;
BEGIN
  INSERT INTO workspace_auth.notifications(organization_id,recipient_issuer,recipient_subject,category,title,body,resource_type,resource_id,dedupe_key)
  SELECT t.organization_id,e.issuer,e.subject,'task',
    CASE WHEN t.due_date<p_today THEN 'Task overdue: ' ELSE 'Task due: ' END||t.title,
    coalesce(nullif(t.description,''),'Task due date: '||t.due_date::text),'tasks',t.id,
    'task:'||t.id::text||':'||p_today::text
  FROM workspace_auth.tasks t
  JOIN workspace_auth.external_identities e ON e.issuer=t.created_by_issuer AND e.subject=t.assignee_subject
  JOIN workspace_auth.memberships m ON m.user_id=e.user_id AND m.organization_id=t.organization_id AND m.status='active'
  LEFT JOIN workspace_auth.notification_preferences np ON np.organization_id=t.organization_id AND np.issuer=e.issuer AND np.subject=e.subject
  WHERE t.assignee_subject IS NOT NULL AND t.due_date<=p_today AND t.status NOT IN ('done','cancelled')
    AND coalesce(np.in_app_enabled,true) AND coalesce((np.categories->>'task')::boolean,true)
  ON CONFLICT(dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_added=ROW_COUNT;
  v_inserted:=v_inserted+v_added;

  INSERT INTO workspace_auth.notifications(organization_id,recipient_issuer,recipient_subject,category,title,body,resource_type,resource_id,dedupe_key)
  SELECT p.organization_id,e.issuer,e.subject,'project','Project deadline: '||p.title,
    'Project deadline: '||p.due_date::text,'projects',p.id,'project:'||p.id::text||':'||p_today::text
  FROM workspace_auth.projects p
  JOIN workspace_auth.external_identities e ON e.issuer=p.created_by_issuer AND e.subject=p.owner_subject
  JOIN workspace_auth.memberships m ON m.user_id=e.user_id AND m.organization_id=p.organization_id AND m.status='active'
  LEFT JOIN workspace_auth.notification_preferences np ON np.organization_id=p.organization_id AND np.issuer=e.issuer AND np.subject=e.subject
  WHERE p.owner_subject IS NOT NULL AND p.due_date<=p_today+7 AND p.status NOT IN ('done','cancelled','archived')
    AND coalesce(np.in_app_enabled,true) AND coalesce((np.categories->>'project')::boolean,true)
  ON CONFLICT(dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_added=ROW_COUNT;
  v_inserted:=v_inserted+v_added;

  INSERT INTO workspace_auth.notifications(organization_id,recipient_issuer,recipient_subject,category,title,body,resource_type,resource_id,dedupe_key)
  SELECT o.organization_id,e.issuer,e.subject,'opportunity','Follow-up due: '||o.organization_name,
    'Opportunity follow-up due: '||o.next_follow_up::text,'opportunities',o.id,'opportunity:'||o.id::text||':'||p_today::text
  FROM workspace_auth.opportunities o
  JOIN workspace_auth.external_identities e ON e.issuer=o.created_by_issuer AND e.subject=o.owner_subject
  JOIN workspace_auth.memberships m ON m.user_id=e.user_id AND m.organization_id=o.organization_id AND m.status='active'
  LEFT JOIN workspace_auth.notification_preferences np ON np.organization_id=o.organization_id AND np.issuer=e.issuer AND np.subject=e.subject
  WHERE o.owner_subject IS NOT NULL AND o.next_follow_up<=p_today AND o.stage NOT IN ('won','lost')
    AND coalesce(np.in_app_enabled,true) AND coalesce((np.categories->>'opportunity')::boolean,true)
  ON CONFLICT(dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_added=ROW_COUNT;
  v_inserted:=v_inserted+v_added;
  RETURN v_inserted;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.capture_business_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_org uuid; v_id uuid; v_action text; v_summary jsonb;
BEGIN
  IF TG_OP='DELETE' THEN v_org:=OLD.organization_id; v_id:=OLD.id; v_action:=lower(TG_TABLE_NAME)||'.deleted';
  ELSE v_org:=NEW.organization_id; v_id:=NEW.id; v_action:=lower(TG_TABLE_NAME)||'.'||lower(TG_OP); END IF;
  IF nullif(current_setting('app.actor_issuer',true),'') IS NULL OR nullif(current_setting('app.actor_subject',true),'') IS NULL THEN
    RAISE EXCEPTION 'verified actor context is required' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME IN ('task_comments','project_comments') THEN
    IF TG_OP='DELETE' THEN
      IF TG_TABLE_NAME='task_comments' THEN v_summary:=jsonb_build_object('taskId',OLD.task_id,'commentId',OLD.id);
      ELSE v_summary:=jsonb_build_object('projectId',OLD.project_id,'commentId',OLD.id); END IF;
    ELSE
      IF TG_TABLE_NAME='task_comments' THEN v_summary:=jsonb_build_object('taskId',NEW.task_id,'commentId',NEW.id);
      ELSE v_summary:=jsonb_build_object('projectId',NEW.project_id,'commentId',NEW.id); END IF;
    END IF;
  ELSIF TG_TABLE_NAME='finance_categories' THEN
    IF TG_OP='DELETE' THEN v_summary:=jsonb_build_object('name',OLD.name,'entryType',OLD.entry_type,'status',OLD.status);
    ELSE v_summary:=jsonb_build_object('name',NEW.name,'entryType',NEW.entry_type,'status',NEW.status); END IF;
  ELSIF TG_TABLE_NAME='finance_entries' THEN
    IF TG_OP='DELETE' THEN v_summary:=jsonb_build_object('title',OLD.title,'entryType',OLD.entry_type,'amount',OLD.amount,'currency',OLD.currency,'status',OLD.status);
    ELSE v_summary:=jsonb_build_object('title',NEW.title,'entryType',NEW.entry_type,'amount',NEW.amount,'currency',NEW.currency,'status',NEW.status); END IF;
  ELSIF TG_TABLE_NAME='opportunities' THEN
    IF TG_OP='DELETE' THEN v_summary:=jsonb_build_object('organizationName',OLD.organization_name,'stage',OLD.stage,'estimatedValue',OLD.estimated_value,'currency',OLD.currency);
    ELSE v_summary:=jsonb_build_object('organizationName',NEW.organization_name,'stage',NEW.stage,'estimatedValue',NEW.estimated_value,'currency',NEW.currency); END IF;
  ELSE
    IF TG_OP='DELETE' THEN v_summary:=jsonb_build_object('title',OLD.title,'status',OLD.status);
    ELSE v_summary:=jsonb_build_object('title',NEW.title,'status',NEW.status,'version',NEW.version); END IF;
  END IF;
  INSERT INTO workspace_auth.audit_events(organization_id,actor_issuer,actor_subject,action,resource_type,resource_id,details)
  VALUES(v_org,current_setting('app.actor_issuer',true),current_setting('app.actor_subject',true),v_action,TG_TABLE_NAME,v_id,v_summary);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.touch_version()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
AS $function$
BEGIN NEW.version:=OLD.version+1; NEW.updated_at:=now(); RETURN NEW; END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.refresh_project_progress()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_org uuid; v_project uuid; v_total integer; v_done integer; v_progress integer;
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD.project_id,OLD.organization_id) IS DISTINCT FROM (NEW.project_id,NEW.organization_id)) THEN
    v_org:=OLD.organization_id; v_project:=OLD.project_id;
    IF v_project IS NOT NULL THEN
      SELECT count(*) FILTER(WHERE status NOT IN ('cancelled')), count(*) FILTER(WHERE status='done') INTO v_total,v_done
        FROM workspace_auth.tasks WHERE organization_id=v_org AND project_id=v_project;
      IF coalesce(v_total,0)>0 THEN v_progress:=round(100.0*v_done/v_total)::integer;
        UPDATE workspace_auth.projects SET progress=v_progress WHERE organization_id=v_org AND id=v_project AND progress<>v_progress;
      ELSE UPDATE workspace_auth.projects SET progress=0 WHERE organization_id=v_org AND id=v_project AND progress<>0;
      END IF;
    END IF;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.project_id IS NOT NULL THEN
    v_org:=NEW.organization_id; v_project:=NEW.project_id;
    SELECT count(*) FILTER(WHERE status NOT IN ('cancelled')),
           count(*) FILTER(WHERE status='done') INTO v_total,v_done
    FROM workspace_auth.tasks WHERE organization_id=v_org AND project_id=v_project;
    IF coalesce(v_total,0)>0 THEN v_progress:=round(100.0*v_done/v_total)::integer;
      UPDATE workspace_auth.projects SET progress=v_progress
      WHERE organization_id=v_org AND id=v_project AND progress<>v_progress;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.list_resource_activity(
  p_actor_issuer text,p_actor_subject text,p_organization_id uuid,p_resource_type text,p_resource_id uuid
) RETURNS TABLE(id uuid,action text,resource_type text,resource_id uuid,details jsonb,occurred_at timestamptz,actor_issuer text,actor_subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,workspace_auth
AS $function$
DECLARE v_permission text;
BEGIN
  v_permission:=CASE p_resource_type WHEN 'projects' THEN 'projects.read' WHEN 'tasks' THEN 'tasks.read'
    WHEN 'opportunities' THEN 'opportunities.read' WHEN 'finance_entries' THEN 'finance.read' WHEN 'decisions' THEN 'decisions.read' ELSE NULL END;
  IF v_permission IS NULL OR NOT workspace_auth.has_permission(p_actor_issuer,p_actor_subject,p_organization_id,v_permission) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT a.id,a.action,a.resource_type,a.resource_id,a.details,a.occurred_at,a.actor_issuer,a.actor_subject
    FROM workspace_auth.audit_events a WHERE a.organization_id=p_organization_id AND a.resource_type=p_resource_type AND a.resource_id=p_resource_id
    ORDER BY a.occurred_at DESC LIMIT 100;
END
$function$;

DO $security$
DECLARE v_table text; v_read text; v_write text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['finance_categories','decisions','approval_requests'] LOOP
    CASE v_table
      WHEN 'finance_categories' THEN v_read:='finance.read'; v_write:='finance.categories.manage';
      WHEN 'decisions' THEN v_read:='decisions.read'; v_write:='decisions.manage';
      WHEN 'approval_requests' THEN v_read:='approvals.read'; v_write:='approvals.manage';
    END CASE;
    EXECUTE format('ALTER TABLE workspace_auth.%I ENABLE ROW LEVEL SECURITY',v_table);
    EXECUTE format('CREATE POLICY tenant_select ON workspace_auth.%I FOR SELECT TO synexis_app USING (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission(%L))',v_table,v_read);
    IF v_table='approval_requests' THEN
      CREATE POLICY approval_create ON workspace_auth.approval_requests FOR INSERT TO synexis_app
        WITH CHECK (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('approvals.request'));
      CREATE POLICY approval_manage ON workspace_auth.approval_requests FOR UPDATE TO synexis_app
        USING (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('approvals.manage'))
        WITH CHECK (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('approvals.manage'));
      GRANT SELECT,INSERT,UPDATE ON workspace_auth.approval_requests TO synexis_app;
    ELSE
      EXECUTE format('CREATE POLICY tenant_modify ON workspace_auth.%I FOR ALL TO synexis_app USING (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission(%L)) WITH CHECK (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission(%L))',v_table,v_read,v_write);
      EXECUTE format('GRANT SELECT,INSERT,UPDATE ON workspace_auth.%I TO synexis_app',v_table);
    END IF;
    EXECUTE format('CREATE TRIGGER version_update BEFORE UPDATE ON workspace_auth.%I FOR EACH ROW EXECUTE FUNCTION workspace_auth.touch_version()',v_table);
    EXECUTE format('CREATE TRIGGER audit_change AFTER INSERT OR UPDATE OR DELETE ON workspace_auth.%I FOR EACH ROW EXECUTE FUNCTION workspace_auth.capture_business_audit()',v_table);
  END LOOP;
  ALTER TABLE workspace_auth.notifications ENABLE ROW LEVEL SECURITY;
  CREATE POLICY notifications_owner_read ON workspace_auth.notifications FOR SELECT TO synexis_app
    USING (workspace_auth.can_access_current_organization(organization_id)
      AND recipient_issuer=current_setting('app.actor_issuer',true)
      AND recipient_subject=current_setting('app.actor_subject',true)
      AND workspace_auth.has_current_permission('notifications.read'));
  CREATE POLICY notifications_owner_update ON workspace_auth.notifications FOR UPDATE TO synexis_app
    USING (workspace_auth.can_access_current_organization(organization_id)
      AND recipient_issuer=current_setting('app.actor_issuer',true)
      AND recipient_subject=current_setting('app.actor_subject',true)
      AND workspace_auth.has_current_permission('notifications.read'))
    WITH CHECK (workspace_auth.can_access_current_organization(organization_id)
      AND recipient_issuer=current_setting('app.actor_issuer',true)
      AND recipient_subject=current_setting('app.actor_subject',true)
      AND workspace_auth.has_current_permission('notifications.read'));
  GRANT SELECT,UPDATE ON workspace_auth.notifications TO synexis_app;
  ALTER TABLE workspace_auth.project_comments ENABLE ROW LEVEL SECURITY;
  CREATE POLICY project_comments_access ON workspace_auth.project_comments FOR ALL TO synexis_app
    USING(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('projects.read'))
    WITH CHECK(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('projects.manage'));
  GRANT SELECT,INSERT,UPDATE ON workspace_auth.project_comments TO synexis_app;
  CREATE POLICY approval_requester_read ON workspace_auth.approval_requests FOR SELECT TO synexis_app
    USING (workspace_auth.can_access_current_organization(organization_id)
      AND workspace_auth.has_current_permission('approvals.request')
      AND requested_by_issuer=current_setting('app.actor_issuer',true)
      AND requested_by_subject=current_setting('app.actor_subject',true));
  ALTER TABLE workspace_auth.notification_preferences ENABLE ROW LEVEL SECURITY;
  CREATE POLICY notification_preferences_owner ON workspace_auth.notification_preferences FOR ALL TO synexis_app
    USING (workspace_auth.can_access_current_organization(organization_id)
      AND issuer=current_setting('app.actor_issuer',true) AND subject=current_setting('app.actor_subject',true))
    WITH CHECK (workspace_auth.can_access_current_organization(organization_id)
      AND issuer=current_setting('app.actor_issuer',true) AND subject=current_setting('app.actor_subject',true));
  GRANT SELECT,INSERT,UPDATE ON workspace_auth.notification_preferences TO synexis_app;
END
$security$;

DROP TRIGGER IF EXISTS task_progress_update ON workspace_auth.tasks;
CREATE TRIGGER task_progress_update AFTER INSERT OR UPDATE OR DELETE ON workspace_auth.tasks
  FOR EACH ROW EXECUTE FUNCTION workspace_auth.refresh_project_progress();
REVOKE ALL ON FUNCTION workspace_auth.refresh_project_progress() FROM PUBLIC;

DROP TRIGGER IF EXISTS version_update ON workspace_auth.project_milestones;
CREATE TRIGGER version_update BEFORE UPDATE ON workspace_auth.project_milestones FOR EACH ROW EXECUTE FUNCTION workspace_auth.touch_version();
CREATE TRIGGER project_comments_version BEFORE UPDATE ON workspace_auth.project_comments FOR EACH ROW EXECUTE FUNCTION workspace_auth.touch_version();
CREATE TRIGGER project_comments_audit AFTER INSERT OR UPDATE OR DELETE ON workspace_auth.project_comments FOR EACH ROW EXECUTE FUNCTION workspace_auth.capture_business_audit();
DROP TRIGGER IF EXISTS version_update ON workspace_auth.task_comments;
ALTER TABLE workspace_auth.task_comments ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version>0), ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE TRIGGER version_update BEFORE UPDATE ON workspace_auth.task_comments FOR EACH ROW EXECUTE FUNCTION workspace_auth.touch_version();

DROP POLICY IF EXISTS tenant_access ON workspace_auth.project_milestones;
CREATE POLICY tenant_access ON workspace_auth.project_milestones FOR ALL TO synexis_app
  USING(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('projects.read'))
  WITH CHECK(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('projects.manage'));
DROP POLICY IF EXISTS tenant_access ON workspace_auth.task_comments;
CREATE POLICY tenant_access ON workspace_auth.task_comments FOR ALL TO synexis_app
  USING(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('tasks.read'))
  WITH CHECK(workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('tasks.manage'));
GRANT SELECT,INSERT,UPDATE ON workspace_auth.project_milestones,workspace_auth.task_comments TO synexis_app;

REVOKE ALL ON FUNCTION workspace_auth.admin_update_organization_profile(text,text,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_update_organization_profile(text,text,uuid,text,jsonb) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.record_email_delivery(text,text,uuid,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.record_email_delivery(text,text,uuid,text,text,text,text,text) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.enqueue_due_notifications(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.enqueue_due_notifications(date) TO synexis_app;
REVOKE ALL ON FUNCTION workspace_auth.list_resource_activity(text,text,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.list_resource_activity(text,text,uuid,text,uuid) TO synexis_app;
GRANT USAGE ON SCHEMA workspace_auth TO synexis_app;
COMMIT;
