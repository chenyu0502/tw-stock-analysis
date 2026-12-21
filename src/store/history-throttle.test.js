// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
// stockApi 會連帶載入 Firebase，而 Firebase 在測試環境沒有金鑰會直接拋錯。
// 用模組層級的 mock 取代，真正的模組完全不會被載入。
vi.mock('../services/stockApi.js', () => ({
  fetchQuotes: vi.fn(),
  fetchHistory: vi.fn(),
  fetchIntraday: vi.fn(),
  fetchMargin: vi.fn(),
  fetchInstitutional: vi.fn(),
  fetchInstitutionalHistory: vi.fn(),
  fetchValuation: vi.fn(),
  fetchPeers: vi.fn(),
  fetchFundamentals: vi.fn(),
  fetchExDividend: vi.fn(),
  fetchUniverse: vi.fn(),
  fetchDailyStats: vi.fn(),
  fetchMarketIndices: vi.fn(),
  analyze: vi.fn(),
}));

import reducer, { loadHistory } from './marketSlice.js';
import * as api from '../services/stockApi.js';

/**
 * 歷史查詢的併發上限。
 *
 * 由來：2026-12-21 11:32 的正式站紀錄顯示開頁時三十檔歷史一起送出，一秒內
 * 五筆 www.tpex.org.tw 逾時，而同一時間連只查五檔的即時報價也被拒。
 * 每個 /api/history 在伺服器端會打 Yahoo 再加最多三個月的官方行情，
 * 三十檔同時送就是上百個上游請求擠在一兩秒內，全部來自同一個 IP。
 */

const store = () => configureStore({ reducer: { market: reducer } });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('同時在飛的歷史查詢', () => {
  it('三十檔一起送，同時最多只有五個在飛', async () => {
    let inFlight = 0;
    let peak = 0;
    api.fetchHistory.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { candles: [] };
    });

    const s = store();
    const codes = Array.from({ length: 30 }, (_, i) => String(3000 + i));
    await Promise.all(codes.map((code) => s.dispatch(loadHistory({ code, range: '2y' }))));

    expect(peak).toBe(5);
    expect(api.fetchHistory).toHaveBeenCalledTimes(30);
  });

  it('某一檔失敗不會卡住名額，後面的仍然送得出去', async () => {
    let calls = 0;
    api.fetchHistory.mockImplementation(async () => {
      calls += 1;
      // 前五檔全部拋錯，若名額沒有歸還，後面就永遠排不到。
      if (calls <= 5) throw new Error('上游失敗');
      return { candles: [] };
    });

    const s = store();
    const codes = Array.from({ length: 12 }, (_, i) => String(4000 + i));
    await Promise.all(codes.map((code) => s.dispatch(loadHistory({ code, range: '2y' }))));

    expect(calls).toBe(12);
  });

  it('同一檔在飛時不重複送（既有的去重仍然有效）', async () => {
    api.fetchHistory.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { candles: [] };
    });

    const s = store();
    await Promise.all([
      s.dispatch(loadHistory({ code: '2330', range: '2y' })),
      s.dispatch(loadHistory({ code: '2330', range: '2y' })),
      s.dispatch(loadHistory({ code: '2330', range: '2y' })),
    ]);

    expect(api.fetchHistory).toHaveBeenCalledTimes(1);
  });
});
