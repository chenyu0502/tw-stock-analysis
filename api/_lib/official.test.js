// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyHandler } from './handlers.js';

/**
 * 官方行情校正失敗時，歷史資料不得被當成好資料鎖住。
 *
 * 由來：2026-12-18 的正式站紀錄顯示 www.tpex.org.tw 逾時
 * （`網路錯誤 "This operation was aborted"`）。當下 K 棒都在、只是沒校正成官方
 * 收盤價，而完整性判定只看 K 棒有沒有缺，於是這份未校正的資料被快取十分鐘，
 * 上櫃股的收盤價整天停在 Yahoo 的原始數字，畫面上毫無跡象。
 */

const J = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** 連續三個交易日的 Yahoo 日 K。 */
function yahooChart() {
  const base = Date.UTC(2026, 11, 15) / 1000;
  return {
    chart: {
      result: [
        {
          meta: { currency: 'TWD' },
          timestamp: [base, base + 86400, base + 172800],
          indicators: {
            quote: [{ open: [10, 10, 10], high: [10, 10, 10], low: [10, 10, 10], close: [10, 10, 10] }],
            adjclose: [{ adjclose: [10, 10, 10] }],
          },
          events: {},
        },
      ],
    },
  };
}

let seq = 6000;
const nextCode = () => String((seq += 1));

afterEach(() => vi.restoreAllMocks());

/** @param {'ok'|'timeout'} official 官方月報表要成功還是逾時 */
function stub(official) {
  globalThis.fetch = vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('query1.finance.yahoo')) return J(yahooChart());
    if (u.includes('tpex.org.tw') || u.includes('twse.com.tw')) {
      if (official === 'timeout') throw new Error('This operation was aborted');
      return J({ tables: [{ fields: ['日 期', '開盤', '最高', '最低', '收盤'], data: [] }] });
    }
    throw new Error(`未預期的上游：${u}`);
  });
}

describe('官方行情取不到時', () => {
  it('回應標明 officialOk 為 false，使用端看得出收盤價未校正', async () => {
    stub('timeout');
    const body = (await historyHandler({ code: nextCode(), range: '1mo' })).body;
    expect(body.officialOk).toBe(false);
  });

  it('只快取一分鐘：兩分鐘後再查會重打上游，不是鎖住十分鐘', async () => {
    const code = nextCode();
    stub('timeout');
    const realNow = Date.now;
    try {
      await historyHandler({ code, range: '1mo' });
      const firstCalls = globalThis.fetch.mock.calls.length;

      // 時間前進兩分鐘：超過 TTL.PARTIAL 的一分鐘，但遠短於 TTL.HISTORY 的十分鐘。
      const t = realNow();
      Date.now = () => t + 2 * 60 * 1000;

      await historyHandler({ code, range: '1mo' });
      expect(globalThis.fetch.mock.calls.length).toBeGreaterThan(firstCalls);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('官方行情取得成功時', () => {
  it('officialOk 為 true，而且會進快取不重打上游', async () => {
    const code = nextCode();
    stub('ok');
    const body = (await historyHandler({ code, range: '1mo' })).body;
    expect(body.officialOk).toBe(true);

    const firstCalls = globalThis.fetch.mock.calls.length;
    const realNow = Date.now;
    try {
      // 同樣前進兩分鐘。完整的資料享有十分鐘快取，這時不該再打上游。
      const t = realNow();
      Date.now = () => t + 2 * 60 * 1000;
      await historyHandler({ code, range: '1mo' });
      expect(globalThis.fetch.mock.calls.length).toBe(firstCalls);
    } finally {
      Date.now = realNow;
    }
  });
});
