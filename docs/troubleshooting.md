# Troubleshooting

| Symptom                              | Likely cause                               | What to do                                                |
| ------------------------------------ | ------------------------------------------ | --------------------------------------------------------- |
| `CAPABILITY_UNAVAILABLE`             | Feature off / simulated-only / dialect gap | Check catalog `runtime.capabilities`; do not fake success |
| `PERMISSION_DENIED` / identical 403s | Default deny; missing grant                | `meitheal grant list`; approve install grants             |
| `CONFLICT` on init/start             | Workspace exists / second runner           | Use another dir; `meitheal stop`                          |
| `UNSUPPORTED_PROTOCOL`               | SDK/protocol out of range                  | Align SDK pin with runner accepted range                  |
| Schema deploy blocked                | Breaking change without mapping            | `adapter put` + migration plan                            |
| Hot reload keeps old build           | Overlay retained last-good                 | Fix build errors; check `meitheal dev` diagnostics        |
| Browser session lost after restart   | Cookie name includes port                  | Re-`meitheal open`; pin `--port`                          |
| Doctor: newer control DB             | Runner older than DB                       | Upgrade runner (`meitheal upgrade diagnose`)              |
| Catalog missing functions            | No active release / filtered subject       | Install apps; export without `--as-user` or with grants   |

Logs: `meitheal logs --follow` (redacted JSON lines). Never paste `admin.key` or session cookies into tickets.
