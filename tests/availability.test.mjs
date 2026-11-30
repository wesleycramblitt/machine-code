/**
 * Error classification for provider routing failures.
 *
 * A guardrail/ZDR filter on one OpenRouter endpoint must rotate to another
 * model, not fail the run and not permanently veto a healthy catalogue row.
 * Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { classifyError, isProviderWideLimit } from "../dist/availability.js";

const GUARDRAIL_404 = `404: {"message":"0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\\nZDR violation (guardrail): 1 endpoint excluded; configurable at https://openrouter.ai/workspaces/default/guardrails","code":404,"metadata":{"input_endpoint_count":1,"ineligibility_reasons":[{"reason":"zdr-violation-by-guardrail","endpoint_count":1,"configure_url":"https://openrouter.ai/workspaces/default/guardrails"}],"routing_funnel":[{"step":"Initial Endpoints","endpoint_count":1}],"failed_routing_step":"Filter by Guardrails"}}`;

const UPSTREAM_429 = `429: {"message":"Provider returned error","code":429,"metadata":{"raw":"google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream. Please retry shortly, or add your own provider key to use your own limits: https://openrouter.ai/workspaces/default/byok","provider_name":"Google AI Studio","is_byok":false,"provider_error_code":"429","limit_source":"upstream_provider_shared_pool","remedy_hint":"Retry shortly, add your own provider key to use your own limits (https://openrouter.ai/workspaces/default/byok), or route to another provider with provider routing: https://openrouter.ai/docs/features/provider-routing."}}`;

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

describe("classifyError — upstream rate limit scope", () => {
  it("keeps one model's upstream 429 model-scoped despite BYOK/workspace URLs", () => {
    const result = classifyError(UPSTREAM_429);
    assert.equal(result.kind, "rate-limit-model");
    assert.equal(result.retryable, true);
    assert.equal(result.target, "model");
    assert.equal(isProviderWideLimit(UPSTREAM_429), false);
  });

  it("still escalates an explicit workspace/account limit to the provider", () => {
    for (const message of [
      "429: workspace rate limit exceeded",
      "429: organization quota reached",
      "429: provider-wide rate limit",
    ]) {
      assert.equal(classifyError(message).kind, "rate-limit-provider", message);
      assert.equal(isProviderWideLimit(message), true, message);
    }
  });
});
