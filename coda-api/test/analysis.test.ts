import { describe, it, expect } from 'vitest';
import { normalizeWhisper, toAnalysis } from '../src/analysis/whisper';
import { assertPublicHttps, loadAudio, AudioError, toBase64 } from '../src/analysis/audio';
import { analyzeAsset } from '../src/analysis/analyze';

const words = [{ word: 'Hello', start: 1.2, end: 1.6 }, { word: 'world', start: 1.7, end: 2.1 }, { word: 'again', start: 4.5, end: 5 }];

describe('Whisper output normalisation', () => {
  it('uses top-level words when present', () => {
    const n = normalizeWhisper({ text: 'Hello world again', word_count: 3, words });
    expect(n).toMatchObject({ granularity: 'words', wordCount: 3, durationSec: 5 });
    expect(toAnalysis('a', n, 0.8).pauses).toEqual([{ start: 0, end: 1.2 }, { start: 2.1, end: 4.5 }]);
  });
  it('uses words nested in segments, and the reported duration', () => {
    const n = normalizeWhisper({ text: 'x', segments: [{ start: 1.2, end: 2.1, text: 'Hello world', words: words.slice(0, 2) }, { start: 4.5, end: 5, text: 'again', words: [words[2]] }], transcription_info: { duration: 8 } });
    expect(n.granularity).toBe('words'); expect(n.durationSec).toBe(8);
    expect(toAnalysis('a', n, 0.8).pauses.at(-1)).toEqual({ start: 5, end: 8 });
  });
  it('falls back to segment timing when there are no words', () => {
    const n = normalizeWhisper({ text: 'Hello world. Again.', segments: [{ start: 0.1, end: 2, text: 'Hello world.' }, { start: 6, end: 7, text: 'Again.' }] });
    expect(n.granularity).toBe('segments');
    expect(toAnalysis('a', n, 0.8).pauses).toEqual([{ start: 2, end: 6 }]);
  });
  it('copes with a result wrapper and with nothing usable', () => {
    expect(normalizeWhisper({ result: { text: 'hi', words } }).spans).toHaveLength(3);
    expect(toAnalysis('a', normalizeWhisper({}), 0.8).pauses).toEqual([]);
  });
});

describe('asset URL safety', () => {
  it('allows ordinary public https URLs', () => { expect(assertPublicHttps('https://cdn.example.com/a.mp3').hostname).toBe('cdn.example.com'); });
  it('blocks http, credentials, odd ports, localhost, private and metadata addresses, IPv6 literals', () => {
    for (const u of ['http://cdn.example.com/a.mp3', 'https://user:pw@cdn.example.com/a', 'https://cdn.example.com:8443/a', 'https://localhost/a', 'https://127.0.0.1/a',
      'https://10.1.2.3/a', 'https://192.168.1.1/a', 'https://172.20.0.5/a', 'https://169.254.169.254/latest', 'https://[::1]/a', 'https://intranet/a', 'https://db.internal/a', 'not a url']) {
      expect(() => assertPublicHttps(u), u).toThrow(AudioError);
    }
  });
});

describe('audio loading and analysis', () => {
  const audioRes = (body: Uint8Array, type = 'audio/mpeg') => new Response(body as unknown as BodyInit, { headers: { 'content-type': type } });
  const asset = (kind: 'audio' | 'video') => ({ id: 'a', kind, uri: 'https://cdn.example.com/x', source: 'upload' as const });
  it('loads audio directly and enforces the size limit', async () => {
    const bytes = await loadAudio(asset('audio'), {}, (async () => audioRes(new Uint8Array([1, 2, 3]))) as typeof fetch);
    expect(bytes.byteLength).toBe(3);
    await expect(loadAudio(asset('audio'), {}, (async () => new Response('x', { headers: { 'content-length': String(99 * 1048576), 'content-type': 'audio/mpeg' } })) as typeof fetch)).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
  it('explains clearly when a video cannot be turned into audio', async () => {
    await expect(loadAudio(asset('video'), {}, (async () => audioRes(new Uint8Array([1]), 'video/mp4')) as typeof fetch)).rejects.toMatchObject({ code: 'NO_AUDIO_TRACK' });
  });
  it('extracts a video audio track through the media binding when present', async () => {
    const media = { input: () => ({ transform: () => ({ output: () => ({ response: async () => audioRes(new Uint8Array([9, 9])) }) }) }) };
    const bytes = await loadAudio(asset('video'), { MEDIA: media }, (async () => audioRes(new Uint8Array([1]), 'video/mp4')) as typeof fetch);
    expect([...bytes]).toEqual([9, 9]);
  });
  it('analyzeAsset runs Whisper with base64 audio and returns pauses', async () => {
    const calls: { model: string; input: Record<string, unknown> }[] = [];
    const ai = { run: async (model: string, input: Record<string, unknown>) => { calls.push({ model, input }); return { text: 'Hello world again', words }; } };
    const { analysis } = await analyzeAsset({ AI: ai }, asset('audio'), { minGap: 1 }, (async () => audioRes(new Uint8Array([1, 2, 3]))) as typeof fetch);
    expect(calls[0]!.model).toBe('@cf/openai/whisper-large-v3-turbo');
    expect(calls[0]!.input.audio).toBe(toBase64(new Uint8Array([1, 2, 3])));
    expect(analysis.pauses).toHaveLength(2); expect(analysis.status).toBe('ready');
  });
});
