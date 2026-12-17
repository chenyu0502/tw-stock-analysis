// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { reconcileToday } from './performance.js';

/**
 * 「今日各檔損益」與月曆今天那格的逐檔對帳。
 *
 * 這組測試的由來是一個會指錯方向的畫面：報價端點連續失敗時，畫面顯示
 * 「相差 NT$ 0」再附一張列出每一檔的表，並用「昨收基準不一致」解釋一個
 * 其實是「根本沒有報價」的狀況。差額算不出來時是「不知道」，不是零。
 */

const TODAY = '2026-12-17';
const PREV = '2026-12-16';

/** 兩天的權益曲線，priceByCode 是各檔當日的評價價格。 */
function curveOf(prevPrices, todayPrices) {
  return [
    { date: PREV, priceByCode: prevPrices },
    { date: TODAY, priceByCode: todayPrices },
  ];
}

/** 一筆即時報價。change 為 null 代表取不到價格。 */
function quoteOf(price, change) {
  return { price, change };
}

describe('對得起來的情形', () => {
  it('兩邊口徑一致 → 沒有差額、也沒有無法對帳的標的', () => {
    const r = reconcileToday({
      curve: curveOf({ 2330: 100 }, { 2330: 105 }),
      holdings: [{ code: '2330', shares: 1000 }],
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.unresolved).toEqual([]);
  });

  it('昨收基準真的不一致 → 列出差額並計入合計', () => {
    // 報價昨收 100（105 − 5），曲線昨收 99 → 每股差 1 元，一千股差 1,000。
    const r = reconcileToday({
      curve: curveOf({ 2330: 99 }, { 2330: 105 }),
      holdings: [{ code: '2330', shares: 1000 }],
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ code: '2330', quotePrevClose: 100, curvePrevClose: 99 });
    expect(r.total).toBe(-1000);
    expect(r.unresolved).toEqual([]);
  });

  it('一元以內視為浮點誤差，不列出', () => {
    const r = reconcileToday({
      curve: curveOf({ 2330: 100.0001 }, { 2330: 105 }),
      holdings: [{ code: '2330', shares: 1 }],
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
  });
});

describe('算不出差額的情形要分開講，不能當成零', () => {
  it('完全沒有報價 → 進 unresolved，不進 items，合計不受影響', () => {
    const r = reconcileToday({
      curve: curveOf({ 2330: 100, 8046: 900 }, { 2330: 105, 8046: 880 }),
      holdings: [
        { code: '2330', shares: 1000 },
        { code: '8046', shares: 500 },
      ],
      // 8046 的報價整個不在（MIS 失敗時就是這個形狀）。
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.unresolved).toEqual([{ code: '8046', shares: 500, reason: 'noQuote' }]);
  });

  it('報價在但沒有價格（change 為 null）也算沒有報價', () => {
    const r = reconcileToday({
      curve: curveOf({ 8046: 900 }, { 8046: 880 }),
      holdings: [{ code: '8046', shares: 500 }],
      quotes: { 8046: quoteOf(null, null) },
      todayDate: TODAY,
    });
    expect(r.unresolved).toEqual([{ code: '8046', shares: 500, reason: 'noQuote' }]);
    expect(r.items).toEqual([]);
  });

  it('整批沒有報價時，合計是 0 而 items 為空——不會變成「相差 NT$ 0」再附一張表', () => {
    const codes = ['2330', '8046', '2317', '00878'];
    const prices = Object.fromEntries(codes.map((c) => [c, 100]));
    const r = reconcileToday({
      curve: curveOf(prices, prices),
      holdings: codes.map((code) => ({ code, shares: 1000 })),
      quotes: {},
      todayDate: TODAY,
    });
    // 這才是重點：items 為空，畫面上那張「昨收基準」的表根本不會出現。
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.unresolved).toHaveLength(4);
    expect(r.unresolved.every((u) => u.reason === 'noQuote')).toBe(true);
  });

  it('有報價但曲線沒有價格 → 標成 noCurvePrice，與缺報價分開', () => {
    const r = reconcileToday({
      curve: curveOf({}, {}),
      holdings: [{ code: '2330', shares: 1000 }],
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.unresolved).toEqual([{ code: '2330', shares: 1000, reason: 'noCurvePrice' }]);
  });

  it('缺報價與真有差額同時存在 → 各自歸位，合計只含算得出來的那檔', () => {
    const r = reconcileToday({
      curve: curveOf({ 2330: 99, 8046: 900 }, { 2330: 105, 8046: 880 }),
      holdings: [
        { code: '2330', shares: 1000 },
        { code: '8046', shares: 500 },
      ],
      quotes: { 2330: quoteOf(105, 5) },
      todayDate: TODAY,
    });
    expect(r.items.map((i) => i.code)).toEqual(['2330']);
    expect(r.total).toBe(-1000);
    expect(r.unresolved.map((u) => u.code)).toEqual(['8046']);
  });
});

describe('除息日', () => {
  it('配息金額相符時不算差額', () => {
    // 除息 2 元：報價昨收為除息參考價 98，曲線昨收為原始收盤 100。
    const r = reconcileToday({
      curve: curveOf({ 2330: 100 }, { 2330: 103 }),
      holdings: [{ code: '2330', shares: 1000 }],
      quotes: { 2330: quoteOf(103, 5) },
      historyByCode: { 2330: { dividends: [{ date: TODAY, amount: 2 }] } },
      todayDate: TODAY,
    });
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
  });

  it('除息日當天才買進的部位：月曆只給除息前持股配息，卡片給了全部，落差是真的', () => {
    const r = reconcileToday({
      curve: curveOf({ 2330: 100 }, { 2330: 103 }),
      holdings: [{ code: '2330', shares: 1500 }],
      quotes: { 2330: quoteOf(103, 5) },
      transactions: [{ code: '2330', date: TODAY, shares: 500 }],
      historyByCode: { 2330: { dividends: [{ date: TODAY, amount: 2 }] } },
      todayDate: TODAY,
    });
    // 卡片：1,500 × (103 − 98) = 7,500，昨收 98 已是除息參考價，
    //       等於當天才買的 500 股也被算了一次配息。
    // 月曆：1,500 × (103 − 100) + 1,000 × 2 = 6,500，配息只給除息前的 1,000 股。
    // 兩者相差 500 × 2 = 1,000，這是真的落差，應該被指出來而不是吞掉。
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ quotePrevClose: 98, curvePrevClose: 100, diff: 1000 });
    expect(r.total).toBe(1000);
  });
});

describe('曲線最後一天不是今天', () => {
  it('回傳 null，畫面不顯示任何對帳訊息', () => {
    expect(
      reconcileToday({
        curve: curveOf({ 2330: 100 }, { 2330: 105 }),
        holdings: [{ code: '2330', shares: 1000 }],
        quotes: { 2330: quoteOf(105, 5) },
        todayDate: '2026-12-18',
      })
    ).toBeNull();
  });
});
