// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateJson } from './gemini.js';

const KEY = 'AIzaSyTESTKEY1234567890abcdefghijk';
const PARAMS = { apiKey: KEY, systemInstruction: 's', prompt: '機密提示詞', schema: {} };

const ok = () =>
  new Response(
    JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"a":1}' }] } }],
      usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 20, candidatesTokenCount: 30 },
    }),
    { status: 200 }
  );
/** 永不回應，直到被逾時中止。 */
const hang = (_url, { signal }) =>
  new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error('This operation was aborted')))
  );
const modelOf = (url) => String(url).match(/models\/([^:]+)/)[1];

let log;
beforeEach(() => {
  vi.useFakeTimers();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('時間預算', () => {
  it('主要模型逾時後，備援模型仍有足夠時間完成', async () => {
    globalThis.fetch = vi.fn((url, init) =>
      modelOf(url) === 'gemini-3.7-flash'
        ? hang(url, init)
        : new Promise((resolve) => setTimeout(() => resolve(ok()), 40_000))
    );
    const run = generateJson(PARAMS);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(await run).toEqual({ data: { a: 1 }, model: 'gemini-3-flash-preview' });
  });

  it('全部不回應時，在函式被平台中斷之前結束', async () => {
    globalThis.fetch = vi.fn(hang);
    const startedAt = Date.now();
    const run = generateJson(PARAMS).catch((e) => ({ error: e, ms: Date.now() - startedAt }));
    await vi.advanceTimersByTimeAsync(200_000);
    const { error, ms } = await run;
    expect(error.message).toMatch(/abort/);
    const { functions } = JSON.parse(readFileSync('vercel.json', 'utf8'));
    expect(ms).toBeLessThanOrEqual(functions['api/analyze.js'].maxDuration * 1000 - 5000);
  });
});

describe('紀錄', () => {
  it('成功與失敗各留一行，含模型與耗時，不含金鑰與提示詞', async () => {
    globalThis.fetch = vi.fn(async (url) =>
      modelOf(url) === 'gemini-3.7-flash'
        ? new Response(JSON.stringify({ error: { message: `quota exceeded for ${KEY}` } }), { status: 429 })
        : ok()
    );
    await generateJson(PARAMS);
    const lines = log.mock.calls.map((c) => c[0]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[gemini\] model=gemini-3\.7-flash ms=\d+ 失敗：.*429/);
    expect(lines[1]).toMatch(/model=gemini-3-flash-preview ms=\d+ ok prompt=10 thoughts=20 output=30/);
    expect(lines.join()).not.toContain(KEY);
    expect(lines.join()).not.toContain('機密提示詞');
  });
});
