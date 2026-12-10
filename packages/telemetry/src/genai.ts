/**
 * Attribute names from the OpenTelemetry GenAI semantic conventions, copied here as constants because
 * the conventions are still experimental (the `@opentelemetry/semantic-conventions/incubating`
 * constants move between releases). Checked against `@opentelemetry/semantic-conventions` 1.45.0:
 * `gen_ai.provider.name` replaced the deprecated `gen_ai.system`, and `gen_ai.usage.input_tokens` /
 * `output_tokens` replaced `prompt_tokens` / `completion_tokens`.
 */
export const OPERATION_NAME = 'gen_ai.operation.name';
export const PROVIDER_NAME = 'gen_ai.provider.name';
export const REQUEST_MODEL = 'gen_ai.request.model';
export const RESPONSE_MODEL = 'gen_ai.response.model';
export const REQUEST_MAX_TOKENS = 'gen_ai.request.max_tokens';
export const RESPONSE_FINISH_REASONS = 'gen_ai.response.finish_reasons';
export const USAGE_INPUT_TOKENS = 'gen_ai.usage.input_tokens';
export const USAGE_OUTPUT_TOKENS = 'gen_ai.usage.output_tokens';
export const TOOL_NAME = 'gen_ai.tool.name';
export const TOOL_CALL_ID = 'gen_ai.tool.call.id';
export const TOOL_TYPE = 'gen_ai.tool.type';
/** Opt-in content attributes (only with OTEL_CAPTURE_CONTENT, and redacted). */
export const INPUT_MESSAGES = 'gen_ai.input.messages';
export const OUTPUT_MESSAGES = 'gen_ai.output.messages';

/** Well-known values of `gen_ai.operation.name`. */
export const OPERATION_CHAT = 'chat';
export const OPERATION_EXECUTE_TOOL = 'execute_tool';
