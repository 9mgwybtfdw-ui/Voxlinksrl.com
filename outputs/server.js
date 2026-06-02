const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;

loadEnv(path.join(ROOT, '.env'));

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || '';
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
const ELEVENLABS_STS_MODEL_ID = process.env.ELEVENLABS_STS_MODEL_ID
  || process.env.ELEVENLABS_MODEL_ID
  || 'eleven_multilingual_sts_v2';
const ELEVENLABS_STABILITY = Number(process.env.ELEVENLABS_STABILITY || 0.32);
const ELEVENLABS_SIMILARITY_BOOST = Number(process.env.ELEVENLABS_SIMILARITY_BOOST || 0.96);
const ELEVENLABS_STYLE = Number(process.env.ELEVENLABS_STYLE || 0.08);
const ELEVENLABS_SPEAKER_BOOST = String(process.env.ELEVENLABS_SPEAKER_BOOST || 'true') !== 'false';
const ELEVENLABS_SPEED = Number(process.env.ELEVENLABS_SPEED || 1);
const DUBBING_POLL_TIMEOUT_MS = Number(process.env.DUBBING_POLL_TIMEOUT_MS || 120000);
const DUBBING_POLL_INTERVAL_MS = Number(process.env.DUBBING_POLL_INTERVAL_MS || 2500);
const ALLOW_TRANSLATION_FALLBACK = String(process.env.ALLOW_TRANSLATION_FALLBACK || 'false') === 'true';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/voices') {
    return handleGetVoices(res);
  }
  if (req.method === 'POST' && req.url === '/api/speech-to-speech') {
    return handleSpeechToSpeech(req, res);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Metodo non consentito' });
  }

  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Dubnote live su http://localhost:${PORT}`);
});

async function handleGetVoices(res) {
  if (!ELEVENLABS_API_KEY) {
    return sendJson(res, 500, { error: 'Manca ELEVENLABS_API_KEY nel file .env' });
  }

  try {
    const voicesRes = await fetch('https://api.elevenlabs.io/v1/voices', {
      method: 'GET',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        Accept: 'application/json'
      }
    });

    const payload = await voicesRes.json().catch(() => ({}));
    if (!voicesRes.ok) {
      const rawError = payload.detail?.message || payload.error || 'Errore nel recupero voci';
      const missingVoicesRead = String(rawError).includes('voices_read');
      if (missingVoicesRead) {
        return sendJson(res, 200, {
          voices: [
            {
              voice_id: ELEVENLABS_VOICE_ID,
              name: 'Voce predefinita',
              category: 'default'
            }
          ],
          warning: 'API key senza permesso voices_read: uso voce predefinita.'
        });
      }
      return sendJson(res, voicesRes.status, { error: rawError });
    }

    const voices = Array.isArray(payload.voices)
      ? payload.voices.map((v) => ({
          voice_id: v.voice_id,
          name: v.name || v.voice_id,
          category: v.category || 'custom'
        }))
      : [];

    return sendJson(res, 200, { voices });
  } catch (err) {
    return sendJson(res, 500, { error: `Errore server: ${err.message}` });
  }
}

async function handleSpeechToSpeech(req, res) {
  if (!ELEVENLABS_API_KEY) {
    return sendJson(res, 500, { error: 'Manca ELEVENLABS_API_KEY nel file .env' });
  }

  try {
    const body = await readJsonBody(req);
    const audioBase64 = String(body.audioBase64 || '').trim();
    const mimeType = String(body.mimeType || 'audio/wav');
    const voiceId = String(body.voiceId || ELEVENLABS_VOICE_ID).trim();
    const sourceLanguage = normalizeLanguageCode(body.sourceLanguage || 'auto');
    const targetLanguage = normalizeLanguageCode(body.targetLanguage || sourceLanguage);

    if (!audioBase64) {
      return sendJson(res, 400, { error: 'Audio registrato mancante' });
    }
    if (!voiceId) {
      return sendJson(res, 400, { error: 'Voice ID mancante' });
    }

    const audioBuffer = Buffer.from(audioBase64, 'base64');

    if (targetLanguage && targetLanguage !== sourceLanguage) {
      const translated = await tryDubbingTranslation(res, audioBuffer, mimeType, sourceLanguage, targetLanguage);
      if (translated.handled) return;
      if (!ALLOW_TRANSLATION_FALLBACK) {
        return sendJson(res, translated.status || 403, { error: translated.error });
      }
    }

    return handleSpeechToSpeechAudio(res, audioBuffer, mimeType, voiceId, targetLanguage !== sourceLanguage);
  } catch (err) {
    return sendJson(res, 500, { error: `Errore server: ${err.message}` });
  }
}

async function handleSpeechToSpeechAudio(res, audioBuffer, mimeType, voiceId, usedFallback = false) {
    const audioBlob = new Blob([audioBuffer], { type: mimeType });
    const formData = new FormData();
    formData.append('audio', audioBlob, getAudioFilename(mimeType));
    formData.append('model_id', ELEVENLABS_STS_MODEL_ID);
    formData.append('voice_settings', JSON.stringify({
      stability: ELEVENLABS_STABILITY,
      similarity_boost: ELEVENLABS_SIMILARITY_BOOST,
      style: ELEVENLABS_STYLE,
      use_speaker_boost: ELEVENLABS_SPEAKER_BOOST,
      speed: ELEVENLABS_SPEED
    }));

    const elevenRes = await fetch(`https://api.elevenlabs.io/v1/speech-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        Accept: 'audio/mpeg'
      },
      body: formData
    });

    if (!elevenRes.ok) {
      const errText = await elevenRes.text();
      return sendJson(res, elevenRes.status, {
        error: `ElevenLabs error: ${errText.slice(0, 900)}`
      });
    }

    const outputAudio = Buffer.from(await elevenRes.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': outputAudio.length,
      'Cache-Control': 'no-store',
      'X-Dubnote-Mode': usedFallback ? 'speech-to-speech-fallback' : 'speech-to-speech',
      'X-Dubnote-Warning': usedFallback
        ? 'Traduzione non disponibile: API key senza permesso dubbing_write.'
        : ''
    });
    return res.end(outputAudio);
}

async function tryDubbingTranslation(res, audioBuffer, mimeType, sourceLanguage, targetLanguage) {
  const audioBlob = new Blob([audioBuffer], { type: mimeType });
  const formData = new FormData();
  formData.append('file', audioBlob, getAudioFilename(mimeType));
  formData.append('name', `Dubnote ${Date.now()}`);
  formData.append('source_lang', sourceLanguage === 'auto' ? 'auto' : sourceLanguage);
  formData.append('target_lang', targetLanguage);
  formData.append('num_speakers', '1');
  formData.append('watermark', 'false');
  formData.append('drop_background_audio', 'true');
  formData.append('disable_voice_cloning', 'false');

  const createRes = await fetch('https://api.elevenlabs.io/v1/dubbing', {
    method: 'POST',
    headers: {
      'xi-api-key': ELEVENLABS_API_KEY,
      Accept: 'application/json'
    },
    body: formData
  });

  const createPayload = await createRes.json().catch(() => ({}));
  if (!createRes.ok) {
    const rawError = JSON.stringify(createPayload);
    const missingDubbingWrite = rawError.includes('dubbing_write');
      if (missingDubbingWrite) {
        return {
          handled: false,
          status: createRes.status,
          error: 'Traduzione non disponibile: la API key ElevenLabs non ha il permesso dubbing_write.'
        };
      }
    return {
      handled: false,
      status: createRes.status,
      error: `ElevenLabs dubbing error: ${rawError.slice(0, 900)}`
    };
  }

  const dubbingId = createPayload.dubbing_id;
  if (!dubbingId) {
    return {
      handled: false,
      status: 502,
      error: 'ElevenLabs non ha restituito dubbing_id.'
    };
  }

  const dubStatus = await waitForDubbing(dubbingId);
  if (dubStatus.status !== 'dubbed') {
    return {
      handled: false,
      status: 504,
      error: `Traduzione non completata (${dubStatus.status || 'timeout'}). ${dubStatus.error || ''}`.trim()
    };
  }

  const audioRes = await fetch(`https://api.elevenlabs.io/v1/dubbing/${dubbingId}/audio/${targetLanguage}`, {
    method: 'GET',
    headers: {
      'xi-api-key': ELEVENLABS_API_KEY,
      Accept: 'audio/mpeg'
    }
  });

  if (!audioRes.ok) {
    const errText = await audioRes.text();
    return {
      handled: false,
      status: audioRes.status,
      error: `Errore recupero audio tradotto: ${errText.slice(0, 900)}`
    };
  }

  const outputAudio = Buffer.from(await audioRes.arrayBuffer());
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': outputAudio.length,
    'Cache-Control': 'no-store',
    'X-Dubnote-Mode': 'dubbing'
  });
  res.end(outputAudio);
  return { handled: true };
}

async function waitForDubbing(dubbingId) {
  const start = Date.now();
  while (Date.now() - start < DUBBING_POLL_TIMEOUT_MS) {
    await delay(DUBBING_POLL_INTERVAL_MS);
    const statusRes = await fetch(`https://api.elevenlabs.io/v1/dubbing/${dubbingId}`, {
      method: 'GET',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        Accept: 'application/json'
      }
    });
    const payload = await statusRes.json().catch(() => ({}));
    if (!statusRes.ok) {
      return { status: 'failed', error: JSON.stringify(payload).slice(0, 500) };
    }
    if (payload.status === 'dubbed' || payload.status === 'failed') {
      return payload;
    }
  }
  return { status: 'timeout' };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serveStatic(req, res) {
  const safeUrl = req.url.split('?')[0];
  const requestPath = safeUrl === '/' ? '/index.html' : safeUrl;
  const absolutePath = path.join(ROOT, path.normalize(requestPath));

  if (!absolutePath.startsWith(ROOT)) {
    return sendJson(res, 403, { error: 'Accesso non consentito' });
  }

  fs.readFile(absolutePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404 Not Found');
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('500 Internal Server Error');
    }

    const ext = path.extname(absolutePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store'
    });
    return res.end(data);
  });
}

function normalizeLanguageCode(value) {
  const lang = String(value || '').trim().toLowerCase();
  if (!lang) return 'auto';
  if (lang === 'zh') return 'zh';
  return lang.split('-')[0];
}

function getAudioFilename(mimeType) {
  const type = (mimeType || '').toLowerCase();
  if (type.includes('mp4')) return 'recording.m4a';
  if (type.includes('ogg')) return 'recording.ogg';
  if (type.includes('webm')) return 'recording.webm';
  if (type.includes('mpeg') || type.includes('mp3')) return 'recording.mp3';
  return 'recording.wav';
}

function sendJson(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data)
  });
  res.end(data);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 25_000_000) {
        reject(new Error('Payload troppo grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('JSON non valido'));
      }
    });
    req.on('error', reject);
  });
}

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}
