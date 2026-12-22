# assistant_vet — Plataforma WhatsApp multi-tenant (n8n + PostgreSQL)

Plataforma para **hasta 10 aliados independientes** que atienden clientes por WhatsApp (Meta Cloud API) con un agente LLM,
catalogo por aliado, campanas segmentadas y reportes semanales. Todo corre en **n8n self-hosted (Railway)**.
Hitos: entrega funcional ~**18-ene-2027**, entrega final **21-feb-2027**. Idioma de producto y mensajes: **espanol (Colombia)**, precios en **COP**.

## Infraestructura
| Recurso | Valor |
|---|---|
| n8n | `https://n8n-production-58b3308f.up.railway.app` (proyecto `1q2na6lb0D7nMJhR`) |
| Redis | Railway, interno `redis.railway.internal:6379`; credencial n8n **`Redis account`** |
| PostgreSQL | Railway; credencial n8n usada en los JSON: **`Postgres account`** (si la tuya se llama distinto, renombrala o cambia `PG_CRED` en `scripts/lib/wf.js` y regenera) |
| API n8n | `N8N_API_URL` + `N8N_API_KEY` (variables de entorno; **nunca** en archivos versionados) |

El host de n8n debe estar permitido en la red del entorno de Claude Code (ya agregado: `n8n-production-58b3308f.up.railway.app`).

## Estructura del repo
```
sql/001_schema.sql          esquema (idempotente; pgvector opcional con fallback)
sql/002_seed_piloto.sql     2 aliados ficticios con datos solapados (mismo SKU / mismo wa_id)
sql/003_isolation_checks.sql pruebas de aislamiento y del limite de 10 (no deja datos)
workflows/*.json            los 6 workflows (GENERADOS; ver abajo)
scripts/workflow-defs/*.js  fuente legible de cada workflow (nodos Code como funciones JS)
scripts/lib/wf.js           helpers para construir nodos
scripts/build-workflows.js  regenera workflows/*.json
scripts/n8n-sync.js         valida y despliega a n8n via API REST
scripts/test-webhook.sh     simula mensajes de Meta (texto/audio/imagen/rafaga)
```

## Workflows (todos con `settings.errorWorkflow` -> 06)
| # | Archivo | Funcion |
|---|---|---|
| 01 | `01_ingest_multimodal` | Webhook GET (reto Meta) y POST (mensajes). Valida `x-hub-signature-256`, identifica aliado por `phone_number_id`, dedup por `wamid`, descarga audio/imagen, transcribe/describe, **debounce Redis** (`DEBOUNCE_SECONDS`, 5 s) y llama a 02 sin bloquear |
| 02 | `02_agent_tenant_core` | Sub-workflow. Carga tenant/contacto/historial, bucle LLM <-> tool `buscar_catalogo` (max 3 vueltas), responde por WhatsApp, guarda conversacion + `analytics_events`, actualiza segmento/perfil en segundo plano |
| 03 | `03_catalog_loader` | `POST /webhook/catalog-load` (header `x-admin-token`) carga CSV o URL de Google Sheets (export CSV) -> `catalog_items` (`mode: upsert|sync`) |
| 04 | `04_launch_campaigns` | Cada 5 min reclama 1 campana `scheduled` vencida (orden `priority_rank`), filtra por `target_segment` y `opted_out`, envia plantilla en lotes de 10 con pausa de 2 s |
| 05 | `05_market_intel_reports` | Cron lunes 7:00 (America/Bogota): metricas por aliado -> resumen ejecutivo LLM -> `analytics_events('weekly_report')` |
| 06 | `06_error_monitor` | `Error Trigger` -> `error_logs` + alerta opcional (`ALERT_WEBHOOK_URL`) |

URL de produccion que se pega en Meta: `https://n8n-production-58b3308f.up.railway.app/webhook/whatsapp-webhook`
(Verify token = `META_VERIFY_TOKEN`). Mientras pruebas desde el editor usa `/webhook-test/whatsapp-webhook`.

## Canal de pruebas: Twilio WhatsApp Sandbox
Mientras no hay credenciales de Meta, el mismo webhook (`/webhook/whatsapp-webhook`) acepta mensajes de Twilio (`application/x-www-form-urlencoded`: `AccountSid`, `From`, `To`, `Body`, `MediaUrl0`...).
- **Entrada (01):** el nodo `Verify Signature & Parse` detecta Twilio, valida `X-Twilio-Signature` (HMAC-SHA1 con `TWILIO_AUTH_TOKEN`; falla cerrado) y normaliza al formato interno con `channel: 'twilio'`. Meta conserva su ruta y su HMAC SHA-256.
- **Tenant:** `phone_number_id` = `twilio:<To>` (p. ej. `twilio:+14155238886`). Para probar, el aliado piloto debe tener ese `phone_number_id`. El sandbox es un solo numero compartido: solo un aliado a la vez.
- **Salida (02):** si `channel='twilio'` responde con la API REST de Twilio (`Messages.json`, Basic Auth, `From=$TWILIO_WHATSAPP_FROM`, `To=whatsapp:+<wa_id>`); si no, por Meta. Un mensaje de Meta nunca responde por Twilio aunque las variables existan.
- **Variables en n8n:** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM`, opcional `TWILIO_WEBHOOK_URL` (URL exacta configurada en Twilio, si la firma falla tras el proxy).
- **Limites:** las campanas (04) usan plantillas de Meta y no funcionan sobre el sandbox. Solo se procesa `MediaUrl0`. Prueba: `scripts/test-webhook.sh twilio`.

## REGLA ESTRICTA: aislamiento por `tenant_id` (maximo 10 aliados activos)
1. **Toda** tabla de negocio tiene `tenant_id NOT NULL` y **toda** consulta (SELECT/UPDATE/DELETE/INSERT...SELECT) filtra `WHERE tenant_id = $n`.
2. El `tenant_id` se deriva SOLO de `phone_number_id` (webhook de Meta) o de un parametro autenticado (`x-admin-token`). **Nunca** lo decide el LLM, un mensaje del usuario ni un parametro de tool.
3. Las herramientas del agente reciben el `tenant_id` del estado del workflow; el LLM solo ve `consulta`, `categoria`, `precio_maximo_cop`.
4. Llaves foraneas **compuestas** `(tenant_id, x_id)` impiden a nivel BD cruzar tenants (conversations->contacts, analytics_events->catalog_items). No las quites.
5. Claves Redis siempre con prefijo de tenant: `deb:buf:{tenant_id}:{wa_id}`, `deb:last:{tenant_id}:{wa_id}`.
6. El prompt del agente prohibe hablar de otros negocios; el catalogo es la unica fuente de precios/stock.
7. Limite de **10 aliados activos**: trigger `trg_tenants_max_active` (con advisory lock). Para un 11.º hay que desactivar otro (`active=false`), no modificar el trigger sin decision explicita del dueno del proyecto.
8. Cualquier cambio de SQL/workflow debe pasar `sql/003_isolation_checks.sql` y no introducir consultas sin `tenant_id`.

## Convenciones
- SQL idempotente, `snake_case`, dinero en `price_cop numeric(14,2)`. Segmentos validos: `nuevo | interesado | cliente_frecuente | mayorista | inactivo` (+ `all` en campanas).
- Todas las consultas de n8n usan parametros (`$1..$n` via *Query Parameters*), nunca interpolacion de strings. Casteos explicitos (`$1::uuid`).
- Nombres de workflow: `WA NN - Titulo`. Nombres de nodo en ingles corto; los placeholders de credenciales/LLM/Meta llevan `PLACEHOLDER` en sus notas.
- Secretos: solo variables de entorno. Los workflows leen `$env.*` (ver abajo). Prohibido commitear `.env`, tokens, `.mcp.json`.
- LLM: API compatible OpenAI. `LLM_PROVIDER=openai|groq` selecciona URL y clave; modelos via `LLM_MODEL`, `LLM_VISION_MODEL`, `STT_MODEL`.
- Respuestas de WhatsApp: breves (~600 caracteres), sin markdown pesado. Meta solo permite texto libre dentro de las 24 h; fuera de esa ventana usar **plantillas aprobadas** (campanas).

## Variables que n8n (Railway) necesita ademas de las del repo
Definelas en el servicio n8n de Railway: `META_VERIFY_TOKEN`, `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_GRAPH_VERSION`,
`LLM_PROVIDER`, `OPENAI_API_KEY` o `GROQ_API_KEY`, `LLM_MODEL`, `LLM_VISION_MODEL`, `STT_MODEL`, `DEBOUNCE_SECONDS`, `ADMIN_API_TOKEN`,
`ALERT_WEBHOOK_URL` (opcional), `DEV_SKIP_SIGNATURE=false` en produccion, y:
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` (los nodos leen `$env`)
- `NODE_FUNCTION_ALLOW_BUILTIN=crypto` (validacion HMAC en el nodo Code)

## Base de datos
```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/001_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/002_seed_piloto.sql      # solo pruebas
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/003_isolation_checks.sql  # debe imprimir "OK: ..."
```
Los aliados reales se crean con `INSERT INTO tenants (...)` usando su `phone_number_id` de Meta. Borra los pilotos (`DELETE FROM tenants WHERE settings->>'pilot'='true'`) antes de produccion.

## Desplegar / actualizar workflows
1. Edita `scripts/workflow-defs/NN_*.js` (o `scripts/lib/wf.js`) y regenera: `node scripts/build-workflows.js`.
   (Si editas un workflow en la UI de n8n y lo exportas, vuelve a llevar el cambio a la fuente `.js` o reemplaza el JSON conscientemente.)
2. Valida sin red: `node scripts/n8n-sync.js --dry-run` (estructura, conexiones, sintaxis JS de nodos Code, expresiones).
3. Conectividad: `node scripts/n8n-sync.js --check` (`GET /api/v1/workflows`).
4. Despliega: `node scripts/n8n-sync.js` (crea/actualiza por nombre, resuelve `__WORKFLOW_ID:*__` y `__CRED_ID:*__`) y con `--activate` activa todo (el sub-workflow 02 antes que el 01, que lo referencia). `--only 01_ingest_multimodal` limita a uno.
5. Credenciales: el script toma los IDs de `N8N_CRED_ID_REDIS_ACCOUNT` / `N8N_CRED_ID_POSTGRES_ACCOUNT` o los descubre de workflows existentes. Si no los halla, deja el nodo sin credencial y avisa: asignala en la UI.
6. Prueba antes de Meta: `scripts/test-webhook.sh verify|text|audio|image|burst`.

La API publica de n8n solo acepta `name, nodes, connections, settings` (settings: `executionOrder, timezone, errorWorkflow...`). No agregar otros campos al JSON.

## Seguridad
- `N8N_API_KEY` y tokens de Meta/LLM **jamas** en el repo, commits, logs ni capturas. El script nunca los imprime.
- Webhook POST valida HMAC SHA-256 con `META_APP_SECRET`; `DEV_SKIP_SIGNATURE=true` solo en pruebas locales (tambien habilita `dev_url` de medios).
- `catalog-load` falla cerrado si `ADMIN_API_TOKEN` no esta definido.
- Contactos con `opted_out=true` se excluyen de campanas (pendiente: detectar "BAJA/STOP" automaticamente en 01/02).

## Pendientes conocidos / siguientes pasos
- Credenciales reales de Meta y LLM + prueba en vivo (ver resumen de entrega).
- Opt-out automatico por palabra clave; busqueda semantica con pgvector (`catalog_items.embedding` ya se crea si la extension existe).
- Alertas del 06 (`ALERT_WEBHOOK_URL`) y envio del reporte 05 (nodo desactivado) a un canal real.
- Validar el workflow 01/02 en la UI de n8n con una ejecucion real (los tipos de nodo/versiones se escribieron para n8n >= 1.x/2.x recientes; ajustar `typeVersion` si la instancia es mas antigua).
