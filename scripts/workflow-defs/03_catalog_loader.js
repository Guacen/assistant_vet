'use strict';
const { Workflow, code, ifTrue, pgParams, PG_CRED } = require('../lib/wf');

const wf = new Workflow('WA 03 - Catalog Loader', { errorWorkflow: '__WORKFLOW_ID:06_error_monitor__' });

wf.add('Webhook Catalog Load', 'n8n-nodes-base.webhook', 2,
  { httpMethod: 'POST', path: 'catalog-load', responseMode: 'responseNode', options: {} }, { p: [0, 0], webhookId: true,
    notes: 'POST JSON: {"tenant":"<uuid|phone_number_id>","csv":"..."} o {"tenant":"...","csv_url":"https://docs.google.com/spreadsheets/d/<ID>/export?format=csv&gid=0","mode":"upsert|sync"}. Header x-admin-token = ADMIN_API_TOKEN.' });

wf.add('Validate Request', 'n8n-nodes-base.code', 2, code(async function () {
  const headers = $json.headers || {};
  const b = $json.body || {};
  const fail = (status, error) => ({ json: { ok: false, status, error } });
  const token = $env.ADMIN_API_TOKEN || '';
  if (!token) return fail(500, 'ADMIN_API_TOKEN no configurado en n8n');
  if (headers['x-admin-token'] !== token) return fail(401, 'No autorizado');
  if (!b.tenant) return fail(400, 'Falta "tenant" (uuid o phone_number_id)');
  if (!b.csv && !b.csv_url) return fail(400, 'Envia "csv" (texto) o "csv_url" (URL; Google Sheets: .../export?format=csv&gid=0)');
  if (b.csv_url && !/^https:\/\//i.test(b.csv_url)) return fail(400, 'csv_url debe ser https');
  return { json: { ok: true, tenant_ref: String(b.tenant), csv: b.csv || '', csv_url: b.csv_url || '', mode: b.mode === 'sync' ? 'sync' : 'upsert' } };
}), { p: [1, 0] });

wf.add('Request OK?', 'n8n-nodes-base.if', 2.2, ifTrue(`$json.ok === true`), { p: [2, 0] });
wf.add('Respond Error', 'n8n-nodes-base.respondToWebhook', 1.1, {
  respondWith: 'json', responseBody: `={{ JSON.stringify({ ok: false, error: $json.error }) }}`,
  options: { responseCode: `={{ $json.status || 400 }}` },
}, { p: [3, 1] });

wf.add('Resolve Tenant', 'n8n-nodes-base.postgres', 2.5, pgParams(`
SELECT id AS tenant_id, business_name
  FROM tenants
 WHERE active AND (id::text = $1::text OR phone_number_id = $1::text)
 LIMIT 1`, `[$json.tenant_ref]`), { p: [3, 0], credentials: PG_CRED, alwaysOutputData: true });

wf.add('Has CSV URL?', 'n8n-nodes-base.if', 2.2, ifTrue(`!!$('Validate Request').item.json.csv_url`), { p: [4, 0] });
wf.add('Download CSV', 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'GET', url: `={{ $('Validate Request').item.json.csv_url }}`,
  options: { response: { response: { responseFormat: 'text', outputPropertyName: 'data' } }, timeout: 60000, redirect: { redirect: { followRedirects: true } } },
}, { p: [5, -0.5], onError: 'continueRegularOutput', notes: 'Google Sheets compartido por enlace: usa la URL .../export?format=csv&gid=<hoja>. Si la hoja es privada, sustituye este nodo por el nodo Google Sheets con credencial.' });

wf.add('Parse & Validate CSV', 'n8n-nodes-base.code', 2, code(async function () {
  const req = $('Validate Request').first().json;
  const tenant = $('Resolve Tenant').first().json;
  const bad = (status, error) => ({ json: { ok: false, status, error } });
  if (!tenant.tenant_id) return bad(404, 'Aliado no encontrado o inactivo');

  let text = req.csv;
  if (req.csv_url) {
    const d = $input.first().json;
    if (d.error || typeof d.data !== 'string') return bad(502, 'No se pudo descargar el CSV: ' + String((d.error && (d.error.message || d.error)) || 'respuesta vacia'));
    text = d.data;
  }
  text = String(text || '').replace(/^\uFEFF/, '');

  // --- parser CSV (comillas, delimitador , o ;)
  const firstLine = text.split(/\r?\n/)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  if (rows.length < 2) return bad(400, 'El CSV no tiene filas de datos');
  if (rows.length > 5001) return bad(400, 'Maximo 5000 productos por carga');

  const norm = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const ALIAS = { sku: 'sku', codigo: 'sku', referencia: 'sku', name: 'name', nombre: 'name', producto: 'name', description: 'description', descripcion: 'description',
    price_cop: 'price_cop', precio: 'price_cop', precio_cop: 'price_cop', price: 'price_cop', category: 'category', categoria: 'category',
    featured: 'featured', destacado: 'featured', stock_status: 'stock_status', stock: 'stock_status', estado: 'stock_status', disponibilidad: 'stock_status' };
  const header = rows[0].map(norm);
  const cols = header.map((h) => ALIAS[h] || null);
  for (const need of ['sku', 'name', 'price_cop']) if (!cols.includes(need)) return bad(400, `Falta la columna obligatoria "${need}". Columnas: ${header.join(', ')}`);

  const parsePrice = (v) => {
    let s = String(v || '').replace(/[^0-9.,]/g, '');
    if (!s) return NaN;
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
    return Number(s);
  };
  const STOCK = { in_stock: 'in_stock', disponible: 'in_stock', si: 'in_stock', low_stock: 'low_stock', bajo: 'low_stock', pocas_unidades: 'low_stock',
    out_of_stock: 'out_of_stock', agotado: 'out_of_stock', no: 'out_of_stock', discontinued: 'discontinued', descontinuado: 'discontinued' };
  const TRUE = new Set(['1', 'true', 'si', 'x', 'yes', 'y']);

  const map = new Map(); const skipped = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.every((c) => !String(c).trim())) continue;
    const o = {}; const meta = {};
    cells.forEach((v, idx) => { const k = cols[idx]; if (k) o[k] = String(v).trim(); else if (header[idx] && String(v).trim()) meta[header[idx]] = String(v).trim(); });
    const price = parsePrice(o.price_cop);
    if (!o.sku || !o.name || !Number.isFinite(price) || price < 0) { skipped.push({ line: r + 1, reason: 'sku/nombre/precio invalido', sku: o.sku || null }); continue; }
    map.set(o.sku, {
      sku: o.sku, name: o.name, description: o.description || null, price_cop: price, category: o.category || null,
      featured: TRUE.has(norm(o.featured)), stock_status: STOCK[norm(o.stock_status)] || 'in_stock', metadata: meta,
    });
  }
  if (!map.size) return bad(400, 'Ninguna fila valida. Primeras filas omitidas: ' + JSON.stringify(skipped.slice(0, 5)));
  return { json: { ok: true, tenant_id: tenant.tenant_id, business_name: tenant.business_name, mode: req.mode, rows: [...map.values()], skipped: skipped.slice(0, 20), skipped_total: skipped.length } };
}), { p: [6, 0] });

wf.add('Rows Valid?', 'n8n-nodes-base.if', 2.2, ifTrue(`$json.ok === true`), { p: [7, 0] });

wf.add('Upsert Catalog', 'n8n-nodes-base.postgres', 2.5, pgParams(`
WITH input AS (
  SELECT * FROM jsonb_to_recordset($2::jsonb)
    AS r(sku text, name text, description text, price_cop numeric, category text, featured boolean, stock_status text, metadata jsonb)
), up AS (
  INSERT INTO catalog_items (tenant_id, sku, name, description, price_cop, category, featured, stock_status, metadata)
  SELECT $1::uuid, sku, name, description, price_cop, category, COALESCE(featured, false),
         COALESCE(stock_status, 'in_stock'), COALESCE(metadata, '{}'::jsonb)
    FROM input
  ON CONFLICT (tenant_id, sku) DO UPDATE
     SET name = EXCLUDED.name, description = EXCLUDED.description, price_cop = EXCLUDED.price_cop,
         category = EXCLUDED.category, featured = EXCLUDED.featured, stock_status = EXCLUDED.stock_status,
         metadata = EXCLUDED.metadata
  RETURNING (xmax = 0) AS inserted
), gone AS (
  UPDATE catalog_items ci SET stock_status = 'discontinued'
   WHERE ci.tenant_id = $1::uuid AND $3::boolean AND ci.stock_status <> 'discontinued'
     AND ci.sku NOT IN (SELECT sku FROM input)
  RETURNING 1
), ev AS (
  INSERT INTO analytics_events (tenant_id, event_type, payload)
  VALUES ($1::uuid, 'catalog_loaded', jsonb_build_object('rows', jsonb_array_length($2::jsonb), 'mode', CASE WHEN $3::boolean THEN 'sync' ELSE 'upsert' END))
  RETURNING 1
)
SELECT (SELECT count(*) FROM up WHERE inserted)     AS inserted,
       (SELECT count(*) FROM up WHERE NOT inserted) AS updated,
       (SELECT count(*) FROM gone)                  AS discontinued`,
  `[$json.tenant_id, JSON.stringify($json.rows), String($json.mode === 'sync')]`), { p: [8, 0], credentials: PG_CRED });

wf.add('Build Response', 'n8n-nodes-base.code', 2, code(async function () {
  const p = $('Parse & Validate CSV').first().json;
  const r = $input.first().json;
  return { json: { ok: true, tenant_id: p.tenant_id, business_name: p.business_name, mode: p.mode,
    inserted: Number(r.inserted), updated: Number(r.updated), discontinued: Number(r.discontinued),
    skipped_total: p.skipped_total, skipped_sample: p.skipped } };
}), { p: [9, 0] });
wf.add('Respond OK', 'n8n-nodes-base.respondToWebhook', 1.1,
  { respondWith: 'json', responseBody: `={{ JSON.stringify($json) }}`, options: { responseCode: 200 } }, { p: [10, 0] });

wf.chain('Webhook Catalog Load', 'Validate Request', 'Request OK?');
wf.link('Request OK?', 'Resolve Tenant', 0).link('Request OK?', 'Respond Error', 1);
wf.chain('Resolve Tenant', 'Has CSV URL?');
wf.link('Has CSV URL?', 'Download CSV', 0).link('Has CSV URL?', 'Parse & Validate CSV', 1).link('Download CSV', 'Parse & Validate CSV');
wf.chain('Parse & Validate CSV', 'Rows Valid?');
wf.link('Rows Valid?', 'Upsert Catalog', 0).link('Rows Valid?', 'Respond Error', 1);
wf.chain('Upsert Catalog', 'Build Response', 'Respond OK');

module.exports = wf;
