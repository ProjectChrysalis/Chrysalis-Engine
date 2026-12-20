/**
 * A chat-completions style `response_format` asked for in sampler params,
 * carried to the request field each transport reads. Endpoints that take the
 * OpenAI shape get it as is; the others get it rewritten onto their own
 * payload, or dropped where the transport has no schema output.
 */

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export interface JsonSchemaFormat {
  name: string;
  schema: Rec;
  strict: boolean;
  description?: string;
}

/** Transports whose sampler params reach the wire verbatim and read `response_format` there. */
const PASS_THROUGH = new Set(["openai-completions"]);
const RESPONSES = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);
const GOOGLE = new Set(["google-generative-ai", "google-vertex"]);

/** Keywords Anthropic's schema output rejects. */
const ANTHROPIC_DROP = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "maxItems", "uniqueItems", "minProperties", "maxProperties",
  "patternProperties", "propertyNames", "contains", "minContains", "maxContains",
]);
const ANTHROPIC_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"]);

/** The json_schema format in a `response_format` value, or null for anything else. */
export function jsonSchemaFormat(value: unknown): JsonSchemaFormat | null {
  if (!isRec(value) || value.type !== "json_schema" || !isRec(value.json_schema)) return null;
  const js = value.json_schema;
  if (!isRec(js.schema)) return null;
  return {
    name: typeof js.name === "string" && js.name ? js.name : "reply",
    schema: js.schema,
    strict: js.strict !== false,
    ...(typeof js.description === "string" && js.description ? { description: js.description } : {}),
  };
}

function stripForAnthropic(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripForAnthropic);
  if (!isRec(node)) return node;
  const out: Rec = {};
  for (const [k, v] of Object.entries(node)) {
    if (ANTHROPIC_DROP.has(k)) continue;
    if (k === "minItems" && v !== 0 && v !== 1) continue;
    if (k === "format" && (typeof v !== "string" || !ANTHROPIC_FORMATS.has(v))) continue;
    // property maps and definition maps hold schemas keyed by name, not keywords
    if ((k === "properties" || k === "$defs" || k === "definitions") && isRec(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, stripForAnthropic(s)]));
      continue;
    }
    out[k] = typeof v === "object" && v !== null ? stripForAnthropic(v) : v;
  }
  return out;
}

/** Writes the format onto a transport payload. Mutates and returns it. */
export function applyResponseFormat(api: string, payload: unknown, format: JsonSchemaFormat): unknown {
  if (!isRec(payload)) return payload;
  delete payload.response_format;
  if (RESPONSES.has(api)) {
    payload.text = {
      ...(isRec(payload.text) ? payload.text : {}),
      format: {
        type: "json_schema",
        name: format.name,
        schema: format.schema,
        strict: format.strict,
        ...(format.description ? { description: format.description } : {}),
      },
    };
  } else if (api === "anthropic-messages") {
    payload.output_config = {
      ...(isRec(payload.output_config) ? payload.output_config : {}),
      format: { type: "json_schema", schema: stripForAnthropic(format.schema) },
    };
  } else if (GOOGLE.has(api)) {
    payload.config = {
      ...(isRec(payload.config) ? payload.config : {}),
      responseMimeType: "application/json",
      responseJsonSchema: format.schema,
    };
  }
  return payload;
}

/**
 * Splits a json_schema `response_format` out of sampler params for transports
 * that do not read it there. Returns the params to send and, when one was
 * taken out, the payload rewrite that places it.
 */
export function routeResponseFormat(api: string, params: Rec | undefined): {
  params: Rec | undefined;
  onPayload?: (payload: unknown) => unknown;
} {
  if (!params || !("response_format" in params) || PASS_THROUGH.has(api)) return { params };
  const { response_format: rf, ...rest } = params;
  const format = jsonSchemaFormat(rf);
  const left = Object.keys(rest).length ? rest : undefined;
  if (!format) return { params: left };
  return { params: left, onPayload: (payload) => applyResponseFormat(api, payload, format) };
}

/** Runs `next` after an existing payload rewrite. */
export function chainPayload(
  first: ((payload: unknown) => unknown) | undefined,
  next: ((payload: unknown) => unknown) | undefined,
): ((payload: unknown) => unknown) | undefined {
  if (!next) return first;
  if (!first) return next;
  return (payload) => next(first(payload) ?? payload);
}
