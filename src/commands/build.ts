/**
 * machine_code — validate the merged main checkout.
 *
 * The merge gate is `gate:build`, whose shell text comes from the nested
 * repo's `.machine_code/gates.toml`. A repo that declares no build command has
 * nothing to run and passes with a warning. Makefile targets and project
 * scripts are never run here: `scripts/build.sh` may be a generator, require an
 * interpreter this machine lacks, or have side effects unrelated to
 * validating main.
 */
import { runGates } from "../verify.js";

export async function runMainBuild(
  topRoot: string,
  processes?: import("../processes/supervisor.js").ProcessSupervisor,
): Promise<{ ok: boolean; skipped?: boolean; text: string }> {
  const { results, passed } = await runGates(
    [{ command: "gate:build", args: {}, required: true }],
    { root: topRoot, repoRoot: topRoot, ...(processes ? { processes } : {}) },
  );
  const result = results[0];
  return {
    ok: passed,
    ...(result?.warning ? { skipped: true } : {}),
    text: result?.warning ?? result?.output ?? (passed ? "main build passed" : "main build failed"),
  };
}
