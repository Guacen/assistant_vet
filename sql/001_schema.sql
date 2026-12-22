-- =====================================================================
-- 001_schema.sql — Plataforma multi-tenant WhatsApp (n8n + PostgreSQL)
-- Idempotente: se puede ejecutar varias veces.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/001_schema.sql
--
-- REGLA DE ORO: toda tabla de negocio lleva tenant_id y toda consulta
-- debe filtrar por tenant_id. Las llaves foraneas COMPUESTAS
-- (tenant_id, x_id) impiden a nivel de BD mezclar datos de tenants.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Extensiones (pgvector es opcional: si no esta disponible se continua)
-- ---------------------------------------------------------------------
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pgvector no disponible (%). Se continua sin busqueda semantica.', SQLERRM;
  END;
END $$;

-- ---------------------------------------------------------------------
-- Utilidad: updated_at automatico
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- tenants (aliados) — maximo 10 activos
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_name   text        NOT NULL,
  phone_number_id text        NOT NULL UNIQUE,          -- Meta phone_number_id (identifica al aliado en el webhook)
  waba_id         text,
  system_prompt   text        NOT NULL,
  priority_rank   integer     NOT NULL DEFAULT 100 CHECK (priority_rank >= 1), -- 1 = mayor prioridad
  active          boolean     NOT NULL DEFAULT true,
  settings        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenants_active_priority ON tenants (active, priority_rank);

-- Limite de 10 aliados activos (serializado con advisory lock para evitar carreras)
CREATE OR REPLACE FUNCTION enforce_max_active_tenants() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  max_active CONSTANT integer := 10;
  current_active integer;
BEGIN
  IF NEW.active THEN
    PERFORM pg_advisory_xact_lock(hashtext('tenants_max_active'));
    SELECT count(*) INTO current_active
      FROM tenants
     WHERE active AND id IS DISTINCT FROM NEW.id;
    IF current_active >= max_active THEN
      RAISE EXCEPTION 'Limite de % aliados activos alcanzado (tenant: %)', max_active, NEW.business_name
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_tenants_max_active ON tenants;
CREATE TRIGGER trg_tenants_max_active
  BEFORE INSERT OR UPDATE OF active ON tenants
  FOR EACH ROW EXECUTE FUNCTION enforce_max_active_tenants();

DROP TRIGGER IF EXISTS trg_tenants_updated_at ON tenants;
CREATE TRIGGER trg_tenants_updated_at
  BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- catalog_items
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS catalog_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sku          text        NOT NULL,
  name         text        NOT NULL,
  description  text,
  price_cop    numeric(14,2) NOT NULL CHECK (price_cop >= 0),
  category     text,
  featured     boolean     NOT NULL DEFAULT false,
  stock_status text        NOT NULL DEFAULT 'in_stock'
               CHECK (stock_status IN ('in_stock','low_stock','out_of_stock','discontinued')),
  metadata     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_catalog_tenant_sku UNIQUE (tenant_id, sku),
  CONSTRAINT uq_catalog_tenant_id  UNIQUE (tenant_id, id)   -- destino de FKs compuestas
);

CREATE INDEX IF NOT EXISTS idx_catalog_tenant_category ON catalog_items (tenant_id, category);
CREATE INDEX IF NOT EXISTS idx_catalog_tenant_featured ON catalog_items (tenant_id, featured) WHERE featured;

DROP TRIGGER IF EXISTS trg_catalog_updated_at ON catalog_items;
CREATE TRIGGER trg_catalog_updated_at
  BEFORE UPDATE ON catalog_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Columna de embeddings solo si pgvector esta instalado
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    EXECUTE 'ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS embedding vector(1536)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_catalog_embedding
               ON catalog_items USING hnsw (embedding vector_cosine_ops)';
  ELSE
    RAISE NOTICE 'Sin pgvector: catalog_items.embedding no se crea (la busqueda usa texto).';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- contacts
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contacts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  wa_id               text        NOT NULL,
  name                text,
  segment             text        NOT NULL DEFAULT 'nuevo',
  profile_json        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  opted_out           boolean     NOT NULL DEFAULT false,   -- no enviar campanas
  last_interaction_at timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_contacts_tenant_wa UNIQUE (tenant_id, wa_id),
  CONSTRAINT uq_contacts_tenant_id UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_contacts_tenant_segment ON contacts (tenant_id, segment);

DROP TRIGGER IF EXISTS trg_contacts_updated_at ON contacts;
CREATE TRIGGER trg_contacts_updated_at
  BEFORE UPDATE ON contacts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- conversations (un registro por mensaje)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  contact_id   uuid        NOT NULL,
  role         text        NOT NULL CHECK (role IN ('user','assistant','system')),
  message_type text        NOT NULL DEFAULT 'text' CHECK (message_type IN ('text','audio','image')),
  content      text        NOT NULL,
  wamid        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- FK compuesta: el contacto DEBE pertenecer al mismo tenant
  CONSTRAINT fk_conversations_contact_tenant
    FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_conversations_thread ON conversations (tenant_id, contact_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_conversations_tenant_created ON conversations (tenant_id, created_at);

-- ---------------------------------------------------------------------
-- campaigns
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS campaigns (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  template_name     text        NOT NULL,                 -- plantilla aprobada en Meta
  template_language text        NOT NULL DEFAULT 'es',
  template_params   jsonb       NOT NULL DEFAULT '[]'::jsonb, -- parametros del cuerpo; admite {{name}}
  target_segment    text        NOT NULL DEFAULT 'all',   -- 'all' o un segmento de contacts.segment
  status            text        NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','scheduled','sending','sent','failed','cancelled')),
  scheduled_at      timestamptz,
  started_at        timestamptz,
  finished_at       timestamptz,
  sent_count        integer     NOT NULL DEFAULT 0,
  failed_count      integer     NOT NULL DEFAULT 0,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_campaigns_due ON campaigns (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_campaigns_tenant ON campaigns (tenant_id);

DROP TRIGGER IF EXISTS trg_campaigns_updated_at ON campaigns;
CREATE TRIGGER trg_campaigns_updated_at
  BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- analytics_events
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  event_type text        NOT NULL,
  item_id    uuid,
  payload    jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Si hay item_id, debe ser del mismo tenant (MATCH SIMPLE: se ignora cuando item_id es NULL)
  CONSTRAINT fk_events_item_tenant
    FOREIGN KEY (tenant_id, item_id) REFERENCES catalog_items (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_events_tenant_type_created ON analytics_events (tenant_id, event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_events_tenant_item ON analytics_events (tenant_id, item_id) WHERE item_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- Soporte operativo
-- ---------------------------------------------------------------------
-- Idempotencia de webhooks (Meta reintenta entregas)
CREATE TABLE IF NOT EXISTS processed_messages (
  wamid      text PRIMARY KEY,
  tenant_id  uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_processed_created ON processed_messages (created_at);

-- Errores de workflows (workflow 06)
CREATE TABLE IF NOT EXISTS error_logs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workflow_id    text,
  workflow_name  text,
  execution_id   text,
  node_name      text,
  message        text,
  stack          text,
  payload        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_error_logs_created ON error_logs (created_at);
