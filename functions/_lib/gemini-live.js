import { END_CALL_TOOL } from './prompt.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;
const FRAME_MS = 200;
const AUDIO_PREFIX = '{"type":"input_audio_buffer.append","audio":"';
const OPEN_TIMEOUT = 15000;
const GREETING_TIMEOUT = 20000;
const RESUME_LIMIT = 2;
const RECOVERABLE_CLOSE = new Set([1000, 1001, 1006, 1011, 1012, 1013]);
const OUTCOMES = new Set(END_CALL_TOOL.parameters.properties.outcome.enum);
const { type: toolType, ...endCall } = END_CALL_TOOL;
const decoder = new TextDecoder();

function providerRejection(reason) {
  if (/429|resource[_ ]exhausted|quota|rate limit/i.test(reason)) return 'quota';
  if (/location is not supported|unsupported (?:country|region|location)|country is not supported|region is not supported/i.test(reason)) return 'region';
  if (/api[_ ]key|unauthenticated|permission[_ ]denied/i.test(reason)) return 'auth';
  if (/unknown name|invalid argument|invalid value|not supported for bidigeneratecontent|models\/.*not found/i.test(reason)) return 'setup';
  return '';
}

// Gemini Live sends PCM and transcription in separate frames. Keep the browser's existing events stable.
export function serveGeminiLive({
  server, toClient, fatal, trace, instructions, resolved, model, voice, key, maxCall,
}, fetcher = fetch) {
  const started = Date.now();
  const log = (event, details = {}) => console.info('coach.voice', {
    trace, transport: 'direct', event, elapsedMs: Date.now() - started, ...details,
  });
  let live = null;
  let stopped = false;
  let greeted = false;
  let closingCall = false;
  let attempts = 0;
  let limitTimer;
  let greetingTimer;
  let inputNumber = 1;
  let outputNumber = 1;
  let inputText = '';
  let outputText = '';
  const inputId = () => 'user-' + inputNumber;
  const outputId = () => 'resp-' + outputNumber;

  function disconnect() {
    const old = live;
    live = null;
    if (!old) return;
    clearTimeout(old.openTimer);
    clearTimeout(old.rotateTimer);
    clearTimeout(old.errorTimer);
    old.controller.abort();
    try { old.socket?.close(1000, 'relay closed'); } catch {}
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(limitTimer);
    clearTimeout(greetingTimer);
    disconnect();
  }

  function fail(code, message) {
    stop();
    fatal(code, message);
  }

  function lost(code = 'provider') {
    if (closingCall) {
      stop();
      server.close(1000, 'call complete');
      return;
    }
    fail(code, greeted
      ? 'Связь с голосовой моделью прервалась. Продолжите разговор в резервном режиме.'
      : 'Голосовая модель не смогла начать звонок. Можно попробовать «Резервный голос» или «Диалог».');
  }

  function send(connection, message) {
    if (live !== connection || connection.socket?.readyState !== 1) return;
    try { connection.socket.send(typeof message === 'string' ? message : JSON.stringify(message)); }
    catch { recover(connection, 1006); }
  }

  function finishInput() {
    if (!inputText) return;
    toClient({ type: 'conversation.item.input_audio_transcription.completed', item_id: inputId(), transcript: inputText });
    inputText = '';
    inputNumber++;
  }

  function finishTurn() {
    if (outputText) toClient({ type: 'response.audio_transcript.done', item_id: outputId(), transcript: outputText });
    outputText = '';
    outputNumber++;
    toClient({ type: 'response.done' });
  }

  function recover(connection, code, reason = '') {
    if (live !== connection) return;
    log('provider_closed', { code });
    const rejection = providerRejection(reason);
    if (rejection === 'quota') return quota();
    if (rejection || !RECOVERABLE_CLOSE.has(code) || !resume(connection)) {
      lost(rejection ? 'provider_' + rejection : 'provider_ws_' + code);
    }
  }

  function quota() {
    log('provider_quota');
    fail('provider_quota', 'Google временно ограничил голосовые звонки (429). Продолжите тренировку в резервном режиме.');
  }

  function resume(connection) {
    if (live !== connection || !connection.ready || !connection.handle || closingCall || attempts >= RESUME_LIMIT)
      return false;
    const handle = connection.handle;
    attempts++;
    log('reconnecting', { attempt: attempts });
    toClient({ type: 'coach.status', phase: 'reconnecting' });
    disconnect();
    void connect(handle);
    return true;
  }

  function receive(connection, data) {
    if (live !== connection) return;
    let message;
    try { message = JSON.parse(typeof data === 'string' ? data : decoder.decode(data)); }
    catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.error) {
      const code = Number(message.error.code) || 0;
      const rejection = providerRejection([message.error.status, message.error.message].join(' '));
      if (code === 429 || rejection === 'quota') return quota();
      log('provider_error', { code });
      return lost('provider_' + (rejection || 'api_' + code));
    }
    if (message.setupComplete && !connection.ready) {
      clearTimeout(connection.openTimer);
      connection.ready = true;
      if (!greeted) {
        greeted = true;
        log('ready');
        toClient({ type: 'coach.ready', rate: INPUT_RATE, frameMs: FRAME_MS, provider: 'gemini', maxCall, resolved });
        toClient({ type: 'session.updated', session: { audio: {
          input: { format: { type: 'audio/pcm', rate: INPUT_RATE } },
          output: { format: { type: 'audio/pcm', rate: OUTPUT_RATE } },
        } } });
        limitTimer = setTimeout(() => {
          toClient({ type: 'coach.timeout' });
          stop();
          server.close(1000, 'time limit');
        }, maxCall * 1000);
        greetingTimer = setTimeout(() => {
          log('greeting_timeout');
          fail('provider', 'Голосовая модель не ответила. Продолжите тренировку в резервном режиме.');
        }, GREETING_TIMEOUT);
        connection.inTurn = true;
        send(connection, { realtimeInput: {
          text: 'Звонок соединён. Ответь первой короткой естественной репликой клиента (например: «Алло, слушаю»).',
        } });
      } else {
        log('resumed', { attempt: attempts });
        toClient({ type: 'coach.status', phase: 'resumed' });
      }
    }
    if (!connection.ready || live !== connection) return;
    const update = message.sessionResumptionUpdate;
    if (update) connection.handle = update.resumable ? update.newHandle || connection.handle : '';

    const content = message.serverContent;
    if (content) {
      const input = content.inputTranscription;
      if (input?.text) {
        inputText += input.text;
        toClient({ type: 'conversation.item.input_audio_transcription.delta', item_id: inputId(), delta: input.text });
      }
      if (input?.finished || content.outputTranscription?.text || content.turnComplete) finishInput();
      if (content.interrupted) {
        toClient({ type: 'input_audio_buffer.speech_started', item_id: inputId() });
      }
      const output = content.outputTranscription?.text;
      if (output) {
        connection.inTurn = true;
        outputText += output;
        toClient({ type: 'response.audio_transcript.delta', item_id: outputId(), delta: output });
      }
      for (const { inlineData } of content.modelTurn?.parts || []) {
        if (!inlineData?.data || !inlineData.mimeType?.startsWith('audio/pcm')) continue;
        clearTimeout(greetingTimer);
        connection.inTurn = true;
        toClient({ type: 'response.audio.delta', item_id: outputId(), delta: inlineData.data });
      }
    }
    for (const call of message.toolCall?.functionCalls || []) {
      if (call.name !== endCall.name || typeof call.id !== 'string' || !call.id) continue;
      if (!closingCall) {
        closingCall = true;
        const outcome = OUTCOMES.has(call.args?.outcome) ? call.args.outcome : 'без итога';
        toClient({ type: 'response.function_call_arguments.done', name: call.name,
          arguments: JSON.stringify({ outcome }), call_id: call.id });
      }
      send(connection, { toolResponse: { functionResponses: [
        { id: call.id, name: call.name, response: { ok: true } },
      ] } });
    }
    if (content?.turnComplete) {
      connection.inTurn = false;
      finishTurn();
    }
    if (message.goAway && !connection.goAway) {
      connection.goAway = true;
      const seconds = parseFloat(message.goAway.timeLeft);
      if (Number.isFinite(seconds)) {
        connection.rotateTimer = setTimeout(() => resume(connection), Math.max(0, seconds * 1000 - 1000));
      }
    }
    if (connection.goAway && !connection.inTurn) resume(connection);
  }

  async function connect(handle) {
    if (stopped || server.readyState !== 1) return;
    const connection = { controller: new AbortController() };
    live = connection;
    connection.openTimer = setTimeout(() => {
      if (live !== connection) return;
      log('setup_timeout');
      lost('provider_setup_timeout');
    }, OPEN_TIMEOUT);
    try {
      const endpoint = new URL(ENDPOINT);
      endpoint.searchParams.set('key', key);
      const response = await fetcher(endpoint.href, {
        headers: { Upgrade: 'websocket' }, redirect: 'manual', signal: connection.controller.signal,
      });
      const socket = response.webSocket;
      if (live !== connection) {
        if (socket) { socket.accept(); socket.close(1000, 'caller left'); }
        else await response.body?.cancel();
        return;
      }
      if (!socket) {
        log('upgrade_rejected', { status: response.status });
        const error = await response.json().catch(() => null);
        if (live !== connection) return;
        const rejection = providerRejection([error?.error?.status, error?.error?.message].join(' '));
        if (response.status === 429 || rejection === 'quota') return quota();
        return lost('provider_' + (rejection || 'http_' + response.status));
      }
      connection.socket = socket;
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('message', (event) => receive(connection, event.data));
      socket.addEventListener('close', (event) => recover(connection, event.code, event.reason));
      socket.addEventListener('error', () => {
        if (live === connection && !connection.errorTimer) {
          connection.errorTimer = setTimeout(() => recover(connection, 1006), 250);
        }
      });
      socket.accept();
      send(connection, { setup: {
        model: 'models/' + model.replace(/^models\//, ''),
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
        systemInstruction: { parts: [{ text: instructions }] },
        tools: [{ functionDeclarations: [endCall] }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: handle ? { handle } : {},
      } });
    } catch {
      if (live === connection) {
        log('upgrade_failed');
        lost('provider_transport');
      }
    }
  }

  function forwardAudio(connection, audio) {
    if (typeof audio !== 'string' || audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return;
    send(connection, '{"realtimeInput":{"audio":{"data":"' + audio + '","mimeType":"audio/pcm;rate=' + INPUT_RATE + '"}}}');
  }

  server.addEventListener('message', ({ data }) => {
    const connection = live;
    if (!connection?.ready || closingCall || typeof data !== 'string' || data.length > 32768) return;
    // Microphone frames use a fixed JSON envelope. Avoid parsing and serializing each packet.
    if (data.startsWith(AUDIO_PREFIX) && data.endsWith('"}')) {
      return forwardAudio(connection, data.slice(AUDIO_PREFIX.length, -2));
    }
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message?.type === 'input_audio_buffer.append') return forwardAudio(connection, message.audio);
    if (message?.type !== 'conversation.item.create') return;
    const item = message.item;
    if (item?.type !== 'message' || item.role !== 'user' || !Array.isArray(item.content)
      || !item.content.every((part) => part?.type === 'input_text' && typeof part.text === 'string')) return;
    const input = item.content.map(({ text }) => text).join(' ').trim();
    if (input && input.length <= 2000) {
      connection.inTurn = true;
      send(connection, { realtimeInput: { text: input } });
    }
  });
  server.addEventListener('close', stop);
  server.addEventListener('error', stop);
  return connect();
}
