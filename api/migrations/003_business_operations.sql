-- Additive PostgreSQL business modules for projects, tasks, opportunities,
-- and finance. Requires migrations 001 and 002. Apply with a schema owner.
BEGIN;

DO $migration$
BEGIN
  IF current_user = 'synexis_app' THEN RAISE EXCEPTION 'Run as a separate schema owner'; END IF;
  IF to_regclass('workspace_auth.audit_events') IS NULL
     OR to_regprocedure('workspace_auth.has_current_permission(text)') IS NULL THEN
    RAISE EXCEPTION 'Migrations 001 and 002 must be applied first';
  END IF;
END
$migration$;

ALTER TABLE workspace_auth.audit_events
  ADD COLUMN IF NOT EXISTS resource_type text,
  ADD COLUMN IF NOT EXISTS resource_id uuid;
CREATE INDEX IF NOT EXISTS audit_events_resource_idx
  ON workspace_auth.audit_events (organization_id, resource_type, resource_id, occurred_at DESC);

DROP FUNCTION workspace_auth.admin_list_audit(text,text,uuid,integer);
CREATE FUNCTION workspace_auth.admin_list_audit(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid, p_limit integer DEFAULT 100
) RETURNS TABLE (
  id uuid, action text, actor_issuer text, actor_subject text,
  target_issuer text, target_subject text, details jsonb,
  resource_type text, resource_id uuid, occurred_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'audit.read') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT a.id, a.action, a.actor_issuer, a.actor_subject,
      a.target_issuer, a.target_subject, a.details,
      a.resource_type, a.resource_id, a.occurred_at
    FROM workspace_auth.audit_events a WHERE a.organization_id = p_organization_id
    ORDER BY a.occurred_at DESC LIMIT greatest(1, least(coalesce(p_limit, 100), 200));
END
$function$;
REVOKE ALL ON FUNCTION workspace_auth.admin_list_audit(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_auth.admin_list_audit(text,text,uuid,integer) TO synexis_app;

ALTER TABLE workspace_auth.users
  ADD COLUMN IF NOT EXISTS display_name text,
  ADD COLUMN IF NOT EXISTS verified_email text,
  ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION workspace_auth.update_identity_profile(
  p_issuer text, p_subject text, p_display_name text, p_email text, p_email_verified boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_updated integer;
BEGIN
  IF p_display_name IS NOT NULL AND length(trim(p_display_name)) > 200 THEN
    RAISE EXCEPTION 'display name too long' USING ERRCODE = '22023';
  END IF;
  IF p_email_verified IS TRUE AND (p_email IS NULL OR p_email !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$') THEN
    RAISE EXCEPTION 'verified email is invalid' USING ERRCODE = '22023';
  END IF;
  UPDATE workspace_auth.users u SET
    display_name = coalesce(nullif(trim(p_display_name), ''), u.display_name),
    verified_email = CASE WHEN p_email_verified IS TRUE THEN lower(trim(p_email)) ELSE NULL END,
    email_verified = p_email_verified IS TRUE
  FROM workspace_auth.external_identities e
  WHERE e.user_id = u.id AND e.issuer = p_issuer AND e.subject = p_subject AND u.status = 'active';
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.list_assignees(
  p_actor_issuer text, p_actor_subject text, p_organization_id uuid
) RETURNS TABLE (subject text, display_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
BEGIN
  IF NOT workspace_auth.has_permission(p_actor_issuer, p_actor_subject, p_organization_id, 'members.read') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT e.subject, u.display_name
    FROM workspace_auth.external_identities e
    JOIN workspace_auth.users u ON u.id = e.user_id AND u.status = 'active'
    JOIN workspace_auth.memberships m ON m.user_id = u.id AND m.organization_id = p_organization_id AND m.status = 'active'
    JOIN workspace_auth.organizations o ON o.id = m.organization_id AND o.status = 'active'
    WHERE e.issuer = p_actor_issuer ORDER BY coalesce(u.display_name, e.subject), e.subject;
END
$function$;

CREATE TABLE IF NOT EXISTS workspace_auth.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  description text,
  status text NOT NULL DEFAULT 'planning' CHECK (status IN ('planning','in_progress','blocked','done','cancelled','archived')),
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  owner_subject text,
  budget_amount numeric(14,2) CHECK (budget_amount IS NULL OR budget_amount >= 0),
  budget_currency text CHECK (budget_currency IS NULL OR budget_currency IN ('USD','BWP')),
  start_date date,
  due_date date,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((budget_amount IS NULL) = (budget_currency IS NULL))
);
CREATE INDEX IF NOT EXISTS projects_org_status_idx ON workspace_auth.projects (organization_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS projects_org_due_idx ON workspace_auth.projects (organization_id, due_date) WHERE due_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_auth.project_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','cancelled')),
  due_date date,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES workspace_auth.projects(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS milestones_project_idx ON workspace_auth.project_milestones (organization_id, project_id, due_date);

CREATE TABLE IF NOT EXISTS workspace_auth.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  project_id uuid,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  description text,
  department text NOT NULL DEFAULT 'Operations' CHECK (length(trim(department)) BETWEEN 1 AND 100),
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done','cancelled')),
  assignee_subject text,
  due_date date,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES workspace_auth.projects(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS tasks_org_status_due_idx ON workspace_auth.tasks (organization_id, status, due_date);
CREATE INDEX IF NOT EXISTS tasks_org_project_idx ON workspace_auth.tasks (organization_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tasks_org_assignee_idx ON workspace_auth.tasks (organization_id, assignee_subject, status);

CREATE TABLE IF NOT EXISTS workspace_auth.task_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  task_id uuid NOT NULL,
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 5000),
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, task_id) REFERENCES workspace_auth.tasks(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS task_comments_task_idx ON workspace_auth.task_comments (organization_id, task_id, created_at);

CREATE TABLE IF NOT EXISTS workspace_auth.opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  organization_name text NOT NULL CHECK (length(trim(organization_name)) BETWEEN 1 AND 200),
  contact_name text,
  contact_email text,
  contact_phone text,
  segment text NOT NULL DEFAULT 'Other',
  description text,
  stage text NOT NULL DEFAULT 'new' CHECK (stage IN ('new','contacted','meeting_booked','proposal_sent','won','lost')),
  estimated_value numeric(14,2) CHECK (estimated_value IS NULL OR estimated_value >= 0),
  currency text CHECK (currency IS NULL OR currency IN ('USD','BWP')),
  next_follow_up date,
  owner_subject text,
  notes text,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((estimated_value IS NULL) = (currency IS NULL))
);
CREATE INDEX IF NOT EXISTS opportunities_org_stage_idx ON workspace_auth.opportunities (organization_id, stage, updated_at DESC);
CREATE INDEX IF NOT EXISTS opportunities_followup_idx ON workspace_auth.opportunities (organization_id, next_follow_up) WHERE next_follow_up IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_auth.finance_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES workspace_auth.organizations(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  entry_type text NOT NULL CHECK (entry_type IN ('budget','expense','invoice','income')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency IN ('USD','BWP')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','open','paid','overdue','closed','cancelled')),
  counterparty text,
  reference text,
  notes text,
  due_date date,
  paid_at timestamptz,
  period_start date,
  period_end date,
  created_by_issuer text NOT NULL,
  created_by_subject text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end IS NULL OR period_start IS NULL OR period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS finance_org_type_date_idx ON workspace_auth.finance_entries (organization_id, entry_type, created_at DESC);
CREATE INDEX IF NOT EXISTS finance_org_status_due_idx ON workspace_auth.finance_entries (organization_id, status, due_date);
CREATE UNIQUE INDEX IF NOT EXISTS finance_org_reference_idx ON workspace_auth.finance_entries (organization_id, reference) WHERE reference IS NOT NULL;

CREATE OR REPLACE FUNCTION workspace_auth.validate_business_assignment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_subject text; v_org uuid;
BEGIN
  v_org := NEW.organization_id;
  IF TG_TABLE_NAME = 'tasks' THEN v_subject := NEW.assignee_subject;
  ELSE v_subject := NEW.owner_subject;
  END IF;
  IF v_subject IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM workspace_auth.external_identities e
    JOIN workspace_auth.memberships m ON m.user_id=e.user_id AND m.status='active'
    JOIN workspace_auth.users u ON u.id=e.user_id AND u.status='active'
    WHERE e.issuer = current_setting('app.actor_issuer', true)
      AND e.subject = v_subject AND m.organization_id = v_org
  ) THEN
    RAISE EXCEPTION 'assignee must be an active member of this organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.capture_business_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, workspace_auth
AS $function$
DECLARE v_org uuid; v_id uuid; v_action text; v_summary jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN v_org := OLD.organization_id; v_id := OLD.id; v_action := lower(TG_TABLE_NAME) || '.deleted';
  ELSE v_org := NEW.organization_id; v_id := NEW.id; v_action := lower(TG_TABLE_NAME) || '.' || lower(TG_OP); END IF;
  IF nullif(current_setting('app.actor_issuer', true), '') IS NULL
     OR nullif(current_setting('app.actor_subject', true), '') IS NULL THEN
    RAISE EXCEPTION 'verified actor context is required for business writes' USING ERRCODE = '42501';
  END IF;
  IF TG_TABLE_NAME = 'task_comments' THEN
    IF TG_OP = 'DELETE' THEN v_summary := jsonb_build_object('taskId', OLD.task_id, 'commentId', OLD.id);
    ELSE v_summary := jsonb_build_object('taskId', NEW.task_id, 'commentId', NEW.id); END IF;
  ELSIF TG_TABLE_NAME = 'finance_entries' THEN
    IF TG_OP = 'DELETE' THEN v_summary := jsonb_build_object('title', OLD.title, 'entryType', OLD.entry_type, 'amount', OLD.amount, 'currency', OLD.currency, 'status', OLD.status);
    ELSE v_summary := jsonb_build_object('title', NEW.title, 'entryType', NEW.entry_type, 'amount', NEW.amount, 'currency', NEW.currency, 'status', NEW.status); END IF;
  ELSIF TG_TABLE_NAME = 'opportunities' THEN
    IF TG_OP = 'DELETE' THEN v_summary := jsonb_build_object('organizationName', OLD.organization_name, 'stage', OLD.stage, 'estimatedValue', OLD.estimated_value, 'currency', OLD.currency);
    ELSE v_summary := jsonb_build_object('organizationName', NEW.organization_name, 'stage', NEW.stage, 'estimatedValue', NEW.estimated_value, 'currency', NEW.currency); END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN v_summary := jsonb_build_object('title', OLD.title, 'status', OLD.status);
    ELSE v_summary := jsonb_build_object('title', NEW.title, 'status', NEW.status, 'version', NEW.version); END IF;
  END IF;
  INSERT INTO workspace_auth.audit_events (
    organization_id, actor_issuer, actor_subject, action, resource_type, resource_id, details
  ) VALUES (
    v_org, current_setting('app.actor_issuer', true), current_setting('app.actor_subject', true),
    v_action, TG_TABLE_NAME, v_id, v_summary
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_auth.touch_version()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END
$function$;

DO $triggers$
DECLARE v_table text; v_read_permission text; v_write_permission text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['projects','project_milestones','tasks','opportunities','finance_entries'] LOOP
    CASE v_table
      WHEN 'projects' THEN v_read_permission := 'projects.read'; v_write_permission := 'projects.manage';
      WHEN 'project_milestones' THEN v_read_permission := 'projects.read'; v_write_permission := 'projects.manage';
      WHEN 'tasks' THEN v_read_permission := 'tasks.read'; v_write_permission := 'tasks.manage';
      WHEN 'opportunities' THEN v_read_permission := 'opportunities.read'; v_write_permission := 'opportunities.manage';
      WHEN 'finance_entries' THEN v_read_permission := 'finance.read'; v_write_permission := 'finance.manage';
    END CASE;
    EXECUTE format('ALTER TABLE workspace_auth.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_access ON workspace_auth.%I', v_table);
    EXECUTE format('CREATE POLICY tenant_access ON workspace_auth.%I FOR ALL TO synexis_app USING (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission(%L)) WITH CHECK (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission(%L))', v_table, v_read_permission, v_write_permission);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_auth.%I TO synexis_app', v_table);
    EXECUTE format('DROP TRIGGER IF EXISTS version_update ON workspace_auth.%I', v_table);
    EXECUTE format('CREATE TRIGGER version_update BEFORE UPDATE ON workspace_auth.%I FOR EACH ROW EXECUTE FUNCTION workspace_auth.touch_version()', v_table);
    EXECUTE format('DROP TRIGGER IF EXISTS audit_change ON workspace_auth.%I', v_table);
    EXECUTE format('CREATE TRIGGER audit_change AFTER INSERT OR UPDATE OR DELETE ON workspace_auth.%I FOR EACH ROW EXECUTE FUNCTION workspace_auth.capture_business_audit()', v_table);
  END LOOP;

  ALTER TABLE workspace_auth.task_comments ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_access ON workspace_auth.task_comments;
  CREATE POLICY tenant_access ON workspace_auth.task_comments FOR ALL TO synexis_app
    USING (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('tasks.read'))
    WITH CHECK (workspace_auth.can_access_current_organization(organization_id) AND workspace_auth.has_current_permission('tasks.manage'));
  GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_auth.task_comments TO synexis_app;
  DROP TRIGGER IF EXISTS audit_change ON workspace_auth.task_comments;
  CREATE TRIGGER audit_change AFTER INSERT OR UPDATE OR DELETE ON workspace_auth.task_comments
    FOR EACH ROW EXECUTE FUNCTION workspace_auth.capture_business_audit();

  DROP TRIGGER IF EXISTS assignment_member_check ON workspace_auth.projects;
  CREATE TRIGGER assignment_member_check BEFORE INSERT OR UPDATE OF owner_subject ON workspace_auth.projects
    FOR EACH ROW EXECUTE FUNCTION workspace_auth.validate_business_assignment();
  DROP TRIGGER IF EXISTS assignment_member_check ON workspace_auth.tasks;
  CREATE TRIGGER assignment_member_check BEFORE INSERT OR UPDATE OF assignee_subject ON workspace_auth.tasks
    FOR EACH ROW EXECUTE FUNCTION workspace_auth.validate_business_assignment();
  DROP TRIGGER IF EXISTS assignment_member_check ON workspace_auth.opportunities;
  CREATE TRIGGER assignment_member_check BEFORE INSERT OR UPDATE OF owner_subject ON workspace_auth.opportunities
    FOR EACH ROW EXECUTE FUNCTION workspace_auth.validate_business_assignment();
END
$triggers$;

REVOKE ALL ON FUNCTION workspace_auth.validate_business_assignment() FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.capture_business_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.touch_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.update_identity_profile(text,text,text,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION workspace_auth.list_assignees(text,text,uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA workspace_auth TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.update_identity_profile(text,text,text,text,boolean) TO synexis_app;
GRANT EXECUTE ON FUNCTION workspace_auth.list_assignees(text,text,uuid) TO synexis_app;

INSERT INTO workspace_auth.role_definitions(role_key,display_name,permissions) VALUES
 ('organization_admin','Organization Administrator',ARRAY['organization.read','organization.settings.manage','members.read','members.manage','roles.assign','invitations.manage','projects.read','projects.manage','tasks.read','tasks.manage','opportunities.read','opportunities.manage','finance.read','finance.manage','management.read','management.manage','audit.read','governance.manage'])
ON CONFLICT(role_key) DO UPDATE SET display_name=EXCLUDED.display_name, permissions=EXCLUDED.permissions;

COMMIT;
