# Container log rotation & retention defaults

**Issues:** [#1321 — Add log rotation and retention defaults to deployment examples](https://github.com/Waffle-finance/waffle-finance-core/issues/1321)

## The trade-off this default makes

Unbounded container logs exhaust host storage; aggressive rotation destroys the
evidence incident response needs. The defaults below are explicit about both
sides:

- **Local container logs are a transport buffer, not the system of record.**
  They are bounded small on purpose.
- **Durable retention lives in the monitoring stack**, which receives the data
  *before* local rotation can discard it. If the export pipeline is down, local
  files are only a short emergency window — sized deliberately, not by
  accident.

> **Assumption (stated, per acceptance criteria):** every environment shipping
> these examples is expected to export structured logs to durable monitoring
> (Loki / ELK / Cloud Logging / a SIEM) and metrics to Prometheus before local
> rotation runs. Local rotation bounds are sized to ride out a monitoring
> outage of hours, not to satisfy a 30-day retention policy.

## Defaults

### Docker / Compose (`json-file` driver)

Applied via the `x-logging-defaults` anchor in
[`coordinator/ops/docker-compose.yml`](../coordinator/ops/docker-compose.yml):

```yaml
x-logging-defaults: &logging-defaults
  driver: json-file
  options:
    max-size: "10m"
    max-file: "5"
    tag: "{{.ImageName}}/{{.Name}}"
```

| Knob | Value | Meaning |
| --- | --- | --- |
| `max-size` | `10m` | Rotate the current log file at 10 MB |
| `max-file` | `5` | Keep 5 rotated files, then delete the oldest |
| **Worst-case local footprint** | **≈ 50 MB / container** | `10m × 5` (+ the active file) |

Same defaults for the service containers (relayer, resolver, coordinator when
it gains an image) — apply the identical `logging:` block, or set daemon-wide
defaults in `/etc/docker/daemon.json`:

```json
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "5"
  }
}
```

**Retention estimate:** with typical structured-JSON volume (pino, one line per
event), 50 MB ≈ hours to a couple of days of local history. Treat it purely as
the pre-ship buffer.

### Plain `docker run` example (relayer)

```sh
docker run -d --name waffle-relayer \
  --log-driver json-file \
  --log-opt max-size=10m \
  --log-opt max-file=5 \
  wafflefinance/relayer:latest
```

### Kubernetes

Rotation is owned by the kubelet, not the pod spec:

```yaml
# kubelet config (or KUBELET_KUBEADM_ARGS)
--containerLogMaxSize=10Mi
--containerLogMaxFiles=5
```

Defaults are `10Mi × 5` — equivalent footprint to the Docker default. A log
shipper (Vector / Fluent Bit DaemonSet) ships `stdout` JSON to the durable
store; the rotated files remain the short-term buffer.

### systemd / journald (bare-metal or VM deployments)

```ini
# /etc/systemd/journald.conf
SystemMaxUse=500M
MaxRetentionSec=1month
```

`SystemMaxUse` bounds the journal (500 MB example); `MaxRetentionSec` is the
**durable local** fallback when no external log store exists — raise it only
if disk budget and incident-response requirements agree, and document the
choice.

### Windows containers

Not applicable: all WaffleFinance services ship Linux images.

## Retention guidance for incident response

| Tier | Store | Retention | Purpose |
| --- | --- | --- | --- |
| 1 | Container logs (`json-file`, 10m×5) | hours–days, bounded ≈ 50 MB/container | crash-loop forensics, shipper backfill |
| 2 | Durable log store (Loki/ELK/cloud) | **≥ 30 days** | active incident investigation |
| 3 | Metrics (Prometheus, `7d` TSDB retention in the compose stack) | 7 days local; long-term via remote-write if configured | dashboards, alerting, trend comparison |
| 4 | Postmortems / audit exports (`coordinator` audit export, order archives) | per order-retention policy | long-horizon evidence |

Incident-response rule of thumb: **no incident should need evidence older than
the tier-1 buffer**, because tier 2 already holds ≥ 30 days. If an investigation
reaches into tier-1-only data, that is a signal the export pipeline has gaps —
fix the pipeline, don't silently raise `max-file`.

## How structured logs reach durable storage before rotation

1. Services (coordinator, relayer, resolver) emit **pino JSON to stdout** —
   no in-container log files are written, so nothing is lost inside the
   container when it rotates or dies.
2. The container runtime captures stdout as the bounded `json-file` buffer.
3. A shipper (Vector / Fluent Bit / Datadog agent / cloud vendor agent) tails
   that buffer or reads the Docker logs API and forwards events to the durable
   store **with at-least-once semantics**, so rotation only ever deletes data
   that has already been shipped (or that the shipper has explicitly failed to
   ship and reported).
4. Metrics (`/metrics` endpoints, scraped by Prometheus in
   `coordinator/ops/docker-compose.yml`) never depend on log rotation at all.

Recommended shipper source order (so rotation is never the losing side):

```sh
# Vector example: docker logs API → Loki
[sources.docker]
type = "docker_logs"
docker_host = "unix:///var/run/docker.sock"

[sinks.loki]
type = "loki"
inputs = ["docker.docker"]
endpoint = "http://loki:3100"
```

## Review checklist

- [ ] Every service in an example deployment sets `max-size` + `max-file`
      (or an equivalent per-runtime bound).
- [ ] The export pipeline is confirmed running before relying on these bounds.
- [ ] Tier-2 retention (≥ 30 days) matches the team's incident-response SLA.
- [ ] Any change to `max-size`/`max-file` is accompanied by an updated
      worst-case footprint note in this document.
