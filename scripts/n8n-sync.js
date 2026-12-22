#!/usr/bin/env node
'use strict';
/**
 * n8n-sync — valida y despliega los workflows de /workflows en tu n8n via API REST.
 *
 *   node scripts/n8n-sync.js --dry-run          # solo valida (sin red, no requiere API key)
 *   node scripts/n8n-sync.js --check            # prueba conectividad: GET /api/v1/workflows
 *   node scripts/n8n-sync.js                    # crea/actualiza los 6 workflows (por nombre)
 *   node scripts/n8n-sync.js --activate         # ademas los activa (excepto el sub-workflow 02)
 *   node scripts/n8n-sync.js --only 01_ingest_multimodal
 *
 * Variables (.env o entorno): N8N_API_URL, N8N_API_KEY,
 *   N8N_CRED_ID_REDIS_ACCOUNT, N8N_CRED_ID_POSTGRES_ACCOUNT (opcionales; se intentan descubrir).
 * NUNCA imprime ni guarda la API key.
 *
 * Marcadores en los JSON:
 *   __WORKFLOW_ID:<archivo_sin_extension>__   -> id real del workflow tras crearlo
 *   __CRED_ID:<nombre de credencial>__        -> id de la credencial en n8n
 */
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- args / env
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const ROOT = path.join(__dirname, '..');
const DIR = path.resolve(ROOT, opt('dir', 'workflows'));
const ONLY = opt('only', null);
const NO_ACTIVATE = new Set(['02_agent_tenant_core']); // sub-workflow: se invoca con Execute Workflow
const ACTIVATE_ORDER = ['06_error_monitor', '03_catalog_loader', '01_ingest_multimodal', '04_launch_campaigns', '05_market_intel_reports'];

try { process.loadEnvFile(path.join(ROOT, '.env')); } catch (e) { /* .env opcional */ }
const BASE = (process.env.N8N_API_URL || '').replace(/\/+$/, '');
const KEY = process.env.N8N_API_KEY || '';
const API = `${BASE}/api/v1`;

const log = (...a) => console.log(...a);
const warn = (...a) => console.warn('⚠', ...a);
const die = (msg) => { console.error('✖', msg); process.exit(1); };

// ---------------------------------------------------------------- validacion
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function validate(stem, wf) {
  const errs = [];
  const e = (m) => errs.push(`${stem}: ${m}`);
  if (typeof wf.name !== 'string' || !wf.name) e('falta "name"');
  if (!Array.isArray(wf.nodes) || !wf.nodes.length) { e('sin nodos'); return errs; }
  if (!wf.connections || typeof wf.connections !== 'object') e('falta "connections"');
  if (!wf.settings || typeof wf.settings !== 'object') e('falta "settings"');
  const names = new Set(); const ids = new Set();
  for (const n of wf.nodes) {
    for (const k of ['id', 'name', 'type', 'typeVersion', 'position', 'parameters']) if (n[k] === undefined) e(`nodo "${n.name || '?'}" sin "${k}"`);
    if (names.has(n.name)) e(`nombre de nodo duplicado: ${n.name}`); names.add(n.name);
    if (ids.has(n.id)) e(`id de nodo duplicado: ${n.id}`); ids.add(n.id);
    if (!Array.isArray(n.position) || n.position.length !== 2) e(`posicion invalida en "${n.name}"`);
    if (n.type === 'n8n-nodes-base.code') {
      try { new AsyncFunction('$input', '$json', '$', '$env', '$node', '$items', n.parameters.jsCode); } catch (x) { e(`error de sintaxis JS en Code "${n.name}": ${x.message}`); }
    }
    // balance de expresiones {{ }}
    const walk = (v) => {
      if (typeof v === 'string' && v.startsWith('=')) {
        const o = (v.match(/\{\{/g) || []).length; const c = (v.match(/\}\}/g) || []).length;
        if (o !== c) e(`expresion desbalanceada en "${n.name}": ${v.slice(0, 80)}`);
      } else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(n.parameters);
  }
  for (const [from, c] of Object.entries(wf.connections || {})) {
    if (!names.has(from)) e(`conexion desde nodo inexistente: ${from}`);
    for (const outs of c.main || []) for (const t of outs) if (!names.has(t.node)) e(`conexion hacia nodo inexistente: ${t.node}`);
  }
  // accesibilidad desde algun trigger
  const triggers = wf.nodes.filter((n) => /trigger$/i.test(n.type) || n.type === 'n8n-nodes-base.webhook');
  if (!triggers.length) e('sin nodo trigger/webhook');
  const seen = new Set(triggers.map((t) => t.name)); const q = [...seen];
  while (q.length) {
    const cur = q.pop();
    for (const outs of (wf.connections[cur] && wf.connections[cur].main) || []) for (const t of outs) if (!seen.has(t.node)) { seen.add(t.node); q.push(t.node); }
  }
  for (const n of wf.nodes) if (!seen.has(n.name)) e(`nodo inalcanzable desde un trigger: "${n.name}"`);
  return errs;
}

// ---------------------------------------------------------------- carga
function load() {
  if (!fs.existsSync(DIR)) die(`No existe ${DIR}`);
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
  const out = [];
  for (const f of files) {
    const stem = f.replace(/\.json$/, '');
    if (ONLY && stem !== ONLY) continue;
    let wf;
    try { wf = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (x) { die(`${f}: JSON invalido (${x.message})`); }
    out.push({ stem, wf });
  }
  if (!out.length) die('No hay workflows para procesar');
  return out;
}

// ---------------------------------------------------------------- render
function render(wf, { wfIds, credIds }, final) {
  const clone = JSON.parse(JSON.stringify(wf));
  const unresolved = new Set();
  for (const n of clone.nodes) {
    if (n.credentials) {
      for (const [type, c] of Object.entries(n.credentials)) {
        const m = /^__CRED_ID:(.+)__$/.exec(c.id || '');
        if (!m) continue;
        const id = credIds[m[1]];
        if (id) c.id = id; else { delete n.credentials[type]; unresolved.add(m[1]); }
      }
      if (!Object.keys(n.credentials).length) delete n.credentials;
    }
  }
  let s = JSON.stringify(clone);
  s = s.replace(/__WORKFLOW_ID:([a-z0-9_]+)__/g, (_, stem) => {
    if (wfIds[stem]) return wfIds[stem];
    if (final) unresolved.add(`workflow:${stem}`);
    return '';
  });
  const out = JSON.parse(s);
  if (out.settings && out.settings.errorWorkflow === '') delete out.settings.errorWorkflow;
  // La API publica solo acepta estos campos
  return { body: { name: out.name, nodes: out.nodes, connections: out.connections, settings: out.settings }, unresolved };
}

// ---------------------------------------------------------------- HTTP
async function api(method, p, body) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { 'X-N8N-API-KEY': KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text.slice(0, 300) }; }
  if (!res.ok) { const err = new Error(`${method} ${p} -> HTTP ${res.status}: ${json.message || json.raw || text.slice(0, 300)}`); err.status = res.status; throw err; }
  return json;
}

async function listWorkflows() {
  const all = []; let cursor = '';
  do {
    const r = await api('GET', `/workflows?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    all.push(...(r.data || [])); cursor = r.nextCursor || '';
  } while (cursor);
  return all;
}

// ---------------------------------------------------------------- main
(async () => {
  const items = load();
  let bad = [];
  for (const { stem, wf } of items) bad = bad.concat(validate(stem, wf));
  if (bad.length) { bad.forEach((m) => console.error('✖', m)); die(`${bad.length} problema(s) de validacion`); }
  log(`✔ Validacion OK: ${items.length} workflow(s), ${items.reduce((a, i) => a + i.wf.nodes.length, 0)} nodos`);
  if (flag('dry-run')) {
    const need = new Set();
    for (const { wf } of items) JSON.stringify(wf).replace(/__CRED_ID:([^_][^"]*?)__/g, (_, n) => need.add(n));
    log(`  Credenciales referenciadas: ${[...need].join(', ') || '-'}`);
    return;
  }

  if (!BASE || !KEY) die('Faltan N8N_API_URL y/o N8N_API_KEY (defínelos en .env o en el entorno). Usa --dry-run para validar sin red.');
  let existing;
  try { existing = await listWorkflows(); } catch (x) { die(`Sin conexion con n8n: ${x.message}`); }
  log(`✔ Conectado a ${BASE} — ${existing.length} workflow(s) existentes`);
  if (flag('check')) return;

  // IDs de credenciales: env -> descubrimiento en workflows existentes
  const credIds = {};
  const needed = new Set();
  for (const { wf } of items) JSON.stringify(wf).replace(/__CRED_ID:([^"]+?)__/g, (_, n) => needed.add(n));
  const discovered = {};
  for (const w of existing) for (const n of w.nodes || []) for (const c of Object.values(n.credentials || {})) if (c && c.id && c.name) discovered[c.name] = c.id;
  for (const name of needed) {
    const envKey = `N8N_CRED_ID_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    const id = process.env[envKey] || discovered[name];
    if (id) credIds[name] = id; else warn(`Credencial "${name}" sin ID (define ${envKey}). Los nodos quedaran sin credencial: asignala en la UI.`);
  }

  const byName = new Map(existing.map((w) => [w.name, w.id]));
  const wfIds = {};
  for (const { stem, wf } of items) if (byName.has(wf.name)) wfIds[stem] = byName.get(wf.name);
  // Para referencias a workflows no incluidos en --only
  if (ONLY) for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
    const stem = f.replace(/\.json$/, ''); if (wfIds[stem]) continue;
    const n = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')).name; if (byName.has(n)) wfIds[stem] = byName.get(n);
  }

  // Pasada 1: crear los que no existen
  for (const { stem, wf } of items) {
    if (wfIds[stem]) continue;
    const { body } = render(wf, { wfIds, credIds }, false);
    try { const r = await api('POST', '/workflows', body); wfIds[stem] = r.id; log(`＋ creado   ${wf.name}  (${r.id})`); }
    catch (x) { die(`No se pudo crear "${wf.name}": ${x.message}`); }
  }
  // Pasada 2: actualizar todos con IDs resueltos
  const unresolvedAll = new Set();
  for (const { stem, wf } of items) {
    const { body, unresolved } = render(wf, { wfIds, credIds }, true);
    unresolved.forEach((u) => unresolvedAll.add(u));
    try { await api('PUT', `/workflows/${wfIds[stem]}`, body); log(`↻ publicado ${wf.name}  (${wfIds[stem]})`); }
    catch (x) { die(`No se pudo actualizar "${wf.name}": ${x.message}`); }
  }
  if (unresolvedAll.size) warn(`Sin resolver: ${[...unresolvedAll].join(', ')}`);

  if (flag('activate')) {
    for (const stem of ACTIVATE_ORDER) {
      if (!wfIds[stem] || NO_ACTIVATE.has(stem) || !items.some((i) => i.stem === stem)) continue;
      try { await api('POST', `/workflows/${wfIds[stem]}/activate`, {}); log(`▶ activado  ${stem}`); }
      catch (x) { warn(`No se pudo activar ${stem}: ${x.message}`); }
    }
  }

  log('\nProduction URLs (workflow activo):');
  log(`  Meta webhook (callback URL): ${BASE}/webhook/whatsapp-webhook`);
  log(`  Carga de catalogos:          ${BASE}/webhook/catalog-load`);
  log('IDs:'); for (const [k, v] of Object.entries(wfIds)) log(`  ${k}: ${v}`);
})().catch((x) => die(x.message));
