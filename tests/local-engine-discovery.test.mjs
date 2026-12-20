/**
 * Local inference engine discovery tests.
 *
 * vLLM/llama.cpp/SGLang/kTransformers/ComfyUI expose a bare OpenAI-compatible
 * /models listing (id only). Without context/max-token fallbacks those models
 * fail hasListingMetadata and never enter the catalogue, so the TUI shows only
 * Ollama — which reports context through its native /api/show endpoint.
 *
 * No external services: a throwaway HTTP server stands in for the engine.
 * Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openAiCompatibleProvider } from "../dist/models/providers.js";
import { hasListingMetadata } from "../dist/catalogue/refresh.js";
import { loadProviderDefinitions } from "../dist/data.js";

async function bareListingServer() {
  const server = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "local-model", object: "model" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

describe("local inference engine discovery", () => {
  it("ships metadata defaults for every local engine provider", () => {
    const defs = loadProviderDefinitions();
    for (const id of ["vllm", "llamacpp", "sglang", "ktransformers", "comfyui"]) {
      assert.ok(defs[id], `${id} provider missing`);
      assert.ok(defs[id].modes?.includes("local"), `${id} is not a local provider`);
      assert.ok(defs[id].defaultContext > 0, `${id} has no context fallback`);
      assert.ok(defs[id].defaultMaxTokens > 0, `${id} has no max-token fallback`);
    }
  });

  it("a bare /models listing becomes a catalogue-eligible model with fallback metadata", async () => {
    const { server, baseUrl } = await bareListingServer();
    try {
      const provider = openAiCompatibleProvider({
        id: "vllm",
        name: "vLLM",
        baseUrl,
        envKeys: [],
        keyless: true,
        kind: "openai-compatible",
        defaultContext: 32768,
        defaultMaxTokens: 8192,
      });
      await provider.refreshModels({
        allowNetwork: true,
        force: true,
        signal: AbortSignal.timeout(2_000),
        publish: async (publication) => { publication.update?.(); return true; },
      });
      const models = provider.getModels();
      assert.equal(models.length, 1);
      const model = models[0];
      assert.equal(model.contextWindow, 32768);
      assert.equal(model.maxTokens, 8192);
      assert.equal(hasListingMetadata(model), true, "model should pass the catalogue metadata gate");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("bare listings stay ineligible when no fallback is configured", async () => {
    const { server, baseUrl } = await bareListingServer();
    try {
      const provider = openAiCompatibleProvider({
        id: "vllm",
        name: "vLLM",
        baseUrl,
        envKeys: [],
        keyless: true,
        kind: "openai-compatible",
      });
      await provider.refreshModels({
        allowNetwork: true,
        force: true,
        signal: AbortSignal.timeout(2_000),
        publish: async (publication) => { publication.update?.(); return true; },
      });
      const models = provider.getModels();
      assert.equal(models.length, 1);
      assert.equal(hasListingMetadata(models[0]), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
