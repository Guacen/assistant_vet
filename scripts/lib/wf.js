'use strict';
// Helpers para generar workflows de n8n (JSON) de forma legible y determinista.
const crypto = require('crypto');

const uuid = (seed) => {
  const h = crypto.createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// Convierte una funcion JS (async function () { ... }) en el cuerpo de un nodo Code.
const body = (fn) => {
  const s = fn.toString();
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  return s
    .slice(i + 1, j)
    .replace(/^\n/, '')
    .replace(/\s+$/, '')
    .split('\n')
    .map((l) => l.replace(/^ {4}/, '')) // des-indenta un nivel
    .join('\n');
};

class Workflow {
  constructor(name, settings = {}) {
    this.name = name;
    this.settings = { executionOrder: 'v1', timezone: 'America/Bogota', ...settings };
    this.nodes = [];
    this.connections = {};
  }

  add(name, type, typeVersion, parameters, opts = {}) {
    if (this.nodes.some((n) => n.name === name)) throw new Error(`Nodo duplicado: ${name}`);
    const [col = 0, row = 0] = opts.p || [];
    const node = {
      parameters,
      id: uuid(`${this.name}:${name}`),
      name,
      type,
      typeVersion,
      position: [240 + col * 280, 240 + row * 180],
    };
    if (opts.credentials) node.credentials = opts.credentials;
    if (opts.onError) node.onError = opts.onError;
    if (opts.alwaysOutputData) node.alwaysOutputData = true;
    if (opts.disabled) node.disabled = true;
    if (opts.notes) node.notes = opts.notes;
    if (opts.webhookId) node.webhookId = uuid(`webhook:${this.name}:${name}`);
    if (opts.retryOnFail) {
      node.retryOnFail = true;
      node.maxTries = opts.maxTries || 3;
      node.waitBetweenTries = opts.waitBetweenTries || 2000;
    }
    this.nodes.push(node);
    return name;
  }

  link(from, to, output = 0) {
    const c = (this.connections[from] ||= { main: [] });
    while (c.main.length <= output) c.main.push([]);
    c.main[output].push({ node: to, type: 'main', index: 0 });
    return this;
  }

  chain(...names) {
    for (let i = 0; i < names.length - 1; i++) this.link(names[i], names[i + 1]);
    return this;
  }

  toJSON() {
    return {
      name: this.name,
      nodes: this.nodes,
      connections: this.connections,
      settings: this.settings,
    };
  }
}

// ---- Fabricas de nodos comunes ---------------------------------------------
const PG_CRED = { postgres: { id: '__CRED_ID:Postgres account__', name: 'Postgres account' } };
const REDIS_CRED = { redis: { id: '__CRED_ID:Redis account__', name: 'Redis account' } };

const pgParams = (query, replacement) => {
  const p = { operation: 'executeQuery', query: query.trim(), options: {} };
  if (replacement) p.options.queryReplacement = `={{ ${replacement} }}`;
  return p;
};

const code = (fn, mode = 'runOnceForAllItems') => ({ mode, language: 'javaScript', jsCode: body(fn) });

const ifTrue = (expr) => ({
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
    conditions: [
      {
        id: uuid(expr),
        leftValue: `={{ ${expr} }}`,
        rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true },
      },
    ],
    combinator: 'and',
  },
  options: {},
});

const switchByField = (field, values) => ({
  rules: {
    values: values.map((v) => ({
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [
          {
            id: uuid(`${field}:${v}`),
            leftValue: `={{ ${field} }}`,
            rightValue: v,
            operator: { type: 'string', operation: 'equals' },
          },
        ],
        combinator: 'and',
      },
      renameOutput: true,
      outputKey: v,
    })),
  },
  options: {},
});

// Expresiones n8n compartidas para el proveedor LLM (OpenAI o Groq, API compatible)
const E = {
  provider: `($env.LLM_PROVIDER || 'openai')`,
  base: `($env.LLM_BASE_URL || (($env.LLM_PROVIDER || 'openai') === 'groq' ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1'))`,
  key: `(($env.LLM_PROVIDER || 'openai') === 'groq' ? $env.GROQ_API_KEY : $env.OPENAI_API_KEY)`,
  sttModel: `($env.STT_MODEL || (($env.LLM_PROVIDER || 'openai') === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1'))`,
};

// HTTP hacia el LLM (chat completions). `bodyExpr` es una expresion JS que devuelve el objeto.
const llmChat = (bodyExpr) => ({
  method: 'POST',
  url: `={{ ${E.base} }}/chat/completions`,
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Authorization', value: `=Bearer {{ ${E.key} }}` }] },
  sendBody: true,
  specifyBody: 'json',
  jsonBody: `={{ JSON.stringify(${bodyExpr}) }}`,
  options: { timeout: 60000 },
});

// Envio de mensaje por WhatsApp Cloud API
const waSend = (phoneIdExpr, bodyExpr) => ({
  method: 'POST',
  url: `={{ 'https://graph.facebook.com/' + ($env.META_GRAPH_VERSION || 'v21.0') + '/' + ${phoneIdExpr} + '/messages' }}`,
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Authorization', value: '=Bearer {{ $env.META_ACCESS_TOKEN }}' }] },
  sendBody: true,
  specifyBody: 'json',
  jsonBody: `={{ JSON.stringify(${bodyExpr}) }}`,
  options: { timeout: 30000 },
});

module.exports = { Workflow, body, code, ifTrue, switchByField, pgParams, llmChat, waSend, E, uuid, PG_CRED, REDIS_CRED };
