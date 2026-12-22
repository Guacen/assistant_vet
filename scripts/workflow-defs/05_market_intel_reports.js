'use strict';
const { Workflow, code, pgParams, llmChat, PG_CRED } = require('../lib/wf');

const wf = new Workflow('WA 05 - Market Intel Reports', { errorWorkflow: '__WORKFLOW_ID:06_error_monitor__' });

wf.add('Weekly Monday 7am', 'n8n-nodes-base.scheduleTrigger', 1.2,
  { rule: { interval: [{ field: 'cronExpression', expression: '0 7 * * 1' }] } }, { p: [0, 0], notes: 'Lunes 7:00 (zona horaria del workflow: America/Bogota).' });
wf.add('Manual Trigger', 'n8n-nodes-base.manualTrigger', 1, {}, { p: [0, 1] });

wf.add('List Active Tenants', 'n8n-nodes-base.postgres', 2.5, pgParams(`
SELECT id, business_name, priority_rank FROM tenants WHERE active ORDER BY priority_rank, business_name`),
  { p: [1, 0], credentials: PG_CRED });

wf.add('Aggregate Metrics (per tenant)', 'n8n-nodes-base.postgres', 2.5, pgParams(`
SELECT jsonb_build_object(
  'top_items', (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM (
      SELECT ci.sku, ci.name, count(*) AS consultas
        FROM analytics_events ae
        JOIN catalog_items ci ON ci.id = ae.item_id AND ci.tenant_id = ae.tenant_id
       WHERE ae.tenant_id = $1::uuid AND ae.event_type = 'catalog_item_returned' AND ae.created_at >= now() - interval '7 days'
       GROUP BY ci.sku, ci.name ORDER BY consultas DESC LIMIT 10) x),
  'top_queries', (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM (
      SELECT lower(payload->>'query') AS consulta, count(*) AS veces
        FROM analytics_events
       WHERE tenant_id = $1::uuid AND event_type = 'catalog_search' AND created_at >= now() - interval '7 days'
         AND COALESCE(payload->>'query', '') <> ''
       GROUP BY 1 ORDER BY veces DESC LIMIT 10) x),
  'zero_result_queries', (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM (
      SELECT lower(payload->>'query') AS consulta, count(*) AS veces
        FROM analytics_events
       WHERE tenant_id = $1::uuid AND event_type = 'catalog_search' AND created_at >= now() - interval '7 days'
         AND (payload->>'results')::int = 0
       GROUP BY 1 ORDER BY veces DESC LIMIT 10) x),
  'segments', (SELECT COALESCE(jsonb_object_agg(segment, n), '{}'::jsonb) FROM (
      SELECT segment, count(*) AS n FROM contacts WHERE tenant_id = $1::uuid GROUP BY segment) s),
  'messages_7d', (SELECT jsonb_build_object(
      'inbound', count(*) FILTER (WHERE role = 'user'),
      'outbound', count(*) FILTER (WHERE role = 'assistant'),
      'audio', count(*) FILTER (WHERE role = 'user' AND message_type = 'audio'),
      'image', count(*) FILTER (WHERE role = 'user' AND message_type = 'image'),
      'active_contacts', count(DISTINCT contact_id))
      FROM conversations WHERE tenant_id = $1::uuid AND created_at >= now() - interval '7 days'),
  'new_contacts_7d', (SELECT count(*) FROM contacts WHERE tenant_id = $1::uuid AND created_at >= now() - interval '7 days'),
  'campaigns_7d', (SELECT COALESCE(jsonb_agg(jsonb_build_object('template', template_name, 'status', status, 'sent', sent_count, 'failed', failed_count)), '[]'::jsonb)
      FROM campaigns WHERE tenant_id = $1::uuid AND created_at >= now() - interval '7 days')
) AS metrics`, `[$json.id]`), { p: [2, 0], credentials: PG_CRED, notes: 'Todas las subconsultas filtran por tenant_id.' });

wf.add('Build Summary Prompt', 'n8n-nodes-base.code', 2, code(async function () {
  const tenant = $('List Active Tenants').item.json;
  let metrics = $json.metrics; if (typeof metrics === 'string') metrics = JSON.parse(metrics);
  const provider = $env.LLM_PROVIDER || 'openai';
  const model = $env.LLM_MODEL || (provider === 'groq' ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini');
  const prompt = `Eres analista comercial. Con estas metricas de los ultimos 7 dias de "${tenant.business_name}" (WhatsApp), escribe un resumen ejecutivo en espanol (max 180 palabras) con: 1) lo mas consultado, 2) segmentos de clientes, 3) preguntas frecuentes y consultas sin resultado (oportunidades de catalogo), 4) 2-3 acciones recomendadas.\n\n${JSON.stringify(metrics)}`;
  return { json: { tenant_id: tenant.id, business_name: tenant.business_name, metrics,
    summary_request: { model, temperature: 0.3, max_tokens: 500, messages: [{ role: 'user', content: prompt }] } } };
}), { p: [3, 0] });

wf.add('LLM: Executive Summary', 'n8n-nodes-base.httpRequest', 4.2, llmChat('$json.summary_request'),
  { p: [4, 0], onError: 'continueRegularOutput', notes: 'PLACEHOLDER LLM: OPENAI_API_KEY / GROQ_API_KEY.' });

wf.add('Assemble Report', 'n8n-nodes-base.code', 2, code(async function () {
  const base = $('Build Summary Prompt').item.json;
  const s = $json.choices && $json.choices[0] && $json.choices[0].message && $json.choices[0].message.content;
  const summary = (s || '').trim() || '(No se pudo generar el resumen con el LLM; revisa las metricas adjuntas.)';
  const week = new Date().toISOString().slice(0, 10);
  return { json: { tenant_id: base.tenant_id, business_name: base.business_name, week_of: week, metrics: base.metrics, summary,
    report_text: `Reporte semanal - ${base.business_name} (${week})\n\n${summary}` } };
}), { p: [5, 0] });

wf.add('Store Report', 'n8n-nodes-base.postgres', 2.5, pgParams(`
INSERT INTO analytics_events (tenant_id, event_type, payload)
VALUES ($1::uuid, 'weekly_report', jsonb_build_object('week_of', $2::text, 'summary', $3::text, 'metrics', $4::jsonb))
RETURNING id AS report_event_id`, `[$json.tenant_id, $json.week_of, $json.summary, JSON.stringify($json.metrics)]`),
{ p: [6, 0], credentials: PG_CRED });

wf.add('Notify Admin (placeholder)', 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST', url: `={{ $env.ALERT_WEBHOOK_URL }}`, sendBody: true, specifyBody: 'json',
  jsonBody: `={{ JSON.stringify({ text: $('Assemble Report').item.json.report_text, content: $('Assemble Report').item.json.report_text }) }}`, options: {},
}, { p: [7, 0], disabled: true, onError: 'continueRegularOutput', notes: 'DESACTIVADO. Activalo cuando definas ALERT_WEBHOOK_URL (Slack/Discord) o reemplazalo por envio de plantilla WhatsApp / correo.' });

wf.link('Weekly Monday 7am', 'List Active Tenants').link('Manual Trigger', 'List Active Tenants');
wf.chain('List Active Tenants', 'Aggregate Metrics (per tenant)', 'Build Summary Prompt', 'LLM: Executive Summary', 'Assemble Report', 'Store Report', 'Notify Admin (placeholder)');

module.exports = wf;
