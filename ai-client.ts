import type { Auth } from 'firebase/auth';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';

export function createAIClient(auth: Auth) {
  async function request(body: object) {
    const serialized = JSON.stringify(body);
    if (new Blob([serialized]).size > 4_400_000) {
      throw new Error('This file is too large for AI analysis. Select a file under 3 MB or a shorter excerpt.');
    }

    await auth.authStateReady();
    const identity = auth.currentUser;
    async function post(refresh = false) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (identity) headers.Authorization = `Bearer ${await identity.getIdToken(refresh)}`;
      return fetch('/api/ai', {
        method: 'POST',
        headers,
        body: serialized,
        signal: AbortSignal.timeout(95_000),
      });
    }
    // Signed-out requests use the deployment's guest limit without creating a Firebase account.
    let response = await post();
    if (response.status === 401 && identity) response = await post(true);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'AI is temporarily unavailable. Please try again.');
    return data;
  }

  return {
    models: {generateContent: (params: GenerateContentParameters): Promise<GenerateContentResponse> =>
      request({action: 'generate', request: params})},
    liveToken: (): Promise<{token: string, model: string}> => request({action: 'live-token'}),
  };
}
