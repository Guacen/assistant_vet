#!/usr/bin/env bash
# Simula la API de Meta contra el webhook de n8n ANTES de conectar Meta.
#
#   scripts/test-webhook.sh verify            # reto GET (hub.challenge)
#   scripts/test-webhook.sh text  ["mensaje"] # mensaje de texto
#   scripts/test-webhook.sh audio             # nota de voz (usa TEST_AUDIO_URL)
#   scripts/test-webhook.sh image             # imagen    (usa TEST_IMAGE_URL)
#   scripts/test-webhook.sh burst             # 3 textos seguidos -> prueba el debounce
#   scripts/test-webhook.sh twilio ["msg"]   # simula el sandbox de Twilio (form-urlencoded + X-Twilio-Signature)
#   scripts/test-webhook.sh all
#   Opciones: --test  usa /webhook-test/ (n8n escuchando en el editor) en vez de /webhook/ (workflow activo)
#             --bad-sig  envia firma invalida (debe ser descartado)
#
# Config: lee .env (N8N_API_URL, META_VERIFY_TOKEN, META_APP_SECRET, TEST_*).
# Audio/imagen: Meta aun no existe, asi que el payload lleva "dev_url" (URL publica del archivo);
# n8n solo la usa si DEV_SKIP_SIGNATURE=true. Con DEV_SKIP_SIGNATURE=false se firma con META_APP_SECRET.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }

command -v jq >/dev/null || { echo "Falta jq"; exit 1; }
BASE="${N8N_API_URL:-}"; [ -n "$BASE" ] || { echo "Define N8N_API_URL en .env"; exit 1; }
BASE="${BASE%/}"
PREFIX="webhook"; BADSIG=0; CMD="${1:-all}"; MSG=""
shift || true
for a in "$@"; do case "$a" in --test) PREFIX="webhook-test";; --bad-sig) BADSIG=1;; *) MSG="$a";; esac; done
URL="$BASE/$PREFIX/whatsapp-webhook"
PHONE_ID="${TEST_PHONE_NUMBER_ID:-100000000000001}"
WA_ID="${TEST_WA_ID:-573000000001}"

payload() { # tipo, cuerpo-json-del-mensaje
  local id="wamid.TEST.$(date +%s%N)"
  jq -nc --arg pid "$PHONE_ID" --arg wa "$WA_ID" --arg id "$id" --argjson msg "$2" --arg ts "$(date +%s)" '
  {object:"whatsapp_business_account",entry:[{id:"TEST_WABA",changes:[{field:"messages",value:{
    messaging_product:"whatsapp",metadata:{display_phone_number:"15550000000",phone_number_id:$pid},
    contacts:[{profile:{name:"Cliente Prueba"},wa_id:$wa}],
    messages:[({from:$wa,id:$id,timestamp:$ts} + $msg)]}}]}]}'
}

send() { # payload
  local body="$1" sig=()
  if [ -n "${META_APP_SECRET:-}" ]; then
    local s; s=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$META_APP_SECRET" -hex | sed 's/^.* //')
    [ "$BADSIG" = 1 ] && s="deadbeef${s:8}"
    sig=(-H "X-Hub-Signature-256: sha256=$s")
  fi
  curl -sS -o /tmp/wh.out -w "  -> HTTP %{http_code}\n" -X POST "$URL" -H 'Content-Type: application/json' "${sig[@]}" -d "$body"
  [ -s /tmp/wh.out ] && { echo "  respuesta: $(head -c 300 /tmp/wh.out)"; }
  rm -f /tmp/wh.out
}

t_verify() {
  local tok="${META_VERIFY_TOKEN:-}"; [ -n "$tok" ] || { echo "Define META_VERIFY_TOKEN"; return 1; }
  echo "[verify] token correcto (esperado: HTTP 200 + 'RETO123')"
  curl -sS -w "\n  -> HTTP %{http_code}\n" -G "$URL" --data-urlencode "hub.mode=subscribe" --data-urlencode "hub.verify_token=$tok" --data-urlencode "hub.challenge=RETO123"
  echo "[verify] token incorrecto (esperado: HTTP 403)"
  curl -sS -w "\n  -> HTTP %{http_code}\n" -G "$URL" --data-urlencode "hub.mode=subscribe" --data-urlencode "hub.verify_token=incorrecto" --data-urlencode "hub.challenge=RETO123"
}
t_text()  { echo "[text] $URL"; send "$(payload text "$(jq -nc --arg b "${MSG:-Hola, que cafe de Huila tienen y a que precio?}" '{type:"text",text:{body:$b}}')")"; }
t_audio() {
  [ -n "${TEST_AUDIO_URL:-}" ] || { echo "[audio] define TEST_AUDIO_URL (.ogg/.mp3 publico) y DEV_SKIP_SIGNATURE=true en n8n"; return 0; }
  echo "[audio] $URL"; send "$(payload audio "$(jq -nc --arg u "$TEST_AUDIO_URL" '{type:"audio",audio:{id:"TEST_MEDIA_AUDIO",mime_type:"audio/ogg; codecs=opus",dev_url:$u}}')")"
}
t_image() {
  [ -n "${TEST_IMAGE_URL:-}" ] || { echo "[image] define TEST_IMAGE_URL (.jpg/.png publico) y DEV_SKIP_SIGNATURE=true en n8n"; return 0; }
  echo "[image] $URL"; send "$(payload image "$(jq -nc --arg u "$TEST_IMAGE_URL" '{type:"image",image:{id:"TEST_MEDIA_IMAGE",mime_type:"image/jpeg",caption:"Tienen algo parecido?",dev_url:$u}}')")"
}
t_burst() {
  echo "[burst] 3 mensajes seguidos -> debe responderse UNA sola vez tras ${DEBOUNCE_SECONDS:-5}s"
  for m in "Hola" "queria saber de cafe" "el de Huila, cuanto cuesta?"; do
    send "$(payload text "$(jq -nc --arg b "$m" '{type:"text",text:{body:$b}}')")"; sleep 1
  done
}

t_twilio() { # simula el sandbox de Twilio (form-urlencoded + X-Twilio-Signature); requiere TWILIO_ACCOUNT_SID y TWILIO_AUTH_TOKEN
  [ -n "${TWILIO_ACCOUNT_SID:-}" ] || { echo "[twilio] define TWILIO_ACCOUNT_SID (y TWILIO_AUTH_TOKEN para firmar)"; return 0; }
  local to="${TWILIO_WHATSAPP_FROM:-whatsapp:+14155238886}"; [[ "$to" == whatsapp:* ]] || to="whatsapp:$to"
  local -A f=([AccountSid]="$TWILIO_ACCOUNT_SID" [MessageSid]="SMTEST$(date +%s%N)" [From]="whatsapp:+$WA_ID" [To]="$to" \
    [Body]="${MSG:-Hola, que cafe de Huila tienen y a que precio?}" [NumMedia]="0" [ProfileName]="Cliente Prueba" [WaId]="$WA_ID")
  local data="${TWILIO_WEBHOOK_URL:-$URL}" k args=()
  while IFS= read -r k; do data+="$k${f[$k]}"; args+=(--data-urlencode "$k=${f[$k]}"); done < <(printf '%s\n' "${!f[@]}" | LC_ALL=C sort)
  local sig=()
  if [ -n "${TWILIO_AUTH_TOKEN:-}" ]; then
    local s; s=$(printf '%s' "$data" | openssl dgst -sha1 -hmac "$TWILIO_AUTH_TOKEN" -binary | base64)
    [ "$BADSIG" = 1 ] && s="AAAA${s:4}"
    sig=(-H "X-Twilio-Signature: $s")
  fi
  echo "[twilio] $URL (To=$to)"
  curl -sS -o /dev/null -w "  -> HTTP %{http_code}\n" -X POST "$URL" "${sig[@]}" "${args[@]}"
}

case "$CMD" in
  verify) t_verify;; text) t_text;; audio) t_audio;; image) t_image;; burst) t_burst;; twilio) t_twilio;;
  all) t_verify; t_text; t_audio; t_image; t_burst;;
  *) sed -n '2,15p' "$0"; exit 1;;
esac
echo "Listo. Revisa las ejecuciones en: $BASE/home/executions"
