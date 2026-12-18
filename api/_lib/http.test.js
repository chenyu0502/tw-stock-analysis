// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJson } from './http.js';

/**
 * 上游取用的錯誤處理與紀錄。
 *
 * 紀錄這件事本身就是重點：原本上游壞掉時伺服器端什麼都沒留下，手上只有
 * 「回應不是 JSON」這句話，完全不知道上游到底回了什麼。而這個專案的開發環境
 * 連不到證交所 MIS，無法自己重現，紀錄是唯一能看到真相的地方。
 */

const TOKEN = 'secret-finmind-token-abc123';
const FINMIND = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPER&token=${TOKEN}`;
const MIS = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?json=1&ex_ch=tse_2330.tw';

/** 一個狀態碼 200、內容卻是 HTML 的回應，就是 MIS 擋機房 IP 時回的那種。 */
function htmlPage(body = '<html><head><title>Access Denied</title></head><body>封鎖頁</body></html>') {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
}

afterEach(() => vi.restoreAllMocks());

describe('回應不是 JSON', () => {
  it('兩趟都失敗才拋出，訊息帶上主機名', async () => {
    globalThis.fetch = vi.fn(async () => htmlPage());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow(/mis\.twse\.com\.tw.*不是 JSON/);
  });

  it('把狀態碼、內容型態、長度與內容開頭寫進紀錄', async () => {
    globalThis.fetch = vi.fn(async () => htmlPage());
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow();

    const line = spy.mock.calls[0][0];
    expect(line).toContain('[upstream] mis.twse.com.tw');
    expect(line).toContain('status=200');
    expect(line).toContain('type=text/html');
    expect(line).toMatch(/bytes=\d+/);
    // 內容開頭要看得到，否則還是不知道上游回了什麼。
    expect(line).toContain('Access Denied');
  });

  it('紀錄絕不帶出網址裡的 token', async () => {
    globalThis.fetch = vi.fn(async () => htmlPage());
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(FINMIND, { retries: 0 })).rejects.toThrow();

    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('api.finmindtrade.com');
    // 這一條是重點：金鑰不能留一份在 Vercel 的日誌裡。
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('token=');
  });

  it('把換行與連續空白壓掉，一次失敗只佔一行', async () => {
    globalThis.fetch = vi.fn(async () => htmlPage('<html>\n\n  <body>\n    維護中\n  </body>\n</html>'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow();
    expect(spy.mock.calls[0][0]).not.toMatch(/\n/);
  });

  it('內容很長時只擷取開頭，不把整頁 HTML 灌進紀錄', async () => {
    globalThis.fetch = vi.fn(async () => htmlPage('x'.repeat(50_000)));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow();

    const line = spy.mock.calls[0][0];
    expect(line).toContain('bytes=50000');
    expect(line.length).toBeLessThan(600);
  });

  it('第一趟失敗、第二趟成功 → 回傳資料，不拋錯', async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n += 1;
      return n === 1
        ? htmlPage()
        : new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).resolves.toEqual({ ok: true });
  });
});

describe('正常情形', () => {
  it('成功時完全不寫紀錄', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ msgArray: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS)).resolves.toEqual({ msgArray: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it('4xx 直接拋出，不進第二趟', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 404 }));
    globalThis.fetch = fetchMock;
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow(/回應 404/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('其他兩種失敗也要留紀錄', () => {
  it('HTTP 錯誤狀態要記下狀態碼與內容開頭', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response('<html>Forbidden by WAF</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        })
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow(/回應 403/);

    const line = spy.mock.calls[0][0];
    expect(line).toContain('[upstream] mis.twse.com.tw');
    expect(line).toContain('HTTP 403');
    // 真正的訊息通常在內容裡，不在狀態碼上。
    expect(line).toContain('Forbidden by WAF');
  });

  it('連線層錯誤（逾時、中斷）也要記，原本完全靜默', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('fetch failed: ECONNRESET');
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(MIS, { retries: 0 })).rejects.toThrow();

    const line = spy.mock.calls[0][0];
    expect(line).toContain('[upstream] mis.twse.com.tw');
    expect(line).toContain('網路錯誤');
    expect(line).toContain('ECONNRESET');
  });

  it('這兩種失敗同樣不得帶出網址裡的 token', async () => {
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 403 }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fetchJson(FINMIND, { retries: 0 })).rejects.toThrow();

    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('api.finmindtrade.com');
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('token=');
  });
});
