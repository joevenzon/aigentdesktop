import { ContextItem, JsonRecord, ModelProfile, Settings, TurnSettings } from '../src/types';

/** The test model profile: a fake endpoint and model with medium reasoning. */
export const profile: ModelProfile = {
  id: 'default', name: 'Default', credentialId: 'default',
  endpointUrl: 'https://example.test/v1', apiMode: 'responses', model: 'test-model', temperature: null,
  maxContextTokens: null, reasoningEffort: 'medium', reasoningSummary: true, supportedReasoningEfforts: ['medium']
};

/** Shared settings whose only profile is {@link profile}. */
export const settings: Settings = {
  modelProfiles: [profile], defaultProfileId: 'default',
  theme: 'system', expandDetails: false, maxIterations: 10,
  collapseDetailsOnComplete: false, showOtherWorkspaceChats: false,
  requestTimeoutSeconds: 30, maxToolResultChars: 20000, systemPrompt: 'Test instructions', mcpServers: {},
  permission: 'ask', permissionMode: 'normal',
  reviewerModel: '', reviewerEndpointUrl: '', reviewerApiMode: 'inherit', reviewerTimeoutSeconds: 30
};

/** Settings for one turn with {@link profile}, as the API client and agent loop receive them. */
export const turnSettings: TurnSettings = {
  ...settings, endpointUrl: profile.endpointUrl, apiMode: profile.apiMode, model: profile.model,
  temperature: profile.temperature, maxContextTokens: profile.maxContextTokens,
  reasoningEffort: profile.reasoningEffort, reasoningSummary: profile.reasoningSummary
};
export const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=';
export function sse(events: (JsonRecord | string)[], chunkSize = 11): Response {
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) controller.enqueue(bytes.slice(offset, offset + chunkSize));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
export const outputMessage = (text: string): ContextItem => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
