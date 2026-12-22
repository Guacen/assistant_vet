'use strict';
const { Workflow, code, ifTrue, pgParams, PG_CRED } = require('../lib/wf');

// Workflow global de errores: los demas lo referencian en settings.errorWorkflow.
const wf = new Workflow('WA 06 - Error Monitor');

wf.add('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {}, { p: [0, 0] });

wf.add('Format Error', 'n8n-nodes-base.code', 2, code(async function () {
  const e = $json;
  const ex = e.execution || {};
  const err = ex.error || {};
  return { json: {
    workflow_id: String((e.workflow && e.workflow.id) || ''),
    workflow_name: (e.workflow && e.workflow.name) || '',
    execution_id: String(ex.id || ''),
    node_name: ex.lastNodeExecuted || (err.node && err.node.name) || '',
    message: String(err.message || 'error desconocido').slice(0, 2000),
    stack: String(err.stack || '').slice(0, 4000),
    payload: { url: ex.url || null, mode: ex.mode || null },
    alert_text: `ERROR en "${(e.workflow && e.workflow.name) || '?'}" (nodo: ${ex.lastNodeExecuted || '?'}): ${String(err.message || '').slice(0, 300)}${ex.url ? '\n' + ex.url : ''}`,
  } };
}), { p: [1, 0] });

wf.add('Log Error', 'n8n-nodes-base.postgres', 2.5, pgParams(`
INSERT INTO error_logs (workflow_id, workflow_name, execution_id, node_name, message, stack, payload)
VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::jsonb)
RETURNING id AS error_log_id`, `[$json.workflow_id, $json.workflow_name, $json.execution_id, $json.node_name, $json.message, $json.stack, JSON.stringify($json.payload)]`),
{ p: [2, 0], credentials: PG_CRED });

wf.add('Alert Configured?', 'n8n-nodes-base.if', 2.2, ifTrue(`!!$env.ALERT_WEBHOOK_URL`), { p: [3, 0] });
wf.add('Send Alert (placeholder)', 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST', url: `={{ $env.ALERT_WEBHOOK_URL }}`, sendBody: true, specifyBody: 'json',
  jsonBody: `={{ JSON.stringify({ text: $('Format Error').item.json.alert_text, content: $('Format Error').item.json.alert_text }) }}`, options: { timeout: 15000 },
}, { p: [4, 0], onError: 'continueRegularOutput', notes: 'PLACEHOLDER: define ALERT_WEBHOOK_URL (Slack/Discord/Telegram bridge...). Envia "text" (Slack) y "content" (Discord).' });

wf.chain('Error Trigger', 'Format Error', 'Log Error', 'Alert Configured?');
wf.link('Alert Configured?', 'Send Alert (placeholder)', 0);

module.exports = wf;
