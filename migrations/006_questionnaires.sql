CREATE TABLE questionnaire_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_key text NOT NULL CHECK (length(trim(template_key)) > 0),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  scope text NOT NULL CHECK (scope IN ('AGENCY', 'WORKSPACE')),
  workspace_id uuid REFERENCES client_workspaces(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'AGENCY' AND workspace_id IS NULL)
      OR (scope = 'WORKSPACE' AND workspace_id IS NOT NULL)),
  UNIQUE (id, workspace_id)
);

CREATE UNIQUE INDEX questionnaire_templates_agency_key_idx
  ON questionnaire_templates(template_key) WHERE scope = 'AGENCY';
CREATE UNIQUE INDEX questionnaire_templates_workspace_key_idx
  ON questionnaire_templates(workspace_id, template_key) WHERE scope = 'WORKSPACE';

CREATE FUNCTION guard_questionnaire_template_identity() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'questionnaire template identity is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER questionnaire_templates_immutable
  BEFORE UPDATE OR DELETE ON questionnaire_templates
  FOR EACH ROW EXECUTE FUNCTION guard_questionnaire_template_identity();

CREATE TABLE questionnaire_template_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES questionnaire_templates(id) ON DELETE RESTRICT,
  version_no integer NOT NULL CHECK (version_no > 0),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED')),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  lock_version integer NOT NULL DEFAULT 1 CHECK (lock_version > 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CHECK ((status = 'DRAFT' AND published_at IS NULL)
      OR (status = 'PUBLISHED' AND published_at IS NOT NULL)),
  UNIQUE (template_id, version_no),
  UNIQUE (id, template_id)
);

CREATE INDEX questionnaire_template_versions_template_idx
  ON questionnaire_template_versions(template_id, version_no DESC);

CREATE FUNCTION guard_questionnaire_template_version_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'questionnaire versions are immutable after creation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'questionnaire versions must start as drafts';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'PUBLISHED' THEN
    RAISE EXCEPTION 'published questionnaire versions are immutable';
  END IF;
  IF ROW(NEW.id, NEW.template_id, NEW.version_no, NEW.schema_version,
         NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.template_id, OLD.version_no, OLD.schema_version,
         OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'questionnaire version identity is immutable';
  END IF;
  IF NEW.status = 'PUBLISHED' AND OLD.status = 'DRAFT'
     AND NEW.published_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'DRAFT' AND OLD.status = 'DRAFT'
     AND NEW.published_at IS NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'questionnaire version publication is one-way';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER questionnaire_template_versions_guard
  BEFORE INSERT OR UPDATE OR DELETE ON questionnaire_template_versions
  FOR EACH ROW EXECUTE FUNCTION guard_questionnaire_template_version_mutation();

CREATE TABLE questionnaire_type_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES client_workspaces(id) ON DELETE CASCADE,
  promotion_type text NOT NULL CHECK (promotion_type IN (
    'CDU', 'Letakova akce', 'Ukol', 'Info o letaku', 'Ticha promocni akce'
  )),
  mapping_mode text NOT NULL CHECK (mapping_mode IN ('TEMPLATE', 'NONE')),
  template_id uuid,
  template_version_id uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((mapping_mode = 'TEMPLATE' AND template_id IS NOT NULL AND template_version_id IS NOT NULL)
      OR (mapping_mode = 'NONE' AND template_id IS NULL AND template_version_id IS NULL)),
  FOREIGN KEY (template_version_id, template_id)
    REFERENCES questionnaire_template_versions(id, template_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX questionnaire_type_mappings_global_type_idx
  ON questionnaire_type_mappings(promotion_type) WHERE workspace_id IS NULL;
CREATE UNIQUE INDEX questionnaire_type_mappings_workspace_type_idx
  ON questionnaire_type_mappings(workspace_id, promotion_type) WHERE workspace_id IS NOT NULL;
CREATE INDEX questionnaire_type_mappings_workspace_idx
  ON questionnaire_type_mappings(workspace_id, promotion_type);

CREATE FUNCTION guard_questionnaire_mapping_scope() RETURNS trigger AS $$
DECLARE
  template_scope text;
  template_workspace_id uuid;
  version_status text;
BEGIN
  IF NEW.mapping_mode = 'NONE' THEN
    RETURN NEW;
  END IF;
  SELECT scope, workspace_id INTO template_scope, template_workspace_id
    FROM questionnaire_templates WHERE id = NEW.template_id;
  SELECT status INTO version_status
    FROM questionnaire_template_versions
   WHERE id = NEW.template_version_id AND template_id = NEW.template_id;
  IF NOT FOUND OR version_status <> 'PUBLISHED' THEN
    RAISE EXCEPTION 'questionnaire mapping requires a published version';
  END IF;
  IF NEW.workspace_id IS NULL THEN
    IF template_scope <> 'AGENCY' THEN
      RAISE EXCEPTION 'global mappings require shared templates';
    END IF;
  ELSIF NOT (template_scope = 'AGENCY'
         OR (template_scope = 'WORKSPACE' AND template_workspace_id = NEW.workspace_id)) THEN
    RAISE EXCEPTION 'questionnaire mapping template is outside workspace';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER questionnaire_type_mappings_scope_guard
  BEFORE INSERT OR UPDATE ON questionnaire_type_mappings
  FOR EACH ROW EXECUTE FUNCTION guard_questionnaire_mapping_scope();