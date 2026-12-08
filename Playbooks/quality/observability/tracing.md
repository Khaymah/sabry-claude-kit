# Distributed tracing

- **Situation:** a request crosses several services or queues and you can't tell where the time or the failure is; OpenTelemetry; "which call is slow?".
- **Skip when:** a single service with one database. Request correlation (`quality/observability/request-correlation.md`) and slow-query logs answer the same questions there for free.
- **Decision:** OpenTelemetry SDK with auto-instrumentation for HTTP, the database and the queue, W3C `traceparent` propagated through every hop including job payloads, sampled at the head, exported to one backend.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not required |
| Standard | Not required; use request ids |
| Advanced | Two or more services, or queues whose latency matters to users |

## Rules

### Minimum

- Nothing to add.

### Standard

- Nothing to add. If a single service is slow, use `quality/performance/event-loop-cpu.md` and `pg_stat_statements` first.

### Advanced — adds

- OpenTelemetry SDK initialised before the app imports anything else; service name and version as resource attributes.
- Auto-instrumentation for the HTTP server and client, Postgres driver and Redis; manual spans only around business steps worth seeing (`Checkout.Price`, `Checkout.Charge`).
- Context propagation: `traceparent` on outbound HTTP; jobs store the trace context in their payload and start a linked span when run.
- Head sampling 5–20% in production, 100% for errors when the backend supports tail sampling.
- The trace id is added to log lines and to error-tracker events, so the three tools link.
- Exporter to Grafana Tempo, Jaeger, Honeycomb or the error tracker's tracing; the OTLP endpoint and the sampling rate are bootstrap values in the environment, because tracing starts before the database is reachable (a stated exception to the four-variable rule in `Stacks/Database.md` §1).
- Span attributes never hold personal data or secrets: ids and sizes only. Auto-instrumentation records the full URL, so a span processor strips the query string (`url.full`, `url.query`, `http.url`, `http.target`) before export; the Postgres instrumentation keeps `enhancedDatabaseReporting: false` (the default) so parameter values never leave; no request or response headers are captured.
- Probe and asset routes (`/health`, `/ready`, `/metrics`, static files) are ignored by the HTTP instrumentation, so they cost no spans.
- An incoming `traceparent` from the public internet is accepted only for its ids; its sampled flag does not force 100% sampling (`ParentBasedSampler` with a remote-parent sampler set to our ratio), so a client cannot multiply our tracing cost.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bun runtime and Node-only auto-instrumentations | Use the instrumentations known to work on Bun (HTTP, `pg`), add manual spans for the rest, and verify spans arrive |
| Job runs hours after the request | Linked span (not a child), so the request trace doesn't stretch for hours |
| Third-party API that doesn't propagate | Our client span still measures it; that is enough |
| Exporter backend down | Spans dropped in batch, never blocking requests |
| Very high traffic | Lower the head sample rate; keep errors |
| 100×: Traffic 100× higher (2,000 requests/s × ~20 spans) | Head sampling at 5% → ~2,000 spans/s through the `BatchSpanProcessor` (bounded queue, drops when full, never blocks); errors still kept by tail sampling where available |
| Attacker: sends `traceparent` with the sampled flag on every request | Remote parent sampled flag ignored for public traffic; our ratio applies |
| Twice / parallel: Many jobs started by one request run in parallel | Each job is a linked span, so the request trace stays readable |

## Example — Advanced, Node / Bun

```ts
import { NodeSDK } from "@opentelemetry/sdk-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http"
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg"
import { BatchSpanProcessor, TraceIdRatioBasedSampler, ParentBasedSampler } from "@opentelemetry/sdk-trace-base"

const Ratio = new TraceIdRatioBasedSampler(Number(Bun.env.OTEL_TRACES_SAMPLER_ARG ?? "0.1"))
const Ignored = new Set(["/health", "/ready", "/metrics"])

new NodeSDK({
  serviceName: "api",
  spanProcessors: [new StripQueryProcessor(), new BatchSpanProcessor(new OTLPTraceExporter({ url: Bun.env.OTEL_EXPORTER_OTLP_ENDPOINT }))],
  sampler: new ParentBasedSampler({ root: Ratio, remoteParentSampled: Ratio }),
  instrumentations: [
    new HttpInstrumentation({ ignoreIncomingRequestHook: (R) => Ignored.has((R.url ?? "").split("?")[0]) }),
    new PgInstrumentation({ enhancedDatabaseReporting: false }),
  ],
}).start()
```

`StripQueryProcessor` is a small `SpanProcessor` whose `onEnd` cuts everything after `?` in the URL attributes; it runs before the batch exporter. This file is loaded first (`bun --preload ./Src/Tracing.ts Src/Server.ts`). The endpoint and the sample rate are read from the environment because tracing starts before the database is reachable.

## Verify

- [ ] `[A]` One request that enqueues a job shows the HTTP span, DB spans and the linked job span in the backend.
- [ ] `[A]` Log lines of that request carry the same trace id.
- [ ] `[A]` Sampling rate is below 1.0 in production; errors are still visible.
- [ ] `[A]` No span attribute contains an email, token or full body.

## Pitfalls

- **Tracing a monolith "for completeness"** → cost and setup with no new answers → request ids and query stats.
- **Initialising after imports** → no auto-instrumentation → preload.
- **Losing context at the queue** → traces end at "enqueue" → carry `traceparent` in the payload.

## Related

`quality/observability/request-correlation.md` · `quality/observability/metrics.md` · `architecture/when-to-split-service.md`
