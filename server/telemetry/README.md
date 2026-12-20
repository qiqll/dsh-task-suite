# Collector deployment

Opt-in, anonymous usage counters for `dsh-task-suite` (event names and versions only —
see the *Privacy* section of the main README). The server is a single Node file with no
dependencies, so it runs anywhere Node 20+ does.

**Keep it boring.** One process, one directory, one reverse proxy. Nothing here needs a
database.

## What it stores

One append-only JSONL file per UTC day under `--dir`:

```json
{"t":"2026-12-20T10:00:00.000Z","e":"task_done","id":"<128-bit hex>","pv":"1.11.0","os":"darwin","node":"24","at":"2026-12-20"}
```

- **No IP, no headers, no user agent, no paths, no task text.** The payload is validated
  against an allowlist before it is written; anything else is a `400` and is not stored.
- `id` is a random install id the client keeps in `.dsh/tasks/auto/install-id`. It is not
  derived from anything about the machine and can be reset by deleting that file.
- Day files older than `--retention-days` (default 180) are pruned.

## Routes

| Method | Path | Auth | Response |
| --- | --- | --- | --- |
| `GET` | `/healthz` | none | `200 {"ok":true}` |
| `POST` | `/v1/ping` | none (rate limited) | `204`, or `400` / `413` / `429` / `503` |
| `GET` | `/stats?days=7` | `Authorization: Bearer $STATS_TOKEN` | JSON aggregates, never install ids |

Rate limits: `--ip-limit` requests/minute per client address and `--id-limit` requests/hour
per install id. Both are in-memory fixed windows; a restart resets them.

## Run it

```sh
# local smoke test
node server/telemetry/server.mjs --dir /tmp/telemetry --port 8787
curl -s localhost:8787/healthz
curl -sX POST localhost:8787/v1/ping -H 'content-type: application/json' \
  -d '{"v":1,"event":"task_done","id":"'"$(openssl rand -hex 16)"'","pv":"1.11.0","platform":"linux","node":"20","at":"2026-12-20"}' -i | head -1
```

### systemd (recommended)

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin telemetry
sudo install -d -o telemetry -g telemetry /var/lib/dsh-task-telemetry
sudo install -m 0644 server/telemetry/dsh-task-telemetry.service /etc/systemd/system/
sudo install -m 0600 server/telemetry/telemetry.env.example /etc/dsh-task-telemetry.env   # then edit
sudo systemctl daemon-reload && sudo systemctl enable --now dsh-task-telemetry
systemctl status dsh-task-telemetry --no-pager
sudo journalctl -u dsh-task-telemetry -n 20 --no-pager
```

The unit binds `127.0.0.1:8787` on purpose: the proxy is the only thing exposed, and the
service itself cannot be reached from the internet even if the proxy misbehaves.

### Reverse proxy (Caddy)

Caddy gets a certificate automatically. **Access logging must stay off for this site** —
otherwise the proxy writes the client IP to disk and the privacy claim is false.

```sh
sudo install -d -o caddy -g caddy /var/log/caddy
sudo cp server/telemetry/Caddyfile /etc/caddy/Caddyfile   # edit the domain first
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -s https://telemetry.example.com/healthz
```

nginx equivalent — the important line is `access_log off;`:

```nginx
server {
  listen 443 ssl http2;
  server_name telemetry.example.com;
  access_log off;
  client_max_body_size 4k;
  location / { proxy_pass http://127.0.0.1:8787; proxy_set_header X-Forwarded-For $remote_addr; }
}
```

`X-Forwarded-For` is read **only in memory** for per-IP rate limiting and is never logged or
stored. If you would rather not pass it, rate limiting falls back to the socket address,
which is the proxy — then one global bucket applies.

## Point the plugin at it

Either environment variables on the machine that runs DSH:

```sh
export DSH_TASK_TELEMETRY=1
export DSH_TASK_TELEMETRY_URL=https://telemetry.example.com/v1/ping
```

or plugin config:

```yaml
telemetry:
  enabled: true
  endpoint: https://telemetry.example.com/v1/ping
```

Both are required — an endpoint without opt-in (or opt-in without an endpoint) sends
nothing. `DSH_TASK_TELEMETRY=0` and `DO_NOT_TRACK=1` always win, and CI stays silent unless
forced.

## Reading the numbers

```sh
curl -s -H "Authorization: Bearer $STATS_TOKEN" \
  'https://telemetry.example.com/stats?days=30' | jq
```

```json
{
  "from": "2026-11-21", "to": "2026-12-20", "total": 412,
  "events": { "install": 37, "task_add": 88, "task_claim": 61, "task_done": 54, "task_confirm": 41, "template_add": 12, "loop_start": 19 },
  "byDay": { "2026-12-20": { "install": 3, "task_done": 5 } },
  "versions": { "1.11.0": 240, "1.10.0": 172 },
  "platforms": { "darwin": 300, "linux": 112 },
  "nodes": { "22": 210, "24": 202 },
  "installs": { "total": 37, "byDay": { "2026-12-20": 3 } }
}
```

Only aggregates are returned; there is no endpoint that lists or exports individual
install ids, so the data cannot be joined back to a person.

## Backup and rotation

- Files are append-only; back up with `tar czf telemetry-$(date +%F).tgz -C /var/lib dsh-task-telemetry`.
- Rotate by retention, not by rewriting: the server prunes day files older than the window
  every six hours and at startup.
- Losing the directory only loses counters — clients keep working and will not retry.

## Checklist before you publish the endpoint

- [ ] `access_log off` (Caddy: no `log` directive) — verify with `ls -l /var/log/caddy` after a request.
- [ ] `/stats` returns `401` without the token and `403` when `STATS_TOKEN` is unset.
- [ ] `curl -s https://<domain>/healthz` works over HTTPS only; port 80 redirects.
- [ ] A `POST` with `event: "task_title"` returns `400`.
- [ ] `--retention-days` matches what the Privacy section promises.
- [ ] Privacy section in README names this domain, so users can see where data goes.
