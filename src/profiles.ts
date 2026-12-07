import { createHash } from 'node:crypto';
import { apiUrl } from './api';
import { ContextItem, ModelProfile, Session, Settings, TurnModelConfig, TurnSettings } from './types';

/** Matches provider effort names such as high or xhigh; off is reserved for omitting the parameter. */
export const REASONING_EFFORT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

/**
 * Returns a profile with the `default` ID, filled with default values for any field `fields` does
 * not give: the OpenAI API, `gpt-4.1`, provider-default temperature and no reasoning parameters.
 * First-run setup builds the first profile with it, and settings reads use it when the catalog is empty.
 * The result is not validated.
 */
export function defaultProfile(fields: Partial<ModelProfile> = {}): ModelProfile {
  return { id: 'default', name: 'Default', credentialId: 'default', endpointUrl: 'https://api.openai.com/v1',
    apiMode: 'responses', model: 'gpt-4.1', temperature: null, maxContextTokens: null, reasoningSummary: true,
    reasoningEffort: 'off', supportedReasoningEfforts: [], ...fields };
}

/** Validates the profile catalog before it can route requests or select a stored credential. */
export function validateProfiles(raw: unknown): ModelProfile[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('Configure at least one model profile.');
  const ids = new Set<string>();
  return raw.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid model profile.');
    const profile = value as ModelProfile;
    for (const key of ['id', 'credentialId'] as const) {
      if (typeof profile[key] !== 'string' || !identifier.test(profile[key])) throw new Error(`Invalid profile ${key}. Use 1–80 letters, numbers, dots, underscores, or hyphens.`);
    }
    if (ids.has(profile.id)) throw new Error(`Duplicate model profile ID: ${profile.id}.`);
    ids.add(profile.id);

    // Validate routing and generation controls independently for each model.
    if (typeof profile.name !== 'string' || !profile.name.trim()) throw new Error('Enter a profile name.');
    if (typeof profile.model !== 'string' || !profile.model.trim()) throw new Error('Enter a model ID.');
    if (typeof profile.endpointUrl !== 'string' || !['responses', 'chatCompletions'].includes(profile.apiMode)) throw new Error('Invalid profile endpoint or API format.');
    apiUrl(profile.endpointUrl, profile.apiMode);
    if (profile.temperature !== null && (typeof profile.temperature !== 'number' || !Number.isFinite(profile.temperature)
      || profile.temperature < 0 || profile.temperature > 2)) throw new Error('Temperature must be blank or between 0 and 2.');
    if (profile.maxContextTokens !== null && (!Number.isSafeInteger(profile.maxContextTokens) || profile.maxContextTokens < 1)) throw new Error('Maximum context must be blank or a positive safe integer in tokens.');
    if (typeof profile.reasoningSummary !== 'boolean') throw new Error('Invalid profile reasoning summary setting.');

    // An empty list permits only omission; none explicitly asks the provider not to reason.
    if (!Array.isArray(profile.supportedReasoningEfforts) || profile.supportedReasoningEfforts.some(effort => typeof effort !== 'string' || effort === 'off' || !REASONING_EFFORT.test(effort))
      || new Set(profile.supportedReasoningEfforts).size !== profile.supportedReasoningEfforts.length) throw new Error('Invalid supported reasoning efforts.');
    if (profile.reasoningEffort !== 'off' && !profile.supportedReasoningEfforts.includes(profile.reasoningEffort)) throw new Error('Default effort must be one of the profile’s supported reasoning efforts.');

    return { id: profile.id, name: profile.name, credentialId: profile.credentialId,
      endpointUrl: profile.endpointUrl, apiMode: profile.apiMode, model: profile.model,
      temperature: profile.temperature, maxContextTokens: profile.maxContextTokens,
      reasoningSummary: profile.reasoningSummary, reasoningEffort: profile.reasoningEffort,
      supportedReasoningEfforts: [...profile.supportedReasoningEfforts] };
  });
}

/** Resolves a chat's saved profile, falling back to the configured default after profile removal. */
export function selectedProfile(settings: Settings, session?: Session): ModelProfile {
  const profiles = validateProfiles(settings.modelProfiles);
  const fallback = profiles.find(profile => profile.id === settings.defaultProfileId);
  if (!fallback) throw new Error('Select an existing default model profile.');
  return profiles.find(profile => profile.id === session?.modelProfileId) ?? fallback;
}

/**
 * Builds the settings for one whole turn of `session`: the chat's profile over a fresh settings
 * snapshot, with the chat's reasoning effort when the profile supports it.
 */
export function settingsForChat(settings: Settings, session: Session): TurnSettings {
  const profile = selectedProfile(settings, session);
  const effort = session.reasoningEfforts?.[profile.id];
  return { ...settings, ...profile,
    reasoningEffort: effort === 'off' || profile.supportedReasoningEfforts.includes(effort ?? '') ? effort! : profile.reasoningEffort };
}

/** Binds shared credential references to an exact API base so endpoint edits cannot forward a saved key. */
export function profileSecretKey(profile: Pick<ModelProfile, 'credentialId' | 'endpointUrl'>): string {
  const endpoint = apiUrl(profile.endpointUrl, 'responses');
  return `aigent.profile.${profile.credentialId}.${createHash('sha256').update(endpoint).digest('hex')}`;
}

/** Captures the public identity used to label turns and decide whether provider metadata is portable. */
export function turnModelConfig(profile: ModelProfile, effort = profile.reasoningEffort): TurnModelConfig {
  return { profileId: profile.id, profileName: profile.name, credentialId: profile.credentialId, endpointUrl: profile.endpointUrl,
    apiMode: profile.apiMode, model: profile.model, reasoningEffort: effort };
}

/** Retains replay metadata only for history generated by the same endpoint, API format, and model. */
export function portableContext(items: ContextItem[], source: TurnModelConfig | undefined, target: TurnModelConfig): ContextItem[] {
  if (source && source.profileId === target.profileId && source.credentialId === target.credentialId
    && source.model === target.model && source.apiMode === target.apiMode
    && apiUrl(source.endpointUrl, source.apiMode) === apiUrl(target.endpointUrl, target.apiMode)) return items;

  // Rebuild visible messages and paired tool exchanges without opaque reasoning or provider IDs.
  return items.flatMap((item): ContextItem[] => {
    if (item.type === 'message') return [{ type: 'message', role: item.role,
      content: (item.content ?? []).map((part: any) => part.type === 'refusal'
        ? { type: 'refusal', refusal: part.refusal }
        : { type: item.role === 'assistant' ? 'output_text' : part.type,
          ...(part.text !== undefined ? { text: part.text, ...(item.role === 'assistant' ? { annotations: [] } : {}) }
            : { image_url: part.image_url, detail: part.detail }) }) }];
    if (item.type === 'function_call') return [{ type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments }];
    if (item.type === 'function_call_output') return [{ type: 'function_call_output', call_id: item.call_id, output: item.output }];
    return [];
  });
}
