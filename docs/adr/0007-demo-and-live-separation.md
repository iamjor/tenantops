# ADR 0007: Separate demo and live workspaces

Status: accepted (v0.1.0)

A workspace is created as either `demo` or `live`, and the mode cannot change. Demo workspaces always use the synthetic fixture Graph transport and demo PowerShell runner (`src/server/demo`). Live workspaces always use real credentials and never fall back to fixtures on failure. The UI shows a persistent demo banner. Demo data is loaded only on explicit request.
