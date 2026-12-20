import { describe, it, expect } from "bun:test";
import { applyResponseFormat, chainPayload, jsonSchemaFormat, routeResponseFormat } from "../src/providers/response-format.js";

const schema = {
  type: "object",
  properties: {
    scene: { type: "string", enum: ["calm", "heated"] },
    reply: { type: "string", minLength: 1, maxLength: 9000 },
    tags: { type: "array", items: { type: "string", format: "uri" }, minItems: 2 },
    when: { type: "string", format: "nonsense" },
  },
  required: ["scene", "reply", "tags", "when"],
  additionalProperties: false,
};
const rf = { type: "json_schema", json_schema: { name: "rp_reply", strict: true, schema } };

describe("response format routing", () => {
  it("reads only json_schema formats", () => {
    expect(jsonSchemaFormat(rf)).toEqual({ name: "rp_reply", schema, strict: true });
    expect(jsonSchemaFormat({ type: "json_object" })).toBeNull();
    expect(jsonSchemaFormat({ type: "json_schema", json_schema: {} })).toBeNull();
    expect(jsonSchemaFormat({ type: "json_schema", json_schema: { schema, strict: false } })).toEqual({ name: "reply", schema, strict: false });
  });

  it("leaves chat-completions params as they are", () => {
    const params = { top_k: 20, response_format: rf };
    const r = routeResponseFormat("openai-completions", params);
    expect(r.params).toBe(params);
    expect(r.onPayload).toBeUndefined();
    expect(routeResponseFormat("anthropic-messages", { top_k: 20 })).toEqual({ params: { top_k: 20 } });
    expect(routeResponseFormat("anthropic-messages", undefined)).toEqual({ params: undefined });
  });

  it("moves the schema onto the Responses text format, keeping verbosity", () => {
    for (const api of ["openai-codex-responses", "openai-responses", "azure-openai-responses"]) {
      const r = routeResponseFormat(api, { top_p: 0.9, response_format: rf });
      expect(r.params).toEqual({ top_p: 0.9 });
      const payload = r.onPayload!({ model: "m", text: { verbosity: "low" }, response_format: rf }) as Record<string, unknown>;
      expect(payload.response_format).toBeUndefined();
      expect(payload.text).toEqual({ verbosity: "low", format: { type: "json_schema", name: "rp_reply", schema, strict: true } });
    }
  });

  it("writes Anthropic output_config.format next to effort, without keywords it rejects", () => {
    const r = routeResponseFormat("anthropic-messages", { response_format: rf });
    expect(r.params).toBeUndefined();
    const payload = r.onPayload!({ output_config: { effort: "high" } }) as { output_config: { effort: string; format: { type: string; schema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } } } };
    expect(payload.output_config.effort).toBe("high");
    expect(payload.output_config.format.type).toBe("json_schema");
    const sent = payload.output_config.format.schema;
    expect(sent.properties.scene).toEqual({ type: "string", enum: ["calm", "heated"] });
    expect(sent.properties.reply).toEqual({ type: "string" });
    expect(sent.properties.tags).toEqual({ type: "array", items: { type: "string", format: "uri" } });
    expect(sent.properties.when).toEqual({ type: "string" });
    expect(sent.required).toEqual(schema.required);
    expect(sent.additionalProperties).toBe(false);
    // the caller's schema is not changed
    expect(schema.properties.reply.minLength).toBe(1);
  });

  it("sets Google JSON output in the generation config", () => {
    for (const api of ["google-generative-ai", "google-vertex"]) {
      const payload = applyResponseFormat(api, { model: "g", config: { temperature: 1 } }, jsonSchemaFormat(rf)!) as { config: Record<string, unknown> };
      expect(payload.config).toEqual({ temperature: 1, responseMimeType: "application/json", responseJsonSchema: schema });
    }
  });

  it("drops the format where the transport has no schema output", () => {
    const r = routeResponseFormat("bedrock-converse-stream", { response_format: rf, top_k: 5 });
    expect(r.params).toEqual({ top_k: 5 });
    const payload = r.onPayload!({ inferenceConfig: {} });
    expect(payload).toEqual({ inferenceConfig: {} });
    expect(routeResponseFormat("anthropic-messages", { response_format: { type: "json_object" } })).toEqual({ params: undefined });
  });

  it("chains after an earlier payload rewrite", () => {
    const seen: string[] = [];
    const a = (p: unknown) => { seen.push("a"); return p; };
    const b = (p: unknown) => { seen.push("b"); return p; };
    chainPayload(a, b)!({});
    expect(seen).toEqual(["a", "b"]);
    expect(chainPayload(a, undefined)).toBe(a);
    expect(chainPayload(undefined, b)).toBe(b);
  });
});
