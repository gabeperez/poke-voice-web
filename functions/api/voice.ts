export interface Env {
  AI: Ai;
  ELEVENLABS_API_KEY: string;
  POKEAPIKEY?: string;
  POKE_API_KEY?: string;
  POKE_SOURCE?: string;
  POKE_WEBHOOK_URL?: string;
}

const VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
const MODEL_ID = 'eleven_multilingual_v2';
const OUTPUT_FORMAT = 'mp3_44100_128';
const DEFAULT_POKE_URL = 'https://poke.com/api/v1/inbound/api-message';

function asBytes(arrayBuffer: ArrayBuffer): number[] {
  return [...new Uint8Array(arrayBuffer)];
}

function extractText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const direct = record.text || record.reply || record.response || record.message;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  for (const key of ['result', 'data', 'output']) {
    const nested = record[key];
    const text = extractText(nested);
    if (text) return text;
  }
  return undefined;
}

function getPokeApiKey(env: Env): string | undefined {
  return env.POKEAPIKEY || env.POKE_API_KEY;
}

async function sendToPoke(message: string, env: Env): Promise<string> {
  const apiKey = getPokeApiKey(env);
  if (!apiKey) {
    console.log('[poke-voice-web] missing Poke API key; bypassing Poke webhook');
    return `Transcribed: ${message}`;
  }

  const url = env.POKE_WEBHOOK_URL || DEFAULT_POKE_URL;
  console.log('[poke-voice-web] sending transcript to Poke', { url, source: env.POKE_SOURCE || 'poke-voice-web' });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
      'x-poke-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: `[poke-voice-web] ${message}`,
      source: env.POKE_SOURCE || 'poke-voice-web',
    }),
  });

  console.log('[poke-voice-web] Poke webhook response', { status: response.status, ok: response.ok, contentType: response.headers.get('content-type') || '' });

  if (!response.ok) {
    return `Poke webhook error ${response.status}. ${message}`;
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await response.json();
    return extractText(data) || message;
  }

  const text = await response.text();
  return text.trim() || message;
}

async function synthesize(text: string, env: Env): Promise<Response> {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream?output_format=${encodeURIComponent(OUTPUT_FORMAT)}`;
  console.log('[poke-voice-web] synthesizing reply with ElevenLabs', { url });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key': env.ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text,
      model_id: MODEL_ID,
    }),
  });

  console.log('[poke-voice-web] ElevenLabs response', { status: response.status, ok: response.ok, contentType: response.headers.get('content-type') || '' });

  if (!response.ok || !response.body) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`ElevenLabs failed (${response.status}): ${errorText || 'No audio returned'}`);
  }

  const audio = await response.arrayBuffer();
  if (audio.byteLength === 0) {
    throw new Error('ElevenLabs returned empty audio.');
  }

  return new Response(audio, {
    status: 200,
    headers: {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audio.byteLength),
      'Cache-Control': 'no-store',
    },
  });
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    const contentType = context.request.headers.get('content-type') || '';
    let audio: ArrayBuffer;

    if (contentType.includes('application/json')) {
      const payload = await context.request.json<{ audio?: string }>();
      if (!payload?.audio) {
        return Response.json({ error: 'No audio received.' }, { status: 400 });
      }
      const raw = atob(payload.audio);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      audio = bytes.buffer;
    } else {
      audio = await context.request.arrayBuffer();
    }

    if (audio.byteLength === 0) {
      return Response.json({ error: 'No audio received.' }, { status: 400 });
    }

    console.log('[poke-voice-web] received audio', { bytes: audio.byteLength, contentType });

    const transcription = await context.env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: asBytes(audio),
      task: 'transcribe',
    });

    console.log('[poke-voice-web] transcription result', transcription);

    const transcript = extractText(transcription);
    if (!transcript) {
      return Response.json({ error: 'Transcription returned no text.' }, { status: 502 });
    }

    const reply = await sendToPoke(transcript, context.env);
    console.log('[poke-voice-web] reply text', reply);
    return await synthesize(reply, context.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log('[poke-voice-web] request failed', { message });
    return Response.json({ error: message }, { status: 500 });
  }
};
