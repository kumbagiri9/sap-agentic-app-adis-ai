# sap-agentic-app-adis-ai

## Enterprise Planning & Intelligence (feature flag)

Unified planning workspace on live SAP data. It is off by default: set `ENTERPRISE_PLANNING_ENABLED=true` in `.env` and restart. While the flag is off, the **Enterprise Planning** tab is not shown and every `/api/planning/*` route except `/api/planning/feature` answers 404.

- **Domains** (`services/planning/planningDataService.ts`): P&L, plan vs actual (ACDOCP), sales and backlog, procurement and overdue supplier deliveries, inventory, MRP/production, workforce and intercompany reconciliation. Data comes from read-only Open SQL through ADT on S/4HANA, or from RFC_READ_TABLE on ECC (P&L, sales, procurement, inventory and workforce). Amounts are in company-code currency; documents in other currencies are reported as excluded, never converted.
- **Data natures**: every number is labelled ACTUAL (live SAP), PLAN (SAP plan data), FORECAST (statistical projection) or SIMULATION (what-if). Only ACTUAL values are SAP transactions.
- **Forecasting** (`planningForecast.ts`): linear trend, Holt, moving average and seasonal naive models are selected by hold-out sMAPE. Forecasts include an interval and a reliability grade. Anomalies use robust z-scores. Everything is deterministic.
- **Agents** (`planningAgents.ts`): departmental agents and an orchestrator. Each finding states its rule and evidence with lineage. Safety-stock recommendations carry an executable SAP action.
- **Scenarios** (`planningEngine.ts`): demand change, raw-material price, supplier delay and hiring freeze, recalculated per department with the formula shown.
- **Planning-to-execution** (`planningExecution.ts`): each action is validated against the live `$metadata` and record, the policy and the client role (T000). It is re-read before writing and written through released OData APIs only after approval by a different approver, then read back to verify.
- **Governance** (`planningCore.ts`): role permissions and thresholds live in `config/planning-policy.json` (versioned, editable by Administrators). The lineage register records every SAP read. The audit trail is in `logs/planning/audit-*.jsonl` and is also mirrored to the app audit log.
- **Reports**: PDF, Excel and Word via `GET /api/planning/snapshots/:id/report?format=pdf|xlsx|docx&scenarios=...`.

Verify against a running app: `APP_PORT=3001 node scripts/planning_diagnostic.mjs S8H 1710`. It never approves a write.