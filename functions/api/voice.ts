export interface Env {
  AI: Ai;
  ELEVENLABS_API_KEY: string;
  POKEAPIKEY?: string;
  POKE_API_KEY?: string;
  POKE_SOURCE?: string;
  POKE_WEBHOOK_URL?: string;
  STATUS_BRIDGE_URL?: string;
}

const VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
const MODEL_ID = 'eleven_multilingual_v2';
const OUTPUT_FORMAT = 'mp3_44100_128';
const DEFAULT_POKE_URL = 'https://poke.com/api/v1/inbound/api-message';
const DEFAULT_STATUS_BRIDGE_URL = 'https://poke-agent-bridge.perez-jg22.workers.dev/status';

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

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function base64ToArrayBuffer(input: string): ArrayBuffer {
  const raw = atob(input);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

function toPreview(value: unknown, max = 600): string {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function postStatusBridgeLog(env: Env, requestId: string, stage: string, details: Record<string, unknown>): Promise<void> {
  const body = {
    agent: 'poke-voice-web',
    status: 'working',
    task: stage,
    details: {
      requestId,
      stage,
      ...details,
    },
  };

  const urls = [env.STATUS_BRIDGE_URL || DEFAULT_STATUS_BRIDGE_URL, 'https://poke-agent-bridge.perez-jg22.workers.dev/api/status'];

  for (const url of urls) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (response.ok) return;
      if (response.status < 500) return;
    } catch {
      // Try the fallback URL, then give up quietly.
    }
  }
}

async function sendToPoke(message: string, env: Env, requestId: string): Promise<string> {
  const apiKey = getPokeApiKey(env);
  if (!apiKey) {
    console.log('[poke-voice-web]', requestId, 'missing Poke API key; bypassing Poke webhook');
    return `Transcribed: ${message}`;
  }

  const url = env.POKE_WEBHOOK_URL || DEFAULT_POKE_URL;
  console.log('[poke-voice-web]', requestId, 'sending transcript to Poke', {
    url,
    source: env.POKE_SOURCE || 'poke-voice-web',
    transcript: message,
  });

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

  const responseBody = await readBodyText(response.clone());
  console.log('[poke-voice-web]', requestId, 'Poke webhook response', {
    status: response.status,
    ok: response.ok,
    contentType: response.headers.get('content-type') || '',
    body: responseBody,
  });

  if (!response.ok) {
    return `Poke webhook error ${response.status}. ${message}`;
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      const data = JSON.parse(responseBody);
      return extractText(data) || message;
    } catch (error) {
      console.log('[poke-voice-web]', requestId, 'failed to parse Poke JSON response', {
        error: error instanceof Error ? error.message : String(error),
        body: responseBody,
      });
      return message;
    }
  }

  return responseBody.trim() || message;
}

async function synthesize(text: string, env: Env, requestId: string, metadata: { transcript: string; reply: string; contentType: string }): Promise<Response> {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream?output_format=${encodeURIComponent(OUTPUT_FORMAT)}`;
  console.log('[poke-voice-web]', requestId, 'synthesizing reply with ElevenLabs', { url, text });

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

  console.log('[poke-voice-web]', requestId, 'ElevenLabs response', {
    status: response.status,
    ok: response.ok,
    contentType: response.headers.get('content-type') || '',
  });

  if (!response.ok || !response.body) {
    const errorText = await readBodyText(response.clone());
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
      'X-Poke-Transcript': metadata.transcript,
      'X-Poke-Response': metadata.reply,
    },
  });
}

async function readIncomingAudio(request: Request): Promise<{ audio: ArrayBuffer; contentType: string }> {
  const contentType = request.headers.get('content-type') || '';

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    const audioField = formData.get('audio');
    if (audioField instanceof Blob) {
      return {
        audio: await audioField.arrayBuffer(),
        contentType: audioField.type || contentType,
      };
    }
    if (typeof audioField === 'string' && audioField.trim()) {
      return {
        audio: base64ToArrayBuffer(audioField.trim()),
        contentType: 'application/octet-stream',
      };
    }
    throw new Error('No audio received.');
  }

  if (contentType.includes('application/json')) {
    const payload = await request.json<Record<string, unknown>>();
    const audioValue = payload?.audio;

    if (typeof audioValue === 'string' && audioValue.trim()) {
      return {
        audio: base64ToArrayBuffer(audioValue.trim()),
        contentType: 'application/octet-stream',
      };
    }

    if (audioValue && typeof audioValue === 'object' && 'body' in audioValue) {
      const body = (audioValue as { body?: unknown; contentType?: unknown }).body;
      const embeddedContentType = (audioValue as { contentType?: unknown }).contentType;

      if (body instanceof ArrayBuffer) {
        return {
          audio: body,
          contentType: typeof embeddedContentType === 'string' ? embeddedContentType : 'application/octet-stream',
        };
      }

      if (body instanceof Blob) {
        return {
          audio: await body.arrayBuffer(),
          contentType: body.type || (typeof embeddedContentType === 'string' ? embeddedContentType : 'application/octet-stream'),
        };
      }
    }

    throw new Error('No audio received.');
  }

  return {
    audio: await request.arrayBuffer(),
    contentType,
  };
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const requestId = crypto.randomUUID();
  try {
    const { audio, contentType } = await readIncomingAudio(context.request);

    if (audio.byteLength === 0) {
      return Response.json({ error: 'No audio received.' }, { status: 400 });
    }

    console.log('[poke-voice-web]', requestId, 'received audio', { bytes: audio.byteLength, contentType });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'received-audio', {
      bytes: audio.byteLength,
      contentType,
    }));

    const audioBlob = new Blob([audio], {
      type: contentType || 'audio/wav',
    });

    console.log('[poke-voice-web]', requestId, 'sending audio to Whisper', {
      contentType: audioBlob.type,
      bytes: audio.byteLength,
    });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'whisper-start', {
      bytes: audio.byteLength,
      contentType: audioBlob.type,
    }));

    const transcription = await context.env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: {
        body: audioBlob,
        contentType: audioBlob.type || 'audio/wav',
      },
      task: 'transcribe',
    });

    console.log('[poke-voice-web]', requestId, 'Whisper raw result', transcription);

    const transcript = extractText(transcription) || '';
    console.log('[poke-voice-web]', requestId, 'Whisper extracted transcript', { transcript });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'whisper-complete', {
      transcript: toPreview(transcript),
      raw: toPreview(transcription),
    }));

    if (!transcript) {
      const error = 'Transcription returned no text.';
      context.waitUntil(postStatusBridgeLog(context.env, requestId, 'error', { error }));
      return Response.json({ error }, { status: 502 });
    }

    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'poke-webhook-start', {
      transcript: toPreview(transcript),
    }));
    const reply = await sendToPoke(transcript, context.env, requestId);
    console.log('[poke-voice-web]', requestId, 'Poke response text selected for synthesis', { reply });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'poke-webhook-complete', {
      reply: toPreview(reply),
    }));

    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'elevenlabs-start', {
      transcript: toPreview(transcript),
      reply: toPreview(reply),
    }));
    const response = await synthesize(reply, context.env, requestId, {
      transcript,
      reply,
      contentType: 'audio/mpeg',
    });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'elevenlabs-complete', {
      reply: toPreview(reply),
      responseContentType: response.headers.get('content-type') || 'audio/mpeg',
    }));

    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log('[poke-voice-web]', requestId, 'request failed', { message });
    context.waitUntil(postStatusBridgeLog(context.env, requestId, 'error', { message }));
    return Response.json({ error: message }, { status: 500 });
  }
};
