-- =====================================================================
-- 002_seed_piloto.sql — 2 aliados FICTICIOS para validar aislamiento.
-- Datos deliberadamente solapados (mismo SKU y mismo wa_id en ambos
-- tenants) para detectar fugas. NO usar en produccion real.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/002_seed_piloto.sql
-- =====================================================================

INSERT INTO tenants (id, business_name, phone_number_id, system_prompt, priority_rank, active, settings) VALUES
('a0000000-0000-4000-8000-00000000000a', 'Cafe Andino (PILOTO A)', '100000000000001',
 'Eres el asistente virtual de Cafe Andino, tostadora de cafe de especialidad en Colombia. Atiendes por WhatsApp en espanol colombiano, tono calido y breve. Solo vendes los productos del catalogo de Cafe Andino. Nunca inventes precios: consulta siempre el catalogo. Precios en pesos colombianos (COP).',
 1, true, '{"pilot": true}'::jsonb),
('b0000000-0000-4000-8000-00000000000b', 'Ferreteria El Tornillo (PILOTO B)', '100000000000002',
 'Eres el asistente virtual de Ferreteria El Tornillo. Atiendes por WhatsApp en espanol colombiano, tono directo y tecnico. Solo ofreces productos del catalogo de Ferreteria El Tornillo. Nunca inventes precios ni existencias: consulta siempre el catalogo. Precios en COP.',
 2, true, '{"pilot": true}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- Catalogo A (cafe). SKU-001 se repite en B con otro producto y otro precio.
INSERT INTO catalog_items (tenant_id, sku, name, description, price_cop, category, featured, stock_status, metadata) VALUES
('a0000000-0000-4000-8000-00000000000a','SKU-001','Cafe Huila 500g','Cafe de origen Huila, notas a panela y citricos, molido o en grano.',38000,'cafe',true,'in_stock','{"origen":"Huila"}'),
('a0000000-0000-4000-8000-00000000000a','SKU-002','Cafe Narino 500g','Cafe de altura Narino, acidez brillante y dulzor a caramelo.',42000,'cafe',false,'in_stock','{"origen":"Narino"}'),
('a0000000-0000-4000-8000-00000000000a','SKU-003','Prensa Francesa 600ml','Prensa francesa de vidrio borosilicato.',65000,'accesorios',false,'low_stock','{}'),
('a0000000-0000-4000-8000-00000000000a','SKU-004','Suscripcion Mensual 2 bolsas','Dos bolsas de 500g cada mes con envio incluido.',70000,'suscripciones',true,'in_stock','{}')
ON CONFLICT (tenant_id, sku) DO NOTHING;

-- Catalogo B (ferreteria)
INSERT INTO catalog_items (tenant_id, sku, name, description, price_cop, category, featured, stock_status, metadata) VALUES
('b0000000-0000-4000-8000-00000000000b','SKU-001','Taladro Percutor 650W','Taladro percutor 650W con maletin y 10 brocas.',189000,'herramientas',true,'in_stock','{"marca":"Generica"}'),
('b0000000-0000-4000-8000-00000000000b','SKU-002','Tornillo Drywall 1 pulgada x100','Caja de 100 tornillos drywall punta fina.',9500,'tornilleria',false,'in_stock','{}'),
('b0000000-0000-4000-8000-00000000000b','SKU-003','Cinta Metrica 5m','Flexometro 5 metros con freno.',14000,'herramientas',false,'in_stock','{}'),
('b0000000-0000-4000-8000-00000000000b','SKU-004','Pintura Vinilo Blanco Galon','Vinilo tipo 1 lavable, galon.',72000,'pinturas',true,'out_of_stock','{}')
ON CONFLICT (tenant_id, sku) DO NOTHING;

-- Mismo numero de WhatsApp (wa_id) escribiendo a ambos aliados -> contactos independientes
INSERT INTO contacts (id, tenant_id, wa_id, name, segment, profile_json, last_interaction_at) VALUES
('a1000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-00000000000a','573000000001','Cliente Prueba','interesado','{"intereses":["cafe de origen"]}', now()),
('b1000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-00000000000b','573000000001','Cliente Prueba','nuevo','{}', now()),
('b1000000-0000-4000-8000-000000000002','b0000000-0000-4000-8000-00000000000b','573000000002','Maestro de Obra','mayorista','{"intereses":["tornilleria"]}', now())
ON CONFLICT (tenant_id, wa_id) DO NOTHING;

INSERT INTO conversations (tenant_id, contact_id, role, message_type, content, created_at)
SELECT * FROM (VALUES
 ('a0000000-0000-4000-8000-00000000000a'::uuid,'a1000000-0000-4000-8000-000000000001'::uuid,'user','text','Hola, que cafe tienen de Huila?', now() - interval '2 minutes'),
 ('a0000000-0000-4000-8000-00000000000a'::uuid,'a1000000-0000-4000-8000-000000000001'::uuid,'assistant','text','Hola! Tenemos Cafe Huila 500g a $38.000 COP.', now() - interval '1 minute'),
 ('b0000000-0000-4000-8000-00000000000b'::uuid,'b1000000-0000-4000-8000-000000000001'::uuid,'user','text','Buenas, precio del taladro?', now() - interval '2 minutes'),
 ('b0000000-0000-4000-8000-00000000000b'::uuid,'b1000000-0000-4000-8000-000000000001'::uuid,'assistant','text','Buenas! El Taladro Percutor 650W cuesta $189.000 COP.', now() - interval '1 minute')
) v(tenant_id, contact_id, role, message_type, content, created_at)
WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE tenant_id IN
  ('a0000000-0000-4000-8000-00000000000a','b0000000-0000-4000-8000-00000000000b'));

INSERT INTO analytics_events (tenant_id, event_type, item_id, payload)
SELECT ci.tenant_id, 'catalog_item_returned', ci.id, '{"query":"huila"}'::jsonb
  FROM catalog_items ci
 WHERE ci.tenant_id = 'a0000000-0000-4000-8000-00000000000a' AND ci.sku = 'SKU-001'
   AND NOT EXISTS (SELECT 1 FROM analytics_events WHERE tenant_id = ci.tenant_id);

-- Campana de ejemplo en borrador (no se envia hasta pasar a 'scheduled')
INSERT INTO campaigns (id, tenant_id, template_name, template_language, template_params, target_segment, status)
VALUES ('c0000000-0000-4000-8000-00000000000c','a0000000-0000-4000-8000-00000000000a',
        'lanzamiento_cafe','es','["{{name}}","Cafe Huila 500g"]','interesado','draft')
ON CONFLICT (id) DO NOTHING;
