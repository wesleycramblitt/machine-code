# Run detail: overview and timeline

The run detail page has two reading surfaces, both built from the same event log.

## Overview (dashboard)

`src/tui/screens/run-detail/run-detail.ts`, section `overview`.

- Request, then the closing summary rendered as Markdown (headings, bullets,
  inline code) instead of a raw text dump.
- Changes: one row per changed file with `+N/−N`, falling back to paths the
  tools touched when no worktree diff exists.
- Verification: the gate event's per-command pass/fail (and duration), or the
  issue's pending acceptance gates when none has run yet.
- Highlights: meaningful beats only (model narration, edits/writes, commands,
  gates, failures/retries), newest last. Internal bookkeeping is not shown.
- Long content never cuts off silently: the section scrolls with `j/k` and
  shows `… lines X–Y of Z` when more remains.

## Timeline (narrative)

Human mode is ON by default. Press `v` to switch to the raw per-event stream
(the old debug view, every event included).

Grouping (`groupTimelineCalls`):

- A model call is its select/request plus the matching `model_call_end`.
- A tool call is its start plus the completion sharing its `toolCallId`.
- Commit/push/merge/main-build lifecycle events collapse into one
  expandable **Landed** block; the initial setup push is not a milestone.

Model turns render as one quiet header (`◉ Model N`, the model name only when
it is selected or changes, duration) followed by:

- **Thinking** (when recorded): one summary line when collapsed, full wrapped
  text when expanded or while streaming.
- The full assistant text, wrapped as prose. It is not cut to an excerpt and
  does not collapse mid-sentence when the call ends.

Tool calls render as one sentence line (`⚡ inspected src/env.ts ok 11ms`,
`✎ edited src/foo.ts +36−3 ok 2ms`):

- Edits show their `-`/`+` diff inline (capped, with a note when capped);
  writes show the added content.
- Commands show the tail of their output; other tools keep their useful
  summary lines only.
- `space` expands the block: full request body, per-file sub-sections for
  batch edits (`space` again toggles one file), and the full shaped result.

Expansion state lives in `expanded` as `<run id>:<first event index>`; prompt
sections and tool files use `<run id>:<first event index>:<n>`.

Prompt internals (request preview, per-section prompt files, model candidates)
are available by expanding a model turn; full prompt text loads lazily from
`prompts/call-NNN.txt`.
