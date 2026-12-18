type Panel = { title: string; expr: string; legend: string; unit: string };

// Every series the server exports, whatever the extras: a panel whose extra is
// off (the queues' without --rabbitmq) shows "No data".
const PANELS: Panel[] = [
  {
    title: "HTTP requests/s",
    expr: "sum by (status) (rate(graphoria_http_requests_total[$__rate_interval]))",
    legend: "{{status}}",
    unit: "reqps",
  },
  {
    title: "Versions running",
    expr: "count by (version, bun_version) (graphoria_build_info)",
    legend: "{{version}} on Bun {{bun_version}}",
    unit: "short",
  },
  {
    title: "HTTP p95",
    expr: "histogram_quantile(0.95, sum by (le, route) (rate(graphoria_http_request_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{route}}",
    unit: "s",
  },
  {
    title: "GraphQL operations/s",
    expr: "sum by (outcome) (rate(graphoria_graphql_operations_total[$__rate_interval]))",
    legend: "{{outcome}}",
    unit: "ops",
  },
  {
    title: "GraphQL p95",
    expr: "histogram_quantile(0.95, sum by (le, operation) (rate(graphoria_graphql_operation_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{operation}}",
    unit: "s",
  },
  {
    title: "Handler operations/s",
    expr: "sum by (operation, outcome) (rate(graphoria_handler_operations_total[$__rate_interval]))",
    legend: "{{operation}} {{outcome}}",
    unit: "ops",
  },
  {
    title: "Handler p95",
    expr: "histogram_quantile(0.95, sum by (le, operation) (rate(graphoria_handler_operation_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{operation}}",
    unit: "s",
  },
  {
    title: "Remote API calls/s",
    expr: "sum by (name, outcome) (rate(graphoria_remote_requests_total[$__rate_interval]))",
    legend: "{{name}} {{outcome}}",
    unit: "ops",
  },
  {
    title: "Remote API p95",
    expr: "histogram_quantile(0.95, sum by (le, name) (rate(graphoria_remote_request_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{name}}",
    unit: "s",
  },
  {
    title: "Failed operations/s",
    expr: "sum by (class) (rate(graphoria_operation_errors_total[$__rate_interval]))",
    legend: "{{class}}",
    unit: "ops",
  },
  {
    title: "GraphQL rejections/s",
    expr: "sum by (reason) (rate(graphoria_graphql_rejections_total[$__rate_interval]))",
    legend: "{{reason}}",
    unit: "ops",
  },
  {
    title: "Document cost p99",
    expr: "histogram_quantile(0.99, sum by (le) (rate(graphoria_graphql_document_cost_bucket[$__rate_interval])))",
    legend: "p99",
    unit: "short",
  },
  {
    title: "Document depth p99",
    expr: "histogram_quantile(0.99, sum by (le) (rate(graphoria_graphql_document_depth_bucket[$__rate_interval])))",
    legend: "p99",
    unit: "short",
  },
  {
    title: "Rate-limit rejections/s",
    expr: "sum by (role) (rate(graphoria_rate_limit_rejections_total[$__rate_interval]))",
    legend: "{{role}}",
    unit: "reqps",
  },
  {
    title: "Requests let through without a rate limit/s",
    expr: "sum(rate(graphoria_rate_limit_fail_open_total[$__rate_interval]))",
    legend: "unchecked",
    unit: "reqps",
  },
  {
    title: "Tokens refused/s",
    expr: "sum by (reason) (rate(graphoria_auth_token_rejections_total[$__rate_interval]))",
    legend: "{{reason}}",
    unit: "ops",
  },
  // The scaffold's job ticks once a minute, so the cron panels read 5 minutes:
  // a shorter window often holds no tick.
  {
    title: "Cron runs (5 min)",
    expr: "sum by (job, outcome) (increase(graphoria_cron_runs_total[5m]))",
    legend: "{{job}} {{outcome}}",
    unit: "short",
  },
  {
    title: "DB statement p95",
    expr: "histogram_quantile(0.95, sum by (le, database) (rate(graphoria_db_statement_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{database}}",
    unit: "s",
  },
  {
    title: "DB pool use",
    expr: "sum by (database) (graphoria_db_statements_in_flight) / sum by (database) (graphoria_db_pool_max_connections)",
    legend: "{{database}}",
    unit: "percentunit",
  },
  {
    title: "Cron p95",
    expr: "histogram_quantile(0.95, sum by (le, job) (rate(graphoria_cron_run_duration_seconds_bucket[5m])))",
    legend: "{{job}}",
    unit: "s",
  },
  {
    title: "Time since cron success",
    expr: "time() - max by (job) (graphoria_cron_last_success_timestamp_seconds)",
    legend: "{{job}}",
    unit: "s",
  },
  {
    title: "Cron ticks skipped",
    expr: "sum by (job) (increase(graphoria_cron_ticks_skipped_total[5m]))",
    legend: "{{job}}",
    unit: "short",
  },
  {
    title: "AI call p95",
    expr: "histogram_quantile(0.95, sum by (le, model) (rate(graphoria_ai_request_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{model}}",
    unit: "s",
  },
  {
    title: "AI tokens/s",
    expr: "sum by (direction) (rate(graphoria_ai_tokens_total[$__rate_interval]))",
    legend: "{{direction}}",
    unit: "short",
  },
  {
    title: "Queue messages published/s",
    expr: "sum by (publisher, outcome) (rate(graphoria_queue_messages_published_total[$__rate_interval]))",
    legend: "{{publisher}} {{outcome}}",
    unit: "mps",
  },
  {
    title: "Queue messages consumed/s",
    expr: "sum by (consumer, outcome) (rate(graphoria_queue_messages_consumed_total[$__rate_interval]))",
    legend: "{{consumer}} {{outcome}}",
    unit: "mps",
  },
  {
    title: "Message processing p95",
    expr: "histogram_quantile(0.95, sum by (le, queue, consumer) (rate(graphoria_queue_message_processing_duration_seconds_bucket[$__rate_interval])))",
    legend: "{{queue}} {{consumer}}",
    unit: "s",
  },
  {
    title: "Event-loop lag p99",
    expr: "max(graphoria_event_loop_lag_p99_seconds)",
    legend: "p99",
    unit: "s",
  },
  {
    title: "Event-loop lag max",
    expr: "max(graphoria_event_loop_lag_max_seconds)",
    legend: "max",
    unit: "s",
  },
  {
    title: "HTTP requests in flight",
    expr: "sum by (route) (graphoria_http_requests_in_flight)",
    legend: "{{route}}",
    unit: "short",
  },
  {
    title: "WebSockets open",
    expr: "sum(graphoria_websockets_open)",
    legend: "open",
    unit: "short",
  },
  {
    title: "Resident memory",
    expr: "sum(graphoria_process_resident_memory_bytes)",
    legend: "rss",
    unit: "bytes",
  },
  {
    title: "Subscriptions active",
    expr: "sum(graphoria_subscriptions_active)",
    legend: "active",
    unit: "short",
  },
  {
    title: "Subscription pollers",
    expr: "sum(graphoria_subscription_pollers)",
    legend: "pollers",
    unit: "short",
  },
  {
    title: "Subscription poll errors/s",
    expr: "sum(rate(graphoria_subscription_poll_errors_total[$__rate_interval]))",
    legend: "errors",
    unit: "ops",
  },
  {
    title: "Dependencies up",
    expr: "min by (kind, name) (graphoria_dependency_up)",
    legend: "{{kind}} {{name}}",
    unit: "short",
  },
  {
    title: "Cache hit ratio",
    expr: 'sum by (operation) (rate(graphoria_cache_requests_total{result="hit"}[$__rate_interval])) / sum by (operation) (rate(graphoria_cache_requests_total[$__rate_interval]))',
    legend: "{{operation}}",
    unit: "percentunit",
  },
  {
    title: "Spans dropped",
    expr: "sum by (reason) (increase(graphoria_tracing_spans_dropped_total[5m]))",
    legend: "{{reason}}",
    unit: "short",
  },
  {
    title: "Span export failures",
    expr: "sum(increase(graphoria_tracing_export_failures_total[5m]))",
    legend: "failures",
    unit: "short",
  },
  {
    title: "Operation names over the cap",
    expr: "sum by (metric) (increase(graphoria_metrics_label_overflow_total[5m]))",
    legend: "{{metric}}",
    unit: "short",
  },
  {
    title: "Metrics workers",
    expr: "sum by (state) (graphoria_metrics_workers)",
    legend: "{{state}}",
    unit: "short",
  },
];

// The uid grafana/datasources.yml gives Prometheus.
const DATASOURCE = { type: "prometheus", uid: "prometheus" };

const dashboard = {
  uid: "graphoria",
  title: "Graphoria",
  schemaVersion: 41,
  time: { from: "now-15m", to: "now" },
  refresh: "10s",
  // Two panels a row on Grafana's 24-column grid.
  panels: PANELS.map(({ title, expr, legend, unit }, index) => ({
    id: index + 1,
    type: "timeseries",
    title,
    datasource: DATASOURCE,
    gridPos: { x: (index % 2) * 12, y: Math.floor(index / 2) * 8, w: 12, h: 8 },
    fieldConfig: { defaults: { unit }, overrides: [] },
    targets: [{ refId: "A", expr, legendFormat: legend }],
  })),
};

/** grafana/graphoria.json, the home dashboard of the Grafana that --metrics scaffolds. */
export const GRAFANA_DASHBOARD = `${JSON.stringify(dashboard, null, 2)}\n`;
