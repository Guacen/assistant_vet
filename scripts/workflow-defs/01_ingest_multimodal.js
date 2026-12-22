'use strict';
const { Workflow, code, ifTrue, switchByField, pgParams, llmChat, E, PG_CRED, REDIS_CRED } = require('../lib/wf');

const wf = new Workflow('WA 01 - Ingest Multimodal', { errorWorkflow: '__WORKFLOW_ID:06_error_monitor__' });
const PATH = 'whatsapp-webhook';

// ===================== GET: verificacion de Meta =====================
wf.add('Webhook GET Verify', 'n8n-nodes-base.webhook', 2, { httpMethod: 'GET', path: PATH, responseMode: 'responseNode', options: {} }, { p: [0, 0], webhookId: true });
wf.add('Verify Token OK?', 'n8n-nodes-base.if', 2.2,
  ifTrue(`$json.query['hub.mode'] === 'subscribe' && !!$env.META_VERIFY_TOKEN && $json.query['hub.verify_token'] === $env.META_VERIFY_TOKEN`), { p: [1, 0] });
wf.add('Respond Challenge', 'n8n-nodes-base.respondToWebhook', 1.1,
  { respondWith: 'text', responseBody: `={{ $json.query['hub.challenge'] }}`, options: { responseCode: 200 } }, { p: [2, -0.5] });
wf.add('Respond 403', 'n8n-nodes-base.respondToWebhook', 1.1,
  { respondWith: 'text', responseBody: 'Forbidden', options: { responseCode: 403 } }, { p: [2, 0.5] });
wf.link('Webhook GET Verify', 'Verify Token OK?').link('Verify Token OK?', 'Respond Challenge', 0).link('Verify Token OK?', 'Respond 403', 1);

// ===================== POST: mensajes entrantes =====================
wf.add('Webhook POST Messages', 'n8n-nodes-base.webhook', 2,
  { httpMethod: 'POST', path: PATH, responseMode: 'onReceived', options: { rawBody: true } }, { p: [0, 3], webhookId: true });

wf.add('Verify Signature & Parse', 'n8n-nodes-base.code', 2, code(async function () {
  // Canal Meta: valida x-hub-signature-256 (HMAC-SHA256 con META_APP_SECRET) y aplana los mensajes.
  // Canal Twilio (sandbox de pruebas): application/x-www-form-urlencoded con AccountSid/From/Body/MediaUrl0...;
  //   valida X-Twilio-Signature (HMAC-SHA1 con TWILIO_AUTH_TOKEN) y lo normaliza al mismo formato interno.
  // En desarrollo (DEV_SKIP_SIGNATURE=true) se omite la firma de ambos canales.
  // Requiere en n8n: NODE_FUNCTION_ALLOW_BUILTIN=crypto y N8N_BLOCK_ENV_ACCESS_IN_NODE=false
  const dev = $env.DEV_SKIP_SIGNATURE === 'true';
  const metaSecret = $env.META_APP_SECRET || '';
  const out = [];
  const items = $input.all();
  const parseForm = (s) => {
    const dec = (x) => { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch (e) { return x; } };
    const o = {};
    for (const pair of String(s || '').split('&')) {
      if (!pair) continue;
      const k = pair.indexOf('=');
      o[dec(k < 0 ? pair : pair.slice(0, k))] = k < 0 ? '' : dec(pair.slice(k + 1));
    }
    return o;
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const headers = item.json.headers || {};
    let body = item.json.body;
    let raw = null;
    const hasBody = body && typeof body === 'object' && Object.keys(body).length > 0;

    // ---------- Canal Twilio ----------
    let form = null;
    if (String(headers['content-type'] || '').toLowerCase().includes('application/x-www-form-urlencoded')) {
      if (hasBody) form = body;
      else {
        try { raw = await this.helpers.getBinaryDataBuffer(i, 'data'); } catch (e) { raw = null; }
        if (raw) form = parseForm(raw.toString('utf8'));
      }
    }
    if (form && typeof form.AccountSid === 'string' && String(form.From || '').startsWith('whatsapp:') && (form.MessageSid || form.SmsMessageSid)) {
      const sid = $env.TWILIO_ACCOUNT_SID || '';
      const token = $env.TWILIO_AUTH_TOKEN || '';
      if (!sid || (!dev && !token)) continue; // canal Twilio no configurado -> descartar
      if (form.AccountSid !== sid) continue; // cuenta distinta a la configurada -> descartar
      if (!dev) {
        const crypto = require('crypto');
        const url = $env.TWILIO_WEBHOOK_URL || item.json.webhookUrl || `https://${headers['x-forwarded-host'] || headers.host}/webhook/whatsapp-webhook`;
        let data = url;
        for (const k of Object.keys(form).sort()) {
          for (const v of [].concat(form[k]).map(String).sort()) data += k + v;
        }
        const expected = crypto.createHmac('sha1', token).update(data, 'utf8').digest('base64');
        const a = Buffer.from(String(headers['x-twilio-signature'] || ''));
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) continue; // firma invalida -> descartar
      }
      // tenant: SOLO del numero destino (To) ya autenticado por la firma; nunca del texto del usuario
      const toNum = String(form.To || '').replace(/^whatsapp:/, '');
      const waId = String(form.WaId || String(form.From).replace(/^whatsapp:/, '')).replace(/\D/g, '');
      const tw = {
        channel: 'twilio',
        phone_number_id: `twilio:${toNum}`,
        wa_id: waId,
        contact_name: form.ProfileName || '',
        wamid: String(form.MessageSid || form.SmsMessageSid),
        ts: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: '',
        media_id: '',
        media_url: '',
        mime: '',
        caption: '',
        dev_url: '',
      };
      if (!waId) continue;
      const numMedia = parseInt(form.NumMedia || '0', 10) || 0;
      const mediaMime = String(form.MediaContentType0 || '').split(';')[0].toLowerCase();
      const bodyText = String(form.Body || '');
      if (numMedia > 0 && form.MediaUrl0) {
        if (mediaMime.startsWith('audio/')) {
          tw.type = 'audio'; tw.media_url = form.MediaUrl0; tw.mime = mediaMime;
        } else if (mediaMime.startsWith('image/')) {
          tw.type = 'image'; tw.media_url = form.MediaUrl0; tw.mime = mediaMime; tw.caption = bodyText;
        } else {
          tw.text = `[El cliente envio un archivo tipo "${mediaMime || 'desconocido'}" que aun no se procesa] ${bodyText}`.trim();
        }
      } else if (form.Latitude && form.Longitude) {
        tw.text = `[El cliente compartio una ubicacion: ${form.Latitude}, ${form.Longitude}] ${bodyText}`.trim();
      } else {
        tw.text = bodyText || String(form.ButtonText || '');
        if (!tw.text.trim()) continue; // mensaje vacio
      }
      out.push({ json: tw });
      continue;
    }

    // ---------- Canal Meta Cloud API ----------
    if (!dev && !metaSecret) {
      throw new Error('META_APP_SECRET no esta configurado en n8n (o usa DEV_SKIP_SIGNATURE=true solo en pruebas).');
    }
    if (!raw && (!dev || !hasBody)) {
      try { raw = await this.helpers.getBinaryDataBuffer(i, 'data'); } catch (e) { raw = null; }
    }
    if (!dev) {
      const crypto = require('crypto');
      const header = String(headers['x-hub-signature-256'] || '');
      if (!raw) continue; // sin cuerpo crudo no se puede validar -> se descarta
      const expected = 'sha256=' + crypto.createHmac('sha256', metaSecret).update(raw).digest('hex');
      const a = Buffer.from(header);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) continue; // firma invalida -> descartar
    }
    if (!hasBody) {
      try { body = JSON.parse(raw.toString('utf8')); } catch (e) { continue; }
    }
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        if (!Array.isArray(v.messages)) continue; // ignora statuses (entregado/leido)
        const phoneNumberId = v.metadata && v.metadata.phone_number_id;
        for (const m of v.messages) {
          const contact = (v.contacts || []).find((c) => c.wa_id === m.from) || {};
          const base = {
            channel: 'meta',
            phone_number_id: String(phoneNumberId || ''),
            wa_id: m.from,
            contact_name: (contact.profile && contact.profile.name) || '',
            wamid: m.id,
            ts: m.timestamp,
            type: 'text',
            text: '',
            media_id: '',
            media_url: '',
            mime: '',
            caption: '',
            dev_url: '',
          };
          if (m.type === 'text') base.text = (m.text && m.text.body) || '';
          else if (m.type === 'audio') {
            base.type = 'audio'; base.media_id = m.audio.id; base.mime = m.audio.mime_type || 'audio/ogg';
            if (dev) base.dev_url = m.audio.dev_url || '';
          } else if (m.type === 'image') {
            base.type = 'image'; base.media_id = m.image.id; base.mime = m.image.mime_type || 'image/jpeg';
            base.caption = m.image.caption || '';
            if (dev) base.dev_url = m.image.dev_url || '';
          } else if (m.type === 'interactive') {
            const r = m.interactive || {};
            base.text = (r.button_reply && r.button_reply.title) || (r.list_reply && r.list_reply.title) || '';
          } else if (m.type === 'button') base.text = (m.button && m.button.text) || '';
          else base.text = `[El cliente envio un mensaje tipo "${m.type}" que aun no se procesa]`;
          out.push({ json: base });
        }
      }
    }
  }
  return out;
}), { p: [1, 3], notes: 'Detecta canal: Meta (x-hub-signature-256, JSON) o Twilio sandbox (X-Twilio-Signature, form-urlencoded) y normaliza al formato interno. Requiere NODE_FUNCTION_ALLOW_BUILTIN=crypto.' });

wf.add('Resolve Tenant & Dedup', 'n8n-nodes-base.postgres', 2.5, pgParams(`
-- Identifica al aliado por phone_number_id y descarta reintentos de Meta (mismo wamid).
INSERT INTO processed_messages (wamid, tenant_id)
SELECT $1::text, t.id
  FROM tenants t
 WHERE t.phone_number_id = $2::text AND t.active
ON CONFLICT (wamid) DO NOTHING
RETURNING wamid, tenant_id`, `[$json.wamid, $json.phone_number_id]`),
{ p: [2, 3], credentials: PG_CRED, notes: 'Si el aliado no existe/esta inactivo o el mensaje ya se proceso, no devuelve filas y el flujo termina.' });

wf.add('Attach Tenant', 'n8n-nodes-base.code', 2, code(async function () {
  const parsed = $('Verify Signature & Parse').all().map((i) => i.json);
  return $input.all().map((it) => {
    const msg = parsed.find((m) => m.wamid === it.json.wamid) || {};
    return { json: { ...msg, tenant_id: it.json.tenant_id } };
  });
}), { p: [3, 3] });

wf.add('Route by Type', 'n8n-nodes-base.switch', 3.2, switchByField('$json.type', ['text', 'audio', 'image']), { p: [4, 3] });

// ---- Audio: descarga -> transcripcion
const fetchMedia = (kind) => code(async function () {
  const m = $input.item.json;
  const dev = $env.DEV_SKIP_SIGNATURE === 'true';
  const ver = $env.META_GRAPH_VERSION || 'v21.0';
  let url; let headers = {}; let auth = null;
  if (dev && m.dev_url) {
    url = m.dev_url;
  } else if (m.channel === 'twilio') {
    // Solo se envian credenciales a hosts de Twilio (evita filtrar el token a una URL arbitraria)
    if (!/^https:\/\/([a-z0-9-]+\.)*twilio\.com\//i.test(m.media_url || '')) throw new Error('URL de media Twilio no valida');
    url = m.media_url;
    auth = { username: $env.TWILIO_ACCOUNT_SID, password: $env.TWILIO_AUTH_TOKEN };
  } else {
    const auth = { Authorization: `Bearer ${$env.META_ACCESS_TOKEN}` };
    const meta = await this.helpers.httpRequest({ method: 'GET', url: `https://graph.facebook.com/${ver}/${m.media_id}`, headers: auth, json: true });
    url = meta.url; headers = auth;
  }
  const req = { method: 'GET', url, headers, encoding: 'arraybuffer', json: false };
  if (auth) req.auth = auth;
  const res = await this.helpers.httpRequest(req);
  const buf = Buffer.from(res);
  const mime = String(m.mime || '').split(';')[0] || '__DEFAULT_MIME__';
  const ext = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/amr': 'amr', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime] || '__DEFAULT_EXT__';
  if ('__KIND__' === 'audio') {
    const bin = await this.helpers.prepareBinaryData(buf, `audio.${ext}`, mime);
    return { json: { ...m }, binary: { data: bin } };
  }
  const visionModel = $env.LLM_VISION_MODEL || (($env.LLM_PROVIDER || 'openai') === 'groq' ? 'meta-llama/llama-4-scout-17b-16e-instruct' : 'gpt-4o-mini');
  return {
    json: {
      ...m,
      vision_request: {
        model: visionModel,
        max_tokens: 350,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe en espanol, en 2-3 frases, lo que se ve en esta imagen enviada por un cliente por WhatsApp (producto, texto visible, estado, marca). Se objetivo y no inventes.' },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${buf.toString('base64')}` } },
          ],
        }],
      },
    },
  };
}, 'runOnceForEachItem');
// Sustituye marcadores del cuerpo de la funcion segun el tipo de medio.
const withKind = (c, kind) => ({
  ...c,
  jsCode: c.jsCode
    .replace(/'__KIND__'/g, `'${kind}'`)
    .replace(/__DEFAULT_MIME__/g, kind === 'audio' ? 'audio/ogg' : 'image/jpeg')
    .replace(/__DEFAULT_EXT__/g, kind === 'audio' ? 'ogg' : 'jpg'),
});

wf.add('Fetch Audio', 'n8n-nodes-base.code', 2, withKind(fetchMedia('audio'), 'audio'), { p: [5, 2], notes: 'Descarga el audio: Meta Graph API (media_id -> url -> binario) o Twilio (media_url con Basic Auth).' });
wf.add('Transcribe Audio (LLM/STT)', 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST',
  url: `={{ ${E.base} }}/audio/transcriptions`,
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Authorization', value: `=Bearer {{ ${E.key} }}` }] },
  sendBody: true,
  contentType: 'multipart-form-data',
  bodyParameters: {
    parameters: [
      { parameterType: 'formBinaryData', name: 'file', inputDataFieldName: 'data' },
      { name: 'model', value: `={{ ${E.sttModel} }}` },
      { name: 'language', value: 'es' },
    ],
  },
  options: { timeout: 60000 },
}, { p: [6, 2], onError: 'continueRegularOutput', notes: 'PLACEHOLDER LLM: usa OPENAI_API_KEY o GROQ_API_KEY segun LLM_PROVIDER.' });
wf.link('Fetch Audio', 'Transcribe Audio (LLM/STT)');

// ---- Imagen: descarga -> descripcion (vision)
wf.add('Fetch Image', 'n8n-nodes-base.code', 2, withKind(fetchMedia('image'), 'image'), { p: [5, 4], notes: 'Descarga la imagen (Meta o Twilio) y arma la peticion de vision.' });
wf.add('Describe Image (LLM Vision)', 'n8n-nodes-base.httpRequest', 4.2, llmChat('$json.vision_request'),
  { p: [6, 4], onError: 'continueRegularOutput', notes: 'PLACEHOLDER LLM: modelo de vision en LLM_VISION_MODEL.' });
wf.link('Fetch Image', 'Describe Image (LLM Vision)');

// ---- Normalizacion
wf.add('Normalize Message', 'n8n-nodes-base.code', 2, code(async function () {
  const ctx = $('Attach Tenant').item.json;
  let content = '';
  if (ctx.type === 'text') content = ctx.text;
  else if (ctx.type === 'audio') {
    const t = ($json.text || '').trim();
    content = t ? `[Audio transcrito] ${t}` : '[El cliente envio una nota de voz que no se pudo transcribir]';
  } else if (ctx.type === 'image') {
    const d = ($json.choices && $json.choices[0] && $json.choices[0].message && $json.choices[0].message.content) || '';
    content = `[Imagen enviada por el cliente] ${d.trim() || '(sin descripcion disponible)'}`;
    if (ctx.caption) content += `\nTexto del cliente junto a la imagen: ${ctx.caption}`;
  }
  return {
    json: {
      tenant_id: ctx.tenant_id,
      channel: ctx.channel || 'meta',
      phone_number_id: ctx.phone_number_id,
      wa_id: ctx.wa_id,
      contact_name: ctx.contact_name,
      wamid: ctx.wamid,
      message_type: ctx.type,
      content: (content || '').trim() || '[mensaje vacio]',
    },
  };
}, 'runOnceForEachItem'), { p: [7, 3] });

// ---- Debounce con Redis (agrupa mensajes seguidos)
const K = (suffix) => `=deb:${suffix}:{{ $('Normalize Message').item.json.tenant_id }}:{{ $('Normalize Message').item.json.wa_id }}`;
wf.add('Debounce: Push Buffer', 'n8n-nodes-base.redis', 1,
  { operation: 'push', list: K('buf'), messageData: `={{ JSON.stringify($('Normalize Message').item.json) }}`, tail: true },
  { p: [8, 3], credentials: REDIS_CRED });
wf.add('Debounce: Mark Last', 'n8n-nodes-base.redis', 1,
  { operation: 'set', key: K('last'), value: `={{ $('Normalize Message').item.json.wamid }}`, keyType: 'string', expire: true, ttl: 120 },
  { p: [9, 3], credentials: REDIS_CRED });
wf.add('Debounce: Wait', 'n8n-nodes-base.wait', 1.1,
  { resume: 'timeInterval', amount: `={{ Number($env.DEBOUNCE_SECONDS || 5) }}`, unit: 'seconds' }, { p: [10, 3], webhookId: true });
wf.add('Debounce: Read Last', 'n8n-nodes-base.redis', 1,
  { operation: 'get', propertyName: 'last', key: K('last'), keyType: 'string', options: {} }, { p: [11, 3], credentials: REDIS_CRED });
wf.add('Is Last Message?', 'n8n-nodes-base.if', 2.2,
  ifTrue(`$json.last === $('Normalize Message').item.json.wamid`), { p: [12, 3], notes: 'Solo el ultimo mensaje de la rafaga continua; los demas terminan aqui.' });
wf.add('Debounce: Read Buffer', 'n8n-nodes-base.redis', 1,
  { operation: 'get', propertyName: 'buffer', key: K('buf'), keyType: 'list', options: {} }, { p: [13, 2.5], credentials: REDIS_CRED });
wf.add('Debounce: Clear Buffer', 'n8n-nodes-base.redis', 1,
  { operation: 'delete', key: K('buf') }, { p: [14, 2.5], credentials: REDIS_CRED });
wf.add('Combine Messages', 'n8n-nodes-base.code', 2, code(async function () {
  const ctx = $('Normalize Message').item.json;
  let buf = $('Debounce: Read Buffer').item.json.buffer;
  if (typeof buf === 'string') buf = [buf];
  let msgs = (buf || []).map((s) => { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch (e) { return null; } }).filter(Boolean);
  if (!msgs.length) msgs = [ctx];
  const types = [...new Set(msgs.map((m) => m.message_type))];
  return {
    json: {
      tenant_id: ctx.tenant_id,
      channel: ctx.channel || 'meta',
      phone_number_id: ctx.phone_number_id,
      wa_id: ctx.wa_id,
      contact_name: ctx.contact_name,
      content: msgs.map((m) => m.content).join('\n'),
      message_type: types.find((t) => t !== 'text') || 'text',
      message_types: types,
      wamids: msgs.map((m) => m.wamid),
      batch_size: msgs.length,
    },
  };
}, 'runOnceForEachItem'), { p: [15, 2.5] });
wf.add('Call Agent (02)', 'n8n-nodes-base.executeWorkflow', 1.2, {
  workflowId: { __rl: true, value: '__WORKFLOW_ID:02_agent_tenant_core__', mode: 'id' },
  workflowInputs: { mappingMode: 'passthrough', value: {} },
  mode: 'once',
  options: { waitForSubWorkflow: false },
}, { p: [16, 2.5], notes: 'Lanza el agente sin bloquear (el webhook ya respondio 200 a Meta/Twilio).' });

// Conexiones
wf.chain('Webhook POST Messages', 'Verify Signature & Parse', 'Resolve Tenant & Dedup', 'Attach Tenant', 'Route by Type');
wf.link('Route by Type', 'Normalize Message', 0); // text
wf.link('Route by Type', 'Fetch Audio', 1);
wf.link('Route by Type', 'Fetch Image', 2);
wf.link('Transcribe Audio (LLM/STT)', 'Normalize Message');
wf.link('Describe Image (LLM Vision)', 'Normalize Message');
wf.chain('Normalize Message', 'Debounce: Push Buffer', 'Debounce: Mark Last', 'Debounce: Wait', 'Debounce: Read Last', 'Is Last Message?');
wf.link('Is Last Message?', 'Debounce: Read Buffer', 0);
wf.chain('Debounce: Read Buffer', 'Debounce: Clear Buffer', 'Combine Messages', 'Call Agent (02)');

module.exports = wf;
