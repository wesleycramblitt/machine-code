/**
 * machine_code — validate the merged main checkout.
 *
 * The merge gate is the repository's Makefile build target (`make:build`),
 * the same immutable gate surface the runner uses everywhere. A repo with no
 * Makefile has no build to run and passes with a warning.
 *
 * Project scripts under `scripts/` are the agent's/user's runnable surface,
 * never the harness's: merging must not execute `scripts/build.sh` (which may
 * be a generator, require an interpreter this machine lacks, or have side
 * effects unrelated to validating main).
 */
import { runGates } from "../verify.js";

export async function runMainBuild(
  topRoot: string,
  processes?: import("../processes/supervisor.js").ProcessSupervisor,
): Promise<{ ok: boolean; skipped?: boolean; text: string }> {
  const { results, passed } = await runGates(
    [{ command: "make:build", args: {}, required: true }],
    { root: topRoot, ...(processes ? { processes } : {}) },
  );
  const result = results[0];
  return {
    ok: passed,
    ...(result?.warning ? { skipped: true } : {}),
    text: result?.warning ?? result?.output ?? (passed ? "main build passed" : "main build failed"),
  };
}
