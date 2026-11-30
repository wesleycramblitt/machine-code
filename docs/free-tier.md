# Free tier routing

Tiers are `paid`, `free`, `local` (`src/orchestration/store.ts:30`, `src/config.ts:26`).
Free selects only zero-price rows on providers with `freeSupported` (`src/select.ts:220`).
It sorts by fit descending because all costs are zero.
No cooldowns: `COOLDOWN_TIERS` in `src/availability.ts:48` is removed.
Free retry keeps an in-attempt exclusion set.
Per-model limit excludes one model and retries same provider.
Provider-wide hard limit excludes the provider and switches provider.
Timeout and network errors exclude one model only.
No eligible free model blocks the run with exhaustion message.
Provider routing filters (e.g. OpenRouter ZDR guardrail 404s) are model-scoped retries: the run rotates to another free model instead of failing or permanently vetoing the row. Free-tier retry semantics apply to `--tier free` runs even when `free_cloud_models_enabled` is off.
An upstream per-model 429 stays model-scoped: BYOK/workspace URLs in OpenRouter's remedy hint do not escalate it to a provider-wide limit, so one rate-limited model does not block every free model on the provider.
When a run exhausts every eligible model (tier one and the fallback tier), the orchestrator stops itself instead of re-dispatching issues into the same dead end (`src/orchestration/loop.ts`). The triggering run is recorded in `orchestrator.json`, so restarting the orchestrator after fixing tiers/keys does not immediately re-stop on old history.
OpenRouter free models work here. Opencode free models work only on its own platform.
