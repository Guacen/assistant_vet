'use strict';
const { Workflow, code, ifTrue, pgParams, waSend, PG_CRED } = require('../lib/wf');

const wf = new Workflow('WA 04 - Launch Campaigns', { errorWorkflow: '__WORKFLOW_ID:06_error_monitor__' });

wf.add('Every 5 Minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'minutes', minutesInterval: 5 }] } }, { p: [0, 0] });
wf.add('Manual Trigger', 'n8n-nodes-base.manualTrigger', 1, {}, { p: [0, 1] });

wf.add('Claim Due Campaign', 'n8n-nodes-base.postgres', 2.5, pgParams(`
-- Toma UNA campana vencida (aliados con mejor priority_rank primero) y la marca 'sending' de forma atomica.
UPDATE campaigns SET status = 'sending', started_at = now()
 WHERE id = (
   SELECT c.id
     FROM campaigns c
     JOIN tenants t ON t.id = c.tenant_id AND t.active
    WHERE c.status = 'scheduled' AND c.scheduled_at <= now()
    ORDER BY t.priority_rank, c.scheduled_at
    LIMIT 1
    FOR UPDATE OF c SKIP LOCKED)
RETURNING id AS campaign_id, tenant_id, template_name, template_language, template_params, target_segment`),
{ p: [1, 0], credentials: PG_CRED, notes: 'Sin campanas vencidas no devuelve filas y el flujo termina.' });

wf.add('Load Recipients', 'n8n-nodes-base.postgres', 2.5, pgParams(`
SELECT (SELECT phone_number_id FROM tenants WHERE id = $1::uuid) AS phone_number_id,
       COALESCE(json_agg(json_build_object('wa_id', c.wa_id, 'name', c.name)), '[]'::json) AS recipients
  FROM contacts c
 WHERE c.tenant_id = $1::uuid
   AND NOT c.opted_out
   AND ($2::text = 'all' OR c.segment = $2::text)`, `[$json.tenant_id, $json.target_segment]`),
{ p: [2, 0], credentials: PG_CRED, notes: 'Filtra por tenant_id, target_segment y excluye opted_out.' });

wf.add('Has Recipients?', 'n8n-nodes-base.if', 2.2, ifTrue(`(typeof $json.recipients === 'string' ? JSON.parse($json.recipients) : $json.recipients).length > 0`), { p: [3, 0] });

wf.add('Build Template Messages', 'n8n-nodes-base.code', 2, code(async function () {
  const c = $('Claim Due Campaign').first().json;
  let rec = $json.recipients; if (typeof rec === 'string') rec = JSON.parse(rec);
  let params = c.template_params; if (typeof params === 'string') params = JSON.parse(params);
  params = Array.isArray(params) ? params : [];
  return rec.map((r) => {
    const name = (r.name || 'cliente').trim() || 'cliente';
    const components = params.length
      ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p).replace(/\{\{\s*name\s*\}\}/g, name) })) }]
      : [];
    return { json: {
      phone_number_id: $json.phone_number_id,
      payload: { messaging_product: 'whatsapp', to: r.wa_id, type: 'template',
        template: { name: c.template_name, language: { code: c.template_language || 'es' }, ...(components.length ? { components } : {}) } },
    } };
  });
}), { p: [4, -0.5] });

wf.add('Send Template (rate limited)', 'n8n-nodes-base.httpRequest', 4.2, {
  ...waSend(`$json.phone_number_id`, `$json.payload`),
  options: { timeout: 30000, batching: { batch: { batchSize: 10, batchInterval: 2000 } } },
}, { p: [5, -0.5], onError: 'continueRegularOutput',
  notes: 'Rate limiting: 10 mensajes por lote y 2 s de pausa entre lotes (ajusta batchSize/batchInterval). PLACEHOLDER META: META_ACCESS_TOKEN + plantilla aprobada.' });

wf.add('Summarize Results', 'n8n-nodes-base.code', 2, code(async function () {
  const c = $('Claim Due Campaign').first().json;
  const load = $('Load Recipients').first().json;
  let rec = load.recipients; if (typeof rec === 'string') rec = JSON.parse(rec);
  const total = rec.length;
  const results = total ? $input.all().map((i) => i.json) : [];
  const ok = results.filter((r) => r.messages && r.messages[0] && r.messages[0].id).length;
  const failed = total - ok;
  const firstErr = results.find((r) => r.error);
  const errText = firstErr ? String(firstErr.error.message || firstErr.error).slice(0, 500) : '';
  return { json: { campaign_id: c.campaign_id, tenant_id: c.tenant_id, total, sent: ok, failed,
    status: total > 0 && ok === 0 ? 'failed' : 'sent', last_error: errText } };
}), { p: [6, 0] });

wf.add('Finalize Campaign', 'n8n-nodes-base.postgres', 2.5, pgParams(`
WITH c AS (
  UPDATE campaigns
     SET status = $3::text, sent_count = $4::int, failed_count = $5::int, finished_at = now(), last_error = NULLIF($6::text, '')
   WHERE id = $1::uuid AND tenant_id = $2::uuid
  RETURNING id
)
INSERT INTO analytics_events (tenant_id, event_type, payload)
SELECT $2::uuid, 'campaign_completed', jsonb_build_object('campaign_id', $1::text, 'sent', $4::int, 'failed', $5::int, 'status', $3::text)
  FROM c`, `[$json.campaign_id, $json.tenant_id, $json.status, $json.sent, $json.failed, $json.last_error]`),
{ p: [7, 0], credentials: PG_CRED });

wf.link('Every 5 Minutes', 'Claim Due Campaign').link('Manual Trigger', 'Claim Due Campaign');
wf.chain('Claim Due Campaign', 'Load Recipients', 'Has Recipients?');
wf.link('Has Recipients?', 'Build Template Messages', 0).link('Has Recipients?', 'Summarize Results', 1);
wf.chain('Build Template Messages', 'Send Template (rate limited)', 'Summarize Results', 'Finalize Campaign');

module.exports = wf;
