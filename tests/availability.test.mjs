/**
 * Error classification for provider routing failures.
 *
 * A guardrail/ZDR filter on one OpenRouter endpoint must rotate to another
 * model, not fail the run and not permanently veto a healthy catalogue row.
 * Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { classifyError } from "../dist/availability.js";

const GUARDRAIL_404 = `404: {"message":"0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\\nZDR violation (guardrail): 1 endpoint excluded; configurable at https://openrouter.ai/workspaces/default/guardrails","code":404,"metadata":{"input_endpoint_count":1,"ineligibility_reasons":[{"reason":"zdr-violation-by-guardrail","endpoint_count":1,"configure_url":"https://openrouter.ai/workspaces/default/guardrails"}],"routing_funnel":[{"step":"Initial Endpoints","endpoint_count":1}],"failed_routing_step":"Filter by Guardrails"}}`;

describe("classifyError — provider routing guardrails", () => {
  it("rotates past an OpenRouter ZDR guardrail 404 without vetoing the model", () => {
    const result = classifyError(GUARDRAIL_404);
    assert.equal(result.kind, "missing-model");
    assert.equal(result.retryable, true);
    assert.equal(result.permanent, undefined);
    assert.equal(result.target, "model");
    assert.equal(result.disableProvider, false);
    assert.equal(result.needsAuth, false);
  });

  it("treats a data-policy endpoint filter as a model-scoped retry", () => {
    const result = classifyError(
      '404: {"message":"0 endpoints out of 2 requested are available matching your data policy", "code":404}',
    );
    assert.equal(result.retryable, true);
    assert.equal(result.permanent, undefined);
    assert.equal(result.target, "model");
  });

  it("still treats a genuinely dead model as permanent", () => {
    const result = classifyError("404: model not found");
    assert.equal(result.kind, "missing-model");
    assert.equal(result.retryable, false);
    assert.equal(result.permanent, true);
  });

  it("still treats an end-of-life model as permanent", () => {
    const result = classifyError("410: end of life");
    assert.equal(result.permanent, true);
  });

  it("still classifies a guardrail budget failure as funds", () => {
    const result = classifyError("402: guardrail_budget exceeded");
    assert.equal(result.kind, "funds");
    assert.equal(result.retryable, true);
  });
});
