import type { Auth } from 'firebase/auth';
import { signInAnonymously, initializeAuth, inMemoryPersistence } from 'firebase/auth';
import { initializeApp } from 'firebase/app';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';

export function createAIClient(auth: Auth) {
  let signIn: Promise<unknown> | undefined;
  let guestAuth: Auth | undefined;
  async function request(body: object) {
    const status = await fetch('/api/ai').then(r => r.json()).catch(() => ({enabled:false}));
    if (!status.enabled) throw new Error('AI tools are currently unavailable. Your saved case data and manual tools still work.');
    await auth.authStateReady();
    let identity = auth.currentUser;
    if (!identity) {
      // AI guest auth must not trigger the main app's opt-in cloud sync.
      guestAuth ??= initializeAuth(initializeApp(auth.app.options, 'recovery-hub-ai-guest'), {persistence:inMemoryPersistence});
      if (!guestAuth.currentUser) {
        signIn ??= signInAnonymously(guestAuth).finally(() => { signIn = undefined; });
        await signIn;
      }
      identity = guestAuth.currentUser;
    }
    const token = await identity!.getIdToken();
    const serialized = JSON.stringify(body);
    if (new Blob([serialized]).size > 4_000_000) throw new Error('Document too large. Please use a file under 2.8 MB.');
    const response = await fetch('/api/ai', {
      method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`}, body:serialized,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'AI is temporarily unavailable. Please try again later.');
    return data;
  }
  return {
    models:{generateContent:(params:GenerateContentParameters):Promise<GenerateContentResponse> => request({action:'generate',request:params})},
    liveToken:():Promise<{token:string,model:string}> => request({action:'live-token'}),
  };
}
