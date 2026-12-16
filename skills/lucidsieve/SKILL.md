---
name: lucidsieve
description: Context hygiene, lossless vault archiving/recall, and anti-amnesia anchoring for LucidSieve across OpenCode, Gambiarra Infinite, Claude Code, Gemini CLI, Codex CLI, and Cursor. Use when encountering [LucidSieve Vault #vNNN] stubs, archiving noisy logs, pinning architectural decisions before compaction, or exporting a session handoff.
---

# LucidSieve Context Discipline

LucidSieve keeps long coding sessions sharp by storing raw outputs losslessly in a local Vault and protecting critical state across compaction.

## Rules

1. **Never guess around a Vault stub.** When you see `[LucidSieve Vault #vNNN ...]` and need exact code, logs, or stack frames, call:
   - `lucidsieve_vault_recall(ref_id="vNNN", start_line=1, end_line=120, max_chars=16000)` or `query="pattern"` (bounded by `max_chars` to avoid context flooding)
   - `lucidsieve_vault_search(query="symbolOrError")` to find which archived ref holds a detail.
2. **Archive noisy logs when needed.** Call `lucidsieve_vault_store(content="...", tool="bash", target="npm test")` to store raw logs losslessly and get a compact signal digest with `#vNNN`.
3. **Pin what must NEVER be forgotten.** Whenever the user gives a hard constraint, or you lock an architectural decision, invariant, or bug root cause, call:
   - `lucidsieve_anchor_pin(category="decision|constraint|invariant|bug|next_step", key="short-id", value="concise rule")`
   Pinned items survive every compaction verbatim inside `<lucidsieve-anchor-ledger>`.
4. **Avoid redundant reads & noisy output.** Prefer targeted line ranges on reads and concise shell commands.
5. **Check pressure & export handoffs.** Call `lucidsieve_context_pulse()` to inspect token pressure, cache epochs, active pins, and archived refs, or `lucidsieve_session_handoff()` to generate a ready-to-paste state transfer for a fresh session.
