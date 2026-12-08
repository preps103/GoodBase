BEGIN;

-- Good Frames registration keeps membership and domain ownership inside
-- GoodBase. Existing active platform owners receive owner access.
INSERT INTO apps (
  id, name, domain, status, description,
  organization_id, project_id, environment_id
)
VALUES (
  'goodframes', 'Good Frames', 'frames.goodos.app', 'active',
  'Video composition, editing, and project workspace',
  'org_goodos', 'proj_goodos_platform', 'env_goodos_production'
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  domain = EXCLUDED.domain,
  status = EXCLUDED.status,
  description = EXCLUDED.description,
  organization_id = EXCLUDED.organization_id,
  project_id = EXCLUDED.project_id,
  environment_id = EXCLUDED.environment_id,
  updated_at = NOW();

INSERT INTO app_memberships (
  user_id, app_id, role, status,
  organization_id, project_id, environment_id
)
SELECT
  users.id, 'goodframes', 'owner', 'active',
  'org_goodos', 'proj_goodos_platform', 'env_goodos_production'
FROM users
WHERE users.platform_role = 'owner'
  AND users.status = 'active'
ON CONFLICT (user_id, app_id) DO UPDATE SET
  role = EXCLUDED.role,
  status = EXCLUDED.status,
  organization_id = EXCLUDED.organization_id,
  project_id = EXCLUDED.project_id,
  environment_id = EXCLUDED.environment_id,
  updated_at = NOW();

CREATE TABLE IF NOT EXISTS public.goodframes_projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id TEXT NOT NULL DEFAULT goodos_auth.organization_id(),
  project_id TEXT DEFAULT goodos_auth.project_id(),
  environment_id TEXT DEFAULT goodos_auth.environment_id(),
  created_by UUID NOT NULL DEFAULT goodos_auth.uid() REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Untitled video',
  project_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT goodframes_projects_json_object
    CHECK (jsonb_typeof(project_json) = 'object')
);

CREATE INDEX IF NOT EXISTS goodframes_projects_owner_updated_idx
  ON public.goodframes_projects (created_by, updated_at DESC);

ALTER TABLE public.goodframes_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.goodframes_projects FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS goodframes_projects_owner_access
  ON public.goodframes_projects;
CREATE POLICY goodframes_projects_owner_access
  ON public.goodframes_projects
  FOR ALL
  TO goodos_authenticated
  USING (
    created_by = goodos_auth.uid()
    AND organization_id = goodos_auth.organization_id()
    AND (project_id IS NULL OR project_id = goodos_auth.project_id())
    AND (environment_id IS NULL OR environment_id = goodos_auth.environment_id())
  )
  WITH CHECK (
    created_by = goodos_auth.uid()
    AND organization_id = goodos_auth.organization_id()
    AND (project_id IS NULL OR project_id = goodos_auth.project_id())
    AND (environment_id IS NULL OR environment_id = goodos_auth.environment_id())
  );

CREATE OR REPLACE VIEW goodos_api.goodframes_projects
WITH (security_invoker = true, security_barrier = true)
AS
SELECT
  id, organization_id, project_id, environment_id, created_by,
  title, project_json, created_at, updated_at
FROM public.goodframes_projects;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.goodframes_projects TO goodos_authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON goodos_api.goodframes_projects TO goodos_authenticated;
REVOKE ALL ON goodos_api.goodframes_projects FROM goodos_anon;

INSERT INTO backend_data_plane_publications (
  id, api_schema, api_name, source_schema, source_name,
  columns_json, operations_json, status, published_at
)
VALUES (
  'dppub_goodframes_projects', 'goodos_api', 'goodframes_projects',
  'public', 'goodframes_projects',
  '["id","organization_id","project_id","environment_id","created_by","title","project_json","created_at","updated_at"]'::jsonb,
  '["SELECT","INSERT","UPDATE","DELETE"]'::jsonb,
  'active', NOW()
)
ON CONFLICT (api_schema, api_name) DO UPDATE SET
  source_schema = EXCLUDED.source_schema,
  source_name = EXCLUDED.source_name,
  columns_json = EXCLUDED.columns_json,
  operations_json = EXCLUDED.operations_json,
  status = 'active',
  unpublished_at = NULL,
  updated_at = NOW();

NOTIFY pgrst, 'reload schema';

COMMIT;
