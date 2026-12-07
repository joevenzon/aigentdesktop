import { apiUrl } from './api';
import { defaultProfile, validateProfiles } from './profiles';
import type { ModelProfile } from './types';

/** The few choices first-run setup asks for (E3). */
export interface SetupInput {
  endpointUrl: string;
  apiMode: ModelProfile['apiMode'];
  model: string;
}

/** Outcome of a connection test. `ok` with a `warning` means the endpoint answered but something looks off. */
export interface ConnectionResult { ok: boolean; message: string; warning?: boolean }

/** Builds and validates the first model profile from setup choices. Throws a user-facing error for invalid input. */
export function setupProfile(input: SetupInput): ModelProfile {
  if (typeof input.model !== 'string' || !input.model.trim()) throw new Error('Enter a model ID.');
  if (!['responses', 'chatCompletions'].includes(input.apiMode)) throw new Error('Select a valid API format.');
  apiUrl(input.endpointUrl, input.apiMode);
  const profile = defaultProfile({ endpointUrl: input.endpointUrl.trim(), apiMode: input.apiMode, model: input.model.trim() });
  return validateProfiles([profile])[0]!;
}

/**
 * Checks that an endpoint is reachable and accepts the key, by listing its models (`GET <endpoint>/models`),
 * which costs no tokens. A missing model in the list is only a warning, because some providers do not list
 * every model. Never throws; failures are described in the result.
 */
export async function testConnection(input: SetupInput, apiKey: string, fetcher: typeof fetch = fetch,
  timeoutMs = 15_000): Promise<ConnectionResult> {
  let url: URL;
  try {
    setupProfile(input);
    url = new URL(input.endpointUrl.trim());
    url.pathname = url.pathname.replace(/\/(responses|chat\/completions)\/?$/, '').replace(/\/$/, '') + '/models';
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  // Send the key only when one was entered; local endpoints often need none.
  let response: Response;
  try {
    response = await fetcher(url.toString(), { method: 'GET', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', ...(apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {}) } });
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? 'the request timed out' : error instanceof Error ? error.message : String(error);
    return { ok: false, message: `Could not reach ${url.origin}: ${reason}.` };
  }

  // Explain the common failures in terms of what to change.
  if (response.status === 401 || response.status === 403) return { ok: false, message: 'The endpoint rejected the API key.' };
  if (response.status === 404) return { ok: true, warning: true, message: 'The endpoint answered, but does not list models. Check the URL if chat fails.' };
  if (!response.ok) return { ok: false, message: `The endpoint answered with HTTP ${response.status}.` };

  // An OpenAI-style list lets us confirm the model ID.
  try {
    const body = await response.json() as { data?: Array<{ id?: unknown }> };
    const ids = Array.isArray(body.data) ? body.data.map(model => model.id).filter((id): id is string => typeof id === 'string') : [];
    if (ids.length && !ids.includes(input.model.trim())) {
      return { ok: true, warning: true, message: `Connected, but the endpoint does not list the model “${input.model.trim()}”.` };
    }
  } catch { /* A non-JSON success still proves the endpoint is reachable. */ }
  return { ok: true, message: 'Connected.' };
}
