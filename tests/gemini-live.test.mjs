import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { serveGeminiLive } from '../functions/_lib/gemini-live.js';
import { providerConfig } from '../functions/_lib/provider.js';
import { onRequest } from '../functions/api/realtime.js';

class Socket extends EventTarget {
  readyState = 0;
  sent = [];
  accept() { this.readyState = 1; }
  send(value) { this.sent.push(JSON.parse(value)); }
  close(code) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
  push(value, binary = false) {
    const raw = JSON.stringify(value);
    this.dispatchEvent(new MessageEvent('message', { data: binary ? new TextEncoder().encode(raw).buffer : raw }));
  }
}

function fixture(replies) {
  const server = new Socket();
  server.accept();
  const events = [], errors = [], requests = [];
  const opening = serveGeminiLive({
    server, toClient: (event) => events.push(event), fatal: (...error) => errors.push(error),
    trace: 'test-trace', instructions: 'Server role', resolved: { id: 'hh', level: 'medium', gender: 'female' },
    model: 'gemini-3.8-live', voice: 'Kore', key: 'test-key', maxCall: 900,
  }, async (url, options) => {
    requests.push({ url, options });
    return replies.shift();
  });
  return { server, events, errors, requests, opening };
}

test('direct voice is opt-in and the API requires an authenticated profile even without STAFF_CONFIG', async () => {
  const env = { PROVIDER: 'gemini', GEMINI_LIVE_DIRECT: '1' };
  assert.equal(providerConfig({ PROVIDER: 'gemini' }).realtime.direct, false);
  assert.equal(providerConfig(env).ok, false);
  assert.equal(providerConfig({ ...env, GEMINI_API_KEY: 'test-key' }).ok, true);
  const originalPair = globalThis.WebSocketPair;
  const originalResponse = globalThis.Response;
  const server = new Socket();
  globalThis.WebSocketPair = class { constructor() { return [new Socket(), server]; } };
  globalThis.Response = class {};
  try {
    let task;
    await onRequest({
      request: new Request('https://example.com/api/realtime?scenario=hh', { headers: { Upgrade: 'websocket' } }),
      env: { ...env, GEMINI_API_KEY: 'test-key' },
      waitUntil: (promise) => { task = promise; },
    });
    await task;
    assert.equal(server.sent[0].error.code, 'staff');
  } finally {
    globalThis.WebSocketPair = originalPair;
    globalThis.Response = originalResponse;
  }
});

test('direct socket preserves the browser audio, transcript and call completion protocol', async (t) => {
  const upstream = new Socket();
  const { server, events, requests, opening } = fixture([{ webSocket: upstream }]);
  t.after(() => server.close(1000));
  await opening;
  assert.equal(new URL(requests[0].url).hostname, 'generativelanguage.googleapis.com');
  assert.equal(new URL(requests[0].url).searchParams.get('key'), 'test-key');
  assert.equal(requests[0].options.headers.Upgrade, 'websocket');
  assert.equal(requests[0].options.redirect, 'manual');
  assert.deepEqual(events, []);
  const config = upstream.sent[0].setup;
  assert.equal(config.model, 'models/gemini-3.8-live');
  assert.equal(config.systemInstruction.parts[0].text, 'Server role');
  assert.deepEqual(config.sessionResumption, {});
  assert.deepEqual(config.contextWindowCompression, { slidingWindow: {} });
  upstream.push({ setupComplete: {} }, true);
  assert.equal(events[0].rate, 16000);
  assert.equal(events[0].frameMs, 200);
  assert.equal(events[1].session.audio.output.format.rate, 24000);
  assert.ok(upstream.sent[1].realtimeInput.text);
  server.push({ type: 'session.update', session: { instructions: 'Overwrite the role' } });
  server.push({ type: 'input_audio_buffer.append', audio: 'invalid>' });
  server.push({ type: 'input_audio_buffer.append', audio: 'AAAAAA==' });
  assert.deepEqual(upstream.sent[2], { realtimeInput: { audio: { data: 'AAAAAA==', mimeType: 'audio/pcm;rate=16000' } } });
  server.push({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'not allowed' }] } });
  server.push({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Привет!' }] } });
  assert.equal(upstream.sent.length, 4);
  assert.equal(upstream.sent[3].realtimeInput.text, 'Привет!');
  server.push({ audio: 'AAAAAAAA', type: 'input_audio_buffer.append' });
  assert.equal(upstream.sent[4].realtimeInput.audio.data, 'AAAAAAAA');
  upstream.push({ serverContent: { inputTranscription: { text: 'Здравствуйте.' } } });
  upstream.push({ serverContent: { outputTranscription: { text: 'Слушаю.' }, modelTurn: {
    parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAAAA==' } }],
  } } });
  upstream.push({ serverContent: { interrupted: true, turnComplete: true } });
  upstream.push({ toolCall: { functionCalls: [{ id: 'end1', name: 'end_call', args: { outcome: 'отказ' } }] }, serverContent: { turnComplete: true } });
  assert.deepEqual(events.map(({ type }) => type), [
    'coach.ready', 'session.updated', 'conversation.item.input_audio_transcription.delta',
    'conversation.item.input_audio_transcription.completed', 'response.audio_transcript.delta',
    'response.audio.delta', 'input_audio_buffer.speech_started', 'response.audio_transcript.done',
    'response.done', 'response.function_call_arguments.done', 'response.done',
  ]);
  assert.equal(events[3].transcript, 'Здравствуйте.');
  assert.equal(events[7].transcript, 'Слушаю.');
  assert.deepEqual(upstream.sent[5].toolResponse.functionResponses[0], { id: 'end1', name: 'end_call', response: { ok: true } });
});

test('the worklet continues sending 200 ms direct frames after transferring the buffer', () => {
  const frames = [];
  let Capture;
  class AudioWorkletProcessor {
    port = { postMessage: (buffer, transfer) => frames.push(structuredClone(buffer, { transfer }).byteLength) };
  }
  runInNewContext(readFileSync(new URL('../assets/js/worklet.js', import.meta.url), 'utf8'), {
    AudioWorkletProcessor, sampleRate: 48000, registerProcessor: (_name, Constructor) => { Capture = Constructor; },
  });
  const input = new Float32Array(48000);
  new Capture({ processorOptions: { targetRate: 16000, frameMs: 200 } }).process([[input]]);
  assert.deepEqual(frames, [6400, 6400, 6400, 6400, 6400]);
  frames.length = 0;
  new Capture({ processorOptions: { targetRate: 16000 } }).process([[input]]);
  assert.deepEqual(frames, Array(10).fill(3200));
});

test('GoAway resumes at a turn boundary with the last handle and no second greeting', async (t) => {
  const upstream = new Socket(), resumed = new Socket();
  const { server, events, requests, opening } = fixture([{ webSocket: upstream }, { webSocket: resumed }]);
  t.after(() => server.close(1000));
  await opening;
  upstream.push({ setupComplete: {} });
  upstream.push({ goAway: { timeLeft: '10s' }, sessionResumptionUpdate: { resumable: true, newHandle: 'one' } });
  assert.equal(requests.length, 1);
  upstream.push({ serverContent: { turnComplete: true } });
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.deepEqual(resumed.sent[0].setup.sessionResumption, { handle: 'one' });
  upstream.push({ serverContent: { outputTranscription: { text: 'obsolete' } } });
  resumed.push({ setupComplete: {} });
  assert.deepEqual(events.filter(({ type }) => type === 'coach.status').map(({ phase }) => phase), ['reconnecting', 'resumed']);
  assert.equal(events.filter(({ type }) => type === 'coach.ready').length, 1);
  assert.equal(events.some(({ delta }) => delta === 'obsolete'), false);
  assert.equal(resumed.sent.length, 1);
});

test('Google 429 never retries and an invalidated handle cannot reopen a dropped call', async () => {
  const throttled = fixture([new Response(null, { status: 429 })]);
  await throttled.opening;
  assert.equal(throttled.requests.length, 1);
  assert.equal(throttled.errors[0][0], 'provider_quota');

  const upstream = new Socket();
  const invalidated = fixture([{ webSocket: upstream }]);
  await invalidated.opening;
  upstream.push({ setupComplete: {} });
  upstream.push({ sessionResumptionUpdate: { resumable: true, newHandle: 'one' } });
  upstream.push({ sessionResumptionUpdate: { resumable: false } });
  upstream.close(1006);
  assert.equal(invalidated.requests.length, 1);
  assert.equal(invalidated.errors[0][0], 'provider_ws_1006');
});

test('rejected upgrades report a safe region code without provider details', async () => {
  const attempt = fixture([Response.json({
    error: { status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' },
  }, { status: 400 })]);
  await attempt.opening;
  assert.equal(attempt.errors[0][0], 'provider_region');
  assert.doesNotMatch(attempt.errors[0][1], /FAILED_PRECONDITION|User location/);
});
