# Temporal backend plugin

Read-only Temporal API for Backstage. See the [installation and configuration guide](https://github.com/acarmisc/backstage-plugin-temporal#readme).

Routes, all under `/api/temporal` and all requiring `temporal.read`:

- `GET /clusters`, `/health`, `/streams?cluster&namespace`, `/streams/:name/runs`
- `GET /workflows?cluster&namespace` (filters: `status`, `workflowType`, `startTime`, `pageSize`, `nextPageToken`)
- `GET /workflows/:namespace/:workflowId/:runId?cluster` and `.../history`: one execution and its history, with `pendingActivities`
- `GET /workflows/:namespace/:workflowId/:runId/live-details?cluster`: the current details the workflow sets while it runs
- `GET /runs/*?cluster&namespace`, `/schedules?cluster&namespace`, `/schedules/:scheduleId?cluster&namespace`, `/definitions?location`

Payloads (input, result, summaries, details, output tails and live details) need `temporal.run.read`. Workflow ids are URL-encoded (`%2F`) in the path.
