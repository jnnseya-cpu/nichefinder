#!/usr/bin/env bash
# Niche Finder — uptime + health watchdog. Runs on a timer, checks the live
# gateway, and ALERTS on failure so an outage is caught by an alert, not by a
# customer. De-duplicated: it only notifies on a state CHANGE (up->down and the
# down->up recovery), so it never spams. Zero dependencies beyond curl.
#
# Env:
#   NF_HEALTH_URL     health endpoint (default https://nichefinderhq.com/v1/health)
#   NF_ALERT_WEBHOOK  incoming webhook URL (Slack/Discord/Teams accept {"text":...}).
#                     If unset, alerts are logged only (journald) — set this to get
#                     phone/desktop notifications.
#   NF_METRICS_URL    optional admin metrics endpoint (…/v1/admin/metrics)
#   NF_ADMIN_KEY      admin key for the metrics check (x-admin-key header)
#   NF_MONITOR_STATE  state file (default /var/lib/nichefinder/monitor.state)
#   NF_ERR_RATE_MAX   alert if 5xx-rate over the sample exceeds this % (default 20)
#   --- self-heal (NEW) ---
#   NF_SELF_HEAL      1 (default) = restart the gateway when the site is DOWN; 0 = alert only
#   NF_SERVICE_UNIT   systemd unit to restart (default nichefinder)
#   NF_BOUNCE_CADDY   1 = also restart the Caddy container on a public-only outage;
#                     default 0 because this Caddy is SHARED (bouncing it 502s every
#                     other site it fronts). The gateway restart alone usually recovers.
#   NF_CADDY_CONTAINER  Caddy container to bounce when NF_BOUNCE_CADDY=1 (default app-caddy-1)
#   NF_LOCAL_HEALTH_URL  direct gateway probe (default http://localhost:8080/v1/health),
#                     used only to label the fault and decide whether to also bounce Caddy
#   NF_RESTART_COOLDOWN  min seconds between auto-restarts (default 300)
#   NF_RESTART_MAXTRIES  consecutive auto-restarts before giving up + escalating (default 3)
set -uo pipefail

URL="${NF_HEALTH_URL:-https://nichefinderhq.com/v1/health}"
HOOK="${NF_ALERT_WEBHOOK:-}"
STATE="${NF_MONITOR_STATE:-/var/lib/nichefinder/monitor.state}"
METRICS="${NF_METRICS_URL:-}"
ADMIN_KEY="${NF_ADMIN_KEY:-}"
ERR_MAX="${NF_ERR_RATE_MAX:-20}"
mkdir -p "$(dirname "$STATE")" 2>/dev/null || true
PREV="$(cat "$STATE" 2>/dev/null || echo up)"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { echo "[nf-monitor $(now)] $*"; }

notify() { # $1 = message
  log "$1"
  [ -n "$HOOK" ] || return 0
  curl -fsS -m 10 -X POST -H 'content-type: application/json' \
    --data "$(printf '{"text":"%s"}' "$(echo "$1" | sed 's/"/\\"/g')")" "$HOOK" >/dev/null 2>&1 || log "alert webhook POST failed"
}

# 1) Liveness + TLS + config: health must return 200 and status ok (not maintenance).
CODE="$(curl -sS -o /tmp/nf-health.$$ -w '%{http_code}' -m 15 "$URL" 2>/dev/null || echo 000)"
BODY="$(cat /tmp/nf-health.$$ 2>/dev/null || true)"; rm -f /tmp/nf-health.$$
STATUS=down; REASON=""
if [ "$CODE" = "200" ] && echo "$BODY" | grep -q '"status":"ok"'; then
  STATUS=up
elif [ "$CODE" = "000" ]; then REASON="unreachable (DNS/TLS/host down)"
elif [ "$CODE" = "200" ]; then REASON="degraded ($(echo "$BODY" | grep -o '"status":"[^"]*"' | head -1))"
else REASON="HTTP $CODE"; fi

# 2) Optional silent-failure check: error / webhook-failure spike from metrics.
DEGRADE=""
if [ "$STATUS" = "up" ] && [ -n "$METRICS" ] && [ -n "$ADMIN_KEY" ]; then
  M="$(curl -sS -m 10 -H "x-admin-key: $ADMIN_KEY" "$METRICS" 2>/dev/null || true)"
  ER="$(echo "$M" | grep -o '"errorRatePct":[0-9.]*' | grep -o '[0-9.]*' | head -1)"
  WF="$(echo "$M" | grep -o '"webhookFailures":[0-9]*' | grep -o '[0-9]*' | head -1)"
  if [ -n "$ER" ] && awk "BEGIN{exit !($ER > $ERR_MAX)}"; then DEGRADE="5xx rate ${ER}% > ${ERR_MAX}%"; fi
  if [ -n "$WF" ] && [ "$WF" -gt 0 ] 2>/dev/null; then DEGRADE="${DEGRADE:+$DEGRADE; }${WF} webhook failure(s) since last restart"; fi
fi

# 3) De-duplicated alerting on state change.
if [ "$STATUS" = "up" ] && [ -z "$DEGRADE" ]; then
  echo 0 > "$(dirname "$STATE")/restart.n" 2>/dev/null || true  # recovery resets the self-heal attempt counter
  [ "$PREV" != "up" ] && notify "✅ Niche Finder RECOVERED — $URL is healthy again."
  echo up > "$STATE"; log "OK ($URL 200, status ok)"; exit 0
fi

if [ -n "$DEGRADE" ]; then
  [ "$PREV" != "degraded" ] && notify "⚠️ Niche Finder DEGRADED — $DEGRADE. Site is up but failing requests. Check logs."
  echo degraded > "$STATE"; log "DEGRADED: $DEGRADE"; exit 0
fi

# Down — SELF-HEAL. A restart of the gateway rebinds its listener to the current
# Docker bridge and clears any app hang: it is what fixed the real outage where
# the process was healthy on localhost but unreachable from the Caddy container
# (dial 172.19.0.1:8080 i/o timeout). When the gateway IS healthy on localhost but
# the public URL is down, the break is the proxy/bridge path, so we also bounce
# Caddy. Rate-limited + capped so we never restart-loop an unfixable fault.
echo down > "$STATE"; log "DOWN: $REASON"
SELF_HEAL="${NF_SELF_HEAL:-1}"
UNIT="${NF_SERVICE_UNIT:-nichefinder}"
CADDY="${NF_CADDY_CONTAINER:-app-caddy-1}"
LOCAL_URL="${NF_LOCAL_HEALTH_URL:-http://localhost:8080/v1/health}"
COOLDOWN="${NF_RESTART_COOLDOWN:-300}"
MAXTRIES="${NF_RESTART_MAXTRIES:-3}"
RTS="$(dirname "$STATE")/restart.ts"; RN="$(dirname "$STATE")/restart.n"
LCODE="$(curl -sS -o /dev/null -w '%{http_code}' -m 10 "$LOCAL_URL" 2>/dev/null || echo 000)"
if [ "$SELF_HEAL" = "1" ] && command -v systemctl >/dev/null 2>&1; then
  NOWS="$(date +%s)"; LAST="$(cat "$RTS" 2>/dev/null || echo 0)"; TRIES="$(cat "$RN" 2>/dev/null || echo 0)"
  case "$TRIES" in ''|*[!0-9]*) TRIES=0;; esac
  case "$LAST" in ''|*[!0-9]*) LAST=0;; esac
  if [ "$TRIES" -ge "$MAXTRIES" ]; then
    # Only a genuine give-up marks the unit failed (so `systemctl status` flags
    # exactly when a human is needed, not on every routine heal).
    [ "$PREV" != "down" ] && notify "🔴 Niche Finder DOWN ($REASON; gateway localhost=${LCODE}) — auto-heal gave up after ${TRIES} tries. MANUAL FIX NEEDED."
    log "self-heal: gave up after $TRIES tries"; exit 1
  fi
  if [ "$((NOWS - LAST))" -ge "$COOLDOWN" ]; then
    echo "$NOWS" > "$RTS"; echo "$((TRIES + 1))" > "$RN"
    log "self-heal attempt $((TRIES + 1))/$MAXTRIES (gateway localhost=$LCODE): restarting $UNIT"
    systemctl restart "$UNIT" >/dev/null 2>&1 || true
    # Restarting the gateway rebinds its listener and recovers the bridge path on
    # its own (a manual gateway restart fixed the real outage). Bouncing Caddy is
    # OPT-IN (NF_BOUNCE_CADDY=1) because this Caddy is SHARED — bouncing it briefly
    # 502s every other site it fronts, so we don't do it by default.
    CADDY_MSG=""
    if [ "${NF_BOUNCE_CADDY:-0}" = "1" ] && [ "$LCODE" = "200" ] && command -v docker >/dev/null 2>&1; then
      docker restart "$CADDY" >/dev/null 2>&1 && CADDY_MSG=" + bounced ${CADDY}" || CADDY_MSG=" (caddy bounce FAILED)"
    fi
    notify "🔄 Niche Finder was DOWN ($REASON; gateway localhost=${LCODE}) — auto-restarted ${UNIT}${CADDY_MSG} (attempt $((TRIES + 1))/${MAXTRIES}). Verifying on the next check."
    exit 0  # heal action taken — not a unit failure
  fi
  log "self-heal: in cooldown ($((NOWS - LAST))s < ${COOLDOWN}s) — not restarting"; exit 0  # a heal fired recently; wait out the cooldown (not a failure to flag)
fi
# Reached only when self-heal is OFF (alert-only) or systemctl is unavailable:
# nothing was done, so signal the outage non-zero for whoever invoked us.
[ "$PREV" != "down" ] && notify "🔴 Niche Finder DOWN — $URL: $REASON (gateway localhost=${LCODE}). Investigate."
exit 1
