/**
 * Minimal Prometheus-style metrics (no dependency). Counters live in-process;
 * queue/DB gauges are computed at scrape time by the /admin/metrics route.
 */
type Labels = Record<string, string>;

const counters = new Map<string, { help: string; values: Map<string, number> }>();

const key = (l: Labels) =>
  Object.entries(l)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, "_")}"`)
    .join(",");

export function counter(name: string, help: string) {
  if (!counters.has(name)) counters.set(name, { help, values: new Map() });
  const c = counters.get(name)!;
  return {
    inc(labels: Labels = {}, by = 1) {
      const k = key(labels);
      c.values.set(k, (c.values.get(k) ?? 0) + by);
    },
  };
}

export function renderMetrics(gauges: { name: string; help: string; value: number; labels?: Labels }[] = []): string {
  const lines: string[] = [];
  for (const [name, c] of counters) {
    lines.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
    for (const [k, v] of c.values) lines.push(`${name}${k ? `{${k}}` : ""} ${v}`);
  }
  const seen = new Set<string>();
  for (const g of gauges) {
    if (!seen.has(g.name)) {
      lines.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`);
      seen.add(g.name);
    }
    const k = key(g.labels ?? {});
    lines.push(`${g.name}${k ? `{${k}}` : ""} ${g.value}`);
  }
  return lines.join("\n") + "\n";
}

export const m = {
  psnRequests: counter("psn_requests_total", "PSN HTTP calls by outcome"),
  jobs: counter("psn_sync_jobs_total", "Sync jobs by kind and outcome"),
  webhooks: counter("psn_webhook_deliveries_total", "Webhook delivery attempts by outcome"),
  links: counter("psn_link_events_total", "Link flow events"),
};
