# Permanent fix: run the gateway on Caddy's Docker network

**Problem this removes:** the gateway runs on the host and Caddy (in a container)
reaches it across the Docker bridge to the host (`172.19.0.1:8080` /
`host.docker.internal:8080`). That path crosses the **host firewall (ufw)**, and
a security update that reloads ufw's default-deny drops it → every request 502s
until a `ufw allow` or reboot. Putting the gateway in a container on **Caddy's own
network** makes Caddy reach it as `nichefinder:8080` (container→container) — the
host firewall is never in the path, so no ufw reload / OS update can break it.

> The `ufw allow from 172.16.0.0/12 to any port 8080` rule you already added is a
> valid, persistent fix on its own. This migration is belt-and-suspenders: it also
> **changes how deploys work** (rebuild an image instead of restarting a systemd
> unit), so do it in a maintenance window with the rollback below ready.

## Before you start — gather 3 facts

```bash
# 1) Caddy's network name (nichefinder must join the SAME one):
docker inspect app-caddy-1 --format '{{range $k,$_ := .NetworkSettings.Networks}}{{println $k}}{{end}}'

# 2) The gateway checkout (repo root with the Dockerfile):
systemctl show -p WorkingDirectory --value nichefinder   # e.g. /opt/nichefinder/backend/gateway
# -> repo root is that minus /backend/gateway, e.g. /opt/nichefinder

# 3) Does /etc/nichefinder.env set ABSOLUTE *_STORE paths? (decides the volume mount)
grep -E '^(WALLET_STORE|AUTH_STORE|DOCS_STORE|SEARCH_STORE|BUNDLES_STORE|CONNECT_STORE|SECRETS_STORE|LEADS_STORE|AVATAR_STORE|MAINT_FLAG|SENTINEL_LOG|WALLET_DB|AUTH_DB)=' /etc/nichefinder.env || echo "(none set -> stores default to ./data, the compose mount is correct as-is)"
```

- If step 3 prints **nothing**, the stores live in `<repo>/backend/gateway/data`
  and the volume line in `nichefinder.compose.yml` is correct.
- If step 3 prints **absolute host paths**, mount that exact directory to the SAME
  path inside the container (add a second `volumes:` line), or change those env
  values to point inside `/app/backend/gateway/data`. Do NOT let the container
  start with store paths that aren't mounted, or it will start with EMPTY wallets.

Fill `<NICHEFINDER_REPO>` and `<CADDY_NETWORK>` into `deploy/nichefinder.compose.yml`.

## Cutover (reversible)

```bash
# 0) Snapshot the data (cheap insurance)
sudo cp -a /opt/nichefinder/backend/gateway/data /opt/nichefinder/backend/gateway/data.bak.$(date +%s)

# 1) Build the image
cd /opt/nichefinder && docker build -t nichefinder:latest .

# 2) Stop the HOST gateway so only ONE instance writes the data dir + frees :8080
sudo systemctl stop nichefinder
sudo systemctl disable nichefinder     # the container is the source of truth now

# 3) Start the container on Caddy's network (from wherever you placed the compose)
docker compose -f deploy/nichefinder.compose.yml up -d
#   (or merge the service into your Caddy compose and `docker compose up -d nichefinder`)

# 4) Prove Caddy can reach it BY NAME (the whole point):
docker exec app-caddy-1 wget -qO- http://nichefinder:8080/v1/health   # -> {"status":"ok",...}

# 5) Point Caddy at the container name and reload (NO host IP, NO host.docker.internal)
#    In the Caddyfile, change the nichefinderhq.com block's upstream to:
#        reverse_proxy nichefinder:8080
docker exec app-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile

# 6) Verify public
curl -sI https://nichefinderhq.com/ | head -1          # -> HTTP/2 200
```

## Update the deploy pipeline (important)

Auto-deploy currently restarts the **systemd** unit (`scripts/vps-autodeploy.sh`
→ `systemctl restart nichefinder`). With the gateway containerized, that unit is
gone, so change the restart step to rebuild + recreate the container:

```bash
# replace the `systemctl restart nichefinder` step with:
docker build -t nichefinder:latest "$APP" && docker compose -f "$APP/deploy/nichefinder.compose.yml" up -d
```

Until that's changed, deploys won't take effect on the running container — rebuild
manually (steps 1 & 3) after a push, or update the script in the same change.

## Watchdog

`scripts/nf-monitor.sh` still works unchanged (it checks the public URL and
restarts the `nichefinder` systemd unit). After containerizing, point it at the
container instead by setting in `/etc/nichefinder.env`:

```
NF_SERVICE_UNIT=         # leave blank / not a systemd unit anymore
```

Simplest: set `NF_SELF_HEAL=0` (alert-only) once containerized — Docker's
`restart: always` + the healthcheck already restart a crashed/unhealthy container,
so the external restarter is redundant. Keep the watchdog for its **alerting**.

## Rollback (if anything above misbehaves)

```bash
docker compose -f deploy/nichefinder.compose.yml down     # stop the container
sudo systemctl enable --now nichefinder                   # bring the host gateway back
# revert the Caddyfile upstream to the host path that the ufw rule allows:
#     reverse_proxy host.docker.internal:8080     (preferred; needs extra_hosts host-gateway on Caddy)
#   or  reverse_proxy 172.19.0.1:8080             (what you had)
docker exec app-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
curl -sI https://nichefinderhq.com/ | head -1            # back to 200 on the host gateway
```

The `data.bak.*` snapshot from step 0 restores balances if anything touched the
store files.
