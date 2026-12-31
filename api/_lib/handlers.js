/**
 * 所有資料端點的實作。
 *
 * 每個 handler 都是純函式：接收 query 物件，回傳 { status, body }。
 * 開發時由 Vite middleware 呼叫，正式環境由 Vercel serverless function 呼叫，
 * 兩邊共用同一份程式碼，不會出現行為分歧。
 *
 * 單位慣例：對外一律以「張」為股票數量單位（1 張 = 1000 股）。
 * 上游來源單位不一致（證交所法人資料為股、融資融券為張、櫃買兩者皆有），
 * 統一在這一層換算完畢，前端不需要再處理單位問題。
 *
 * **執行區域與上游延遲**
 *
 * 下面幾個上游（證交所 MIS、TWSE、櫃買）的伺服器都在台灣。函式一開始跑在
 * 美東 iad1，每一次取價都要橫跨太平洋，實測差距極大：
 *
 *   同一支查詢（每次換代號，強制真的打上游）
 *     美東 iad1   25.5 秒（逾時後重試）
 *     台灣本機    0.02 秒
 *
 *   連續十次取樣：個股報價四次完全拿不到、大盤指數四次回 null。
 *   同一時間從台灣連打 MIS 二十次全部成功——上游是好的，慢的是這條路。
 *
 * 因此這一層的設計必須假設「上游隨時可能取不到」：快取要盡量留住成功的結果、
 * 失敗要明確往上拋讓畫面說得出來，而不是安靜地回一份空資料。
 *
 * **選區域不是只看延遲：Gemini 的地區限制也綁在這個設定上**
 *
 * 區域寫在 vercel.json 的 regions，會蓋過 Vercel 專案設定裡的 Function Region。
 * 放在版本控制裡，是因為只存在後台的設定曾被改掉而程式碼這側毫無跡象。
 *
 * 但這個設定同時決定了**所有對外請求的來源 IP**，包含 /api/analyze 打 Gemini
 * 那一支。為了縮短台股上游的延遲而改到香港 hkg1 之後，台股資料確實變快了，
 * AI 分析卻全部回 400「User location is not supported」——Gemini 不服務香港。
 *
 * 兩個需求方向相反，必須同時滿足：離台灣近，且落在 Gemini 服務的地區。
 * 實測東京 hnd1 兩者都成立，目前採用。改區域前務必確認新區域不在 Gemini
 * 的排除名單內，否則 AI 頁會整個失效，而其他功能看起來都正常。
 *
 * 註：不要在 vercel.json 裡用 `//xxx` 當註解，那個檔案的 schema 不接受
 * 未定義的屬性，加了會讓整個部署失敗（訊息為 should NOT have additional property）。
 */

import { fetchJson, toNumber } from './http.js';
import { withCache, withPartialCache, cacheGet, TTL } from './cache.js';
import { analyzeHandler } from './analyze.js';
import { fundamentalsHandler } from './fundamentals.js';
import { marketIndexHandler } from './marketIndex.js';
import { buildPeerReport, loadIndustryMap } from './peers.js';

const TWSE_OPENAPI = 'https://openapi.twse.com.tw/v1';
const TWSE_RWD = 'https://www.twse.com.tw/rwd/zh';
const TPEX_OPENAPI = 'https://www.tpex.org.tw/openapi/v1';
const TWSE_MIS = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp';
const YAHOO_CHART = 'https://query1.finance.yahoo.com/v8/finance/chart';
const FINMIND = 'https://api.finmindtrade.com/api/v4/data';

/** 一張等於一千股。 */
const SHARES_PER_LOT = 1000;

/**
 * 從物件中找出第一個鍵名符合 pattern 的值。
 *
 * 上游的欄位名稱極不穩定：證交所融資融券用中文鍵名，櫃買中心的三大法人
 * 鍵名帶有多餘空格（例如 " Foreign Investors ... -Total Sell"），
 * 寫死鍵名會在上游微調時整段壞掉，改用樣式比對。
 * @param {object} row
 * @param {RegExp} pattern
 * @returns {*}
 */
function pickKey(row, pattern) {
  if (!row) return undefined;
  const key = Object.keys(row).find((k) => pattern.test(k.trim()));
  return key === undefined ? undefined : row[key];
}

/**
 * 只接受正數，零與負數視為無效資料回傳 null。
 *
 * 報價欄位在盤前或無成交時可能是 "0.0000"，直接當成價格會算出離譜的漲跌幅。
 * @param {number|null} value
 * @returns {number|null}
 */
function positiveOrNull(value) {
  return value !== null && value > 0 ? value : null;
}

/**
 * 產生今日往前數天的日期字串（YYYYMMDD），用於逐日回溯尋找最近交易日。
 * @param {number} count
 * @returns {string[]}
 */
function recentDates(count) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const d = new Date(Date.now() - i * 86400000);
    out.push(
      `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
    );
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 股票代號名稱對照表                                                   */
/* ------------------------------------------------------------------ */

/**
 * 建立上市加上櫃的代號對照表。
 * @returns {Promise<Record<string, { code: string, name: string, market: 'TSE'|'OTC' }>>}
 */
async function loadUniverse() {
  return withPartialCache('universe', TTL.UNIVERSE, async () => {
    const map = {};
    let listedOk = false;
    let otcOk = false;

    // 上市：STOCK_DAY_ALL 每個交易日更新，含全部上市個股代號與名稱。
    try {
      const listed = await fetchJson(`${TWSE_OPENAPI}/exchangeReport/STOCK_DAY_ALL`);
      for (const row of listed ?? []) {
        const code = String(row.Code ?? '').trim();
        const name = String(row.Name ?? '').trim();
        if (code) map[code] = { code, name, market: 'TSE' };
      }
      listedOk = true;
    } catch {
      // 上市清單取用失敗不應讓整個對照表失效，繼續嘗試上櫃。
    }

    // 上櫃：櫃買中心 OpenAPI，欄位名稱與證交所完全不同。
    try {
      const otc = await fetchJson(`${TPEX_OPENAPI}/tpex_mainboard_quotes`);
      for (const row of otc ?? []) {
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        const name = String(row.CompanyName ?? '').trim();
        if (code && !map[code]) map[code] = { code, name, market: 'OTC' };
      }
      otcOk = true;
    } catch {
      // 同上，允許只有上市資料。
    }

    return { value: map, complete: listedOk && otcOk };
  });
}

/**
 * 查出個股屬於上市或上櫃，**只讀已經在快取裡的對照表，絕不觸發載入**。
 *
 * 歷史查詢只拿這個結果決定先試 .TW 還是 .TWO，猜錯的代價是多打一次 Yahoo，
 * 實測 0.2 秒。而建一次對照表要抓兩份全市場清單，正式站實測 5.4 秒——
 * 一次開頁二十幾檔各自冷啟動，每個實例都付這 5.4 秒，正是壓測時單檔
 * 拖到 27 秒的主因。用 0.2 秒的可能損失換掉 5.4 秒的必然成本。
 *
 * 對照表由前端的代號搜尋等處自然填熱，溫的時候這裡照樣受益。
 *
 * @param {string} code
 * @returns {'TSE'|'OTC'|null} 尚未快取時回傳 null
 */
function peekMarket(code) {
  const universe = cacheGet('universe');
  return universe?.[code]?.market ?? null;
}

/**
 * GET /api/universe
 * 回傳完整代號對照表，前端用於代號轉名稱與模糊搜尋。
 */
export async function universeHandler() {
  const universe = await loadUniverse();
  return {
    status: 200,
    body: { count: Object.keys(universe).length, items: Object.values(universe) },
  };
}

/* ------------------------------------------------------------------ */
/* 端點：即時報價                                                       */
/* ------------------------------------------------------------------ */

/**
 * GET /api/quote?codes=2330,2317
 *
 * 資料來源為證交所 MIS 即時系統。由於無從得知代號屬於上市或上櫃，
 * 對兩種通道都送出查詢，MIS 只會回傳存在的通道，不會報錯。
 */
export async function quoteHandler(query) {
  const codes = String(query.codes ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  if (codes.length === 0) return { status: 400, body: { error: '缺少 codes 參數' } };
  if (codes.length > 50) return { status: 400, body: { error: '單次查詢上限 50 檔' } };

  const cacheKey = `quote:${codes.slice().sort().join(',')}`;
  // 這一次是不是吃到伺服器端快取。只能在呼叫 withCache 之前問，之後就分不出來了。
  const cached = cacheGet(cacheKey) !== undefined;
  const body = await withCache(cacheKey, TTL.QUOTE, async () => {
    const rows = await fetchMisRows(codes);

    const quotes = {};
    for (const row of rows) {
      const code = row.c;
      if (!code) continue;

      const prevClose = positiveOrNull(toNumber(row.y));
      // z 為最新成交價。無成交時 MIS 可能回傳 "-"，也可能回傳 "0.0000"，
      // 後者若直接採用會算出負百分之百的跌幅，因此零與負值一律視為無效。
      //
      // z 無效時退回委託簿。**買賣兩側都要看**，否則鎖死的跌停會顯示成平盤：
      // 跌停鎖死時賣單堆在跌停價、買盤全被吃光，b 是空的；MIS 又常在沒有成交的
      // 那一個 snapshot 把 z 回成 "-"，於是 z → b → y 一路退到昨收，畫面顯示
      // 平盤、漲跌 0.00。實際發生過：2026-11-06 的 8046 南電跌停 875，
      // 畫面顯示 972（昨收），跌停一打開就恢復正常。
      //
      // 漲停鎖死是鏡像的情形：a 空、b 等於漲停價，原本的 bestBid 就能接住，
      // 這也是為什麼過去只有跌停會出錯。
      const bestBid = positiveOrNull(toNumber(String(row.b ?? '').split('_')[0]));
      const bestAsk = positiveOrNull(toNumber(String(row.a ?? '').split('_')[0]));
      const traded = positiveOrNull(toNumber(row.z)) ?? bestBid ?? bestAsk;

      // 三個都落空時，只有**還沒開盤**才可以退回昨收。
      //
      // 盤前沒有成交很正常，昨收就是當下正確的參考價，漲跌為零也是對的。
      // 但今天已經有成交量卻一個價格都取不到，那是上游這一刻沒給，不是平盤——
      // 這時回昨收等於讓畫面用一個自信的錯數字蓋掉「不知道」，而且錯得很安靜：
      // 今日損益會顯示 0，整頁合計跟著少掉這一檔的真實損益。
      //
      // 寧可給 null。todayPnl 與 positionSummary 都認得 null（損益顯示「—」、
      // 市值退回以成本計），這是全站既有的「報價缺漏」路徑，不會壞掉別的地方。
      const volume = toNumber(row.v);
      const hasTraded = Number.isFinite(volume) && volume > 0;
      const price = traded ?? (hasTraded ? null : prevClose);
      const change = price !== null && prevClose !== null ? price - prevClose : null;

      quotes[code] = {
        code,
        name: row.n ?? '',
        fullName: row.nf ?? '',
        market: row.ex === 'otc' ? 'OTC' : 'TSE',
        price,
        prevClose,
        open: toNumber(row.o),
        high: toNumber(row.h),
        low: toNumber(row.l),
        // MIS 的 v 是累積成交量，單位已是張。
        volume,
        limitUp: toNumber(row.u),
        limitDown: toNumber(row.w),
        change,
        changePercent: change !== null && prevClose ? (change / prevClose) * 100 : null,
        tradeDate: row.d ?? null,
        tradeTime: row.t ?? null,
      };
    }

    // MIS 沒回到的那幾檔改用 Yahoo。
    //
    // **逐檔補，不是整批換。** 分批之後失敗是局部的：三批裡壞一批，只有那十檔
    // 需要備援，其餘二十檔的 MIS 資料（含漲停價與跌停價）照樣留著。原本的
    // 「整批改用 Yahoo」會把已經拿到的好資料一起丟掉。
    const absent = codes.filter((c) => !quotes[c]);
    let source = 'mis';
    if (absent.length > 0) {
      // 要記下是哪幾檔。「MIS 整批失敗」與「MIS 根本不回這一檔」在結果上都是
      // 走備援，但成因完全不同：前者是暫時的、紀錄裡會有對應的失敗行；
      // 後者是那個代號在 MIS 的通道上就查不到，會一直走備援。
      // 只看 source=mixed 分不出是哪一種，得知道代號才查得下去。
      console.error(`[upstream] mis.twse.com.tw 未回傳 ${absent.length} 檔：${absent.join(',')}`);
      const fallback = await yahooFallback(absent);
      Object.assign(quotes, fallback.quotes);
      source = Object.keys(fallback.quotes).length === codes.length ? 'yahoo' : 'mixed';
    }

    // 先補救 MIS 沒給價格的那幾檔，再做收盤校正——官方收盤價的優先權最高。
    await fillMissingPrices(quotes);
    await applyOfficialClose(quotes);

    return {
      quotes,
      missing: codes.filter((c) => !quotes[c]),
      source,
      fetchedAt: new Date().toISOString(),
    };
  });

  // 成功也要留一行。
  //
  // 原本只有失敗才寫紀錄，於是「沒有紀錄」同時可能是成功、沒有請求、或吃到快取，
  // 三種情形分不出來。實際踩到過：畫面顯示備援來源、時間是剛剛，伺服器端卻一行
  // 紀錄都沒有，完全無從判斷那次請求到底發生了什麼。報價是全站最常被問
  // 「為什麼數字不對」的端點，值得這一行。
  console.log(
    `[api] quote codes=${codes.length} source=${body.source ?? '(無)'}` +
      ` missing=${body.missing?.length ?? 0} cached=${cached}` +
      // 函式真正的執行區域。Vercel 紀錄自帶的 region= 不是這個，見 README。
      ` fn=${process.env.VERCEL_REGION ?? 'local'}`
  );

  return { status: 200, body };
}

/**
 * 一次報價最多為幾檔向 Yahoo 補價。
 *
 * 補價是逐檔請求，沒有上限的話，MIS 整批失常時會一口氣送出幾十個請求，
 * 那正是先前把函式打到逾時的那種請求形狀。超過上限的部分不補，維持「—」。
 *
 * 原本是 8，對感興趣清單夠用，對持股清單不夠——績效頁一次要三十檔報價。
 * 放寬到 20 的理由是每檔的 Yahoo 結果各自快取 60 秒（`TTL.INTRADAY`）、
 * 併發也會被 `withPartialCache` 合併，所以實際上游請求是每分鐘最多 20 次，
 * 不是每次報價 20 次。與收盤那條路的上限取同一個數。
 */
const PRICE_FILL_LIMIT = 20;

/**
 * 收盤後官方資料還沒出來時，最多為幾檔向 Yahoo 問收盤價。
 *
 * 比盤中那個上限寬，因為這裡的「失敗」是每天都會發生的正常現象——證交所的
 * 日行情本來就要收盤後一段時間才公布，不是上游故障。數量也不會失控：
 * 只有 MIS 自己沒看到收盤的那幾檔才會走到這裡，而且結果快取三十分鐘。
 */
const CLOSE_FILL_LIMIT = 20;

/** MIS 的首頁，用作 Referer。 */
const MIS_INDEX = 'https://mis.twse.com.tw/stock/index.jsp';

/**
 * 一次向 MIS 查詢幾檔。
 *
 * **這個數字就是修正的本體。** 2026-12-18 的正式站紀錄顯示 MIS 的失敗型態是
 * `網路錯誤 "This operation was aborted"`，也就是 8 秒逾時被中止，不是被擋、
 * 也不是流量限制。同一分鐘內 5 檔的請求成功、27 到 30 檔的請求逾時，
 * 反覆如此——延遲是隨著查詢的檔數增加的。
 *
 * 每檔會展開成上市與上櫃兩個通道，所以 10 檔是 20 個通道，約為原本 30 檔
 * （60 個通道）的三分之一。分批之後各批並行送出，總時間不會因此變長。
 */
const MIS_CHUNK = 10;

/** 兩批之間的間隔。 */
const MIS_GAP_MS = 150;

/**
 * 整段分批查詢的時間預算，用完就不再開始新的批次，剩下的代號走 Yahoo。
 *
 * 只管「還要不要開始下一批」，不限制已經開始那一批的逾時——否則前面一慢，
 * 後面就只剩幾秒可用，被自己的預算砍掉而不是被上游拖垮。因此整段最長時間
 * 是這個預算再加一次完整逾時，仍遠低於函式的 60 秒上限。
 */
const MIS_TOTAL_BUDGET_MS = 15_000;

/**
 * 向 MIS 取回原始報價列，分批**依序**送出。
 *
 * **失敗是局部的。** 某一批失敗只影響那一批的代號，其餘批次的結果照樣採用；
 * 呼叫端再針對沒回到的代號改用 Yahoo。原本是「一個請求、全有或全無」，
 * 一次失敗就讓三十檔全部退到備援，連 MIS 已經給的漲停價與跌停價都一起丟掉。
 *
 * **為什麼依序而不是並行。** 分批之後逾時消失了，但換成另一種失敗：
 * 2026-12-18 13:22 的紀錄顯示三批在 1.5 秒內全部回
 * 「HTTP 200、宣告 JSON、內容是 21 個空白字元」，連重試的第二趟也一樣。
 * 同一份紀錄裡只送單一請求的 5 檔查詢每次都成功。失敗同時發生在並行的三個
 * 請求上，而不是隨機分布，比較像 MIS 對同一來源的瞬間負載做了取捨。
 *
 * 依序送出把瞬間併發壓到一，批次之間再隔 150 毫秒。健康時每批約 0.3 秒，
 * 三批加間隔約一秒，代價可以接受。
 *
 * **這是有證據支撐的推論，不是已證實的原因。** 那個空回應沒有任何訊息可以
 * 指認成因，而開發環境連不到 MIS 無法自己重現。若紀錄顯示沒有改善，
 * 下一步就是把批次再縮小，而不是繼續加間隔。
 *
 * 2026-12-21 的結果：三批裡有兩批成功、一批失敗（source 由 yahoo 變成 mixed），
 * 改善是真的。剩下那一批的失敗型態是 abort，而且只撐了 5.7 秒就被中止——
 * 短於預設的 8 秒逾時，原因是舊版把整段預算當成每次請求的逾時傳下去，
 * 詳見迴圈裡的註解。
 *
 * @param {string[]} codes
 * @returns {Promise<object[]>} 取得的報價列，全部失敗時為空陣列
 */
async function fetchMisRows(codes) {
  const chunks = [];
  for (let i = 0; i < codes.length; i += MIS_CHUNK) {
    chunks.push(codes.slice(i, i + MIS_CHUNK));
  }

  const deadline = Date.now() + MIS_TOTAL_BUDGET_MS;
  const rows = [];

  for (let i = 0; i < chunks.length; i += 1) {
    // 預算用完就不再送。剩下的代號會被呼叫端當成「MIS 沒回到」而改用 Yahoo，
    // 比讓使用者多等十秒還是看不到價格好。
    if (Date.now() >= deadline) break;
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, MIS_GAP_MS));

    const channels = chunks[i].flatMap((c) => [`tse_${c}.tw`, `otc_${c}.tw`]).join('|');
    const url = `${TWSE_MIS}?json=1&delay=0&ex_ch=${encodeURIComponent(channels)}&_=${Date.now()}`;
    try {
      // **刻意不把 deadline 傳下去。** 傳了的話，fetchWithRetry 會把剩餘預算
      // 當成這次請求的逾時（`Math.min(timeoutMs, remaining)`），於是前面的批次
      // 一慢，最後一批就只剩幾秒可用，被自己的預算砍掉而不是被上游拖垮。
      // 實測 2026-12-21 11:21 的最後一批在 5.7 秒就 abort，短於預設的 8 秒，
      // 正是這個形狀。預算只用來決定「還要不要開始下一批」，見迴圈開頭。
      const json = await fetchJson(url, { headers: { Referer: MIS_INDEX } });
      // 查無資料時 MIS 仍會回一個空的 msgArray，欄位本身是存在的；
      // 整個欄位不見才是取用失敗。
      if (!Array.isArray(json?.msgArray)) {
        console.error('[upstream] mis.twse.com.tw 回應缺少 msgArray');
        continue;
      }
      rows.push(...json.msgArray);
    } catch {
      // 已經在 fetchJson 裡記過了，這一批放掉，繼續試下一批。
    }
  }

  return rows;
}

/**
 * MIS 掛掉時，一次最多為幾檔向 Yahoo 取報價。
 *
 * 比補價的上限寬：這條路是「MIS 完全沒有回應」，不補就整頁空白，而不是
 * 少數幾檔顯示「—」。與端點本身的代號上限一致，不會再多。
 */
const QUOTE_FALLBACK_LIMIT = 50;

/**
 * MIS 整批取不到時，改用 Yahoo 組出報價。
 *
 * **降級，不是等價替換。** Yahoo 沒有漲停價與跌停價，那兩個欄位留空，
 * 畫面上的漲跌停方塊因此不會亮——這是誠實的，總比自己用昨收乘 10% 推算好，
 * 股票股利、減資與新股上市都會讓那個算法出錯（見 README 漲跌停一節）。
 * 名稱改由代號對照表補；對照表沒快取時就留空，不為了一個名字去拉全市場清單。
 *
 * 回傳的 `source` 會傳到前端，畫面要能說出「現在用的是備援來源」。
 *
 * @param {string[]} codes
 * @returns {Promise<{quotes: object, missing: string[], source: string, fetchedAt: string}>}
 */
async function yahooFallback(codes) {
  const universe = cacheGet('universe');
  const quotes = {};

  await Promise.all(
    codes.slice(0, QUOTE_FALLBACK_LIMIT).map(async (code) => {
      const info = universe?.[code] ?? null;
      const q = await yahooQuote(code, info?.market ?? null, `yahooquote:${code}`, TTL.QUOTE);
      if (!q) return;

      const change = q.prevClose === null ? null : round2(q.price - q.prevClose);
      quotes[code] = {
        code,
        name: info?.name ?? '',
        fullName: '',
        market: q.market,
        price: q.price,
        prevClose: q.prevClose,
        open: q.open,
        high: q.high,
        low: q.low,
        volume: q.volume,
        // Yahoo 沒有這兩個，刻意留 null 而不是推算。
        limitUp: null,
        limitDown: null,
        change,
        changePercent: change !== null && q.prevClose ? (change / q.prevClose) * 100 : null,
        tradeDate: null,
        tradeTime: null,
        priceSource: 'yahoo',
      };
    })
  );

  return {
    quotes,
    missing: codes.filter((c) => !quotes[c]),
    source: 'yahoo',
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * MIS 沒給價格時，改用 Yahoo 的分時資料補上。
 *
 * **為什麼需要第二個來源。** 跌停鎖死時 MIS 的 `z`（最新成交價）、`b`（委買）、
 * `a`（委賣）三個欄位實測全是空的——2026-11-06 的 8046 南電就是這樣。
 * 一開始以為補看委賣就能解決（跌停時賣單堆在跌停價），實際上線後顯示「—」，
 * 證明委賣那一欄也沒有。MIS 在那個狀態下到底還有沒有別的欄位帶著價格，
 * 無從得知：證交所 MIS 擋雲端機房 IP，開發環境抓不到那一刻的原始回應。
 *
 * 與其繼續猜 MIS 的欄位，不如換一個**已經確認是對的**來源。同一時間使用者
 * 看到的分時圖是正確的，而分時圖走的就是 Yahoo 這條線。
 *
 * 只在 `price` 為 null 時才動作，也就是「今天有成交量卻一個價格都取不到」。
 * 正常情形一次請求都不會多送。
 *
 * **超過上限是只補前幾檔，不是整批放棄。** 原本寫成 `> 上限就 return`，
 * 那在持股多的時候會反過來咬人：績效頁一次要三十檔報價，只要有九檔沒價格，
 * 整批補價就完全不執行，三十檔全部顯示「—」；而分析頁的感興趣清單只有幾檔，
 * 缺價數在上限內，同一檔就補得到。使用者看到的就是「分析頁有價、績效頁沒有」。
 * 上限的用意是限制請求量，不是在壓力大的時候把功能整個關掉。
 *
 * @param {Record<string, object>} quotes 會就地修改
 */
async function fillMissingPrices(quotes) {
  const targets = Object.entries(quotes)
    .filter(([, q]) => q.price === null)
    .slice(0, PRICE_FILL_LIMIT);
  if (targets.length === 0) return;

  await Promise.all(
    targets.map(async ([code, q]) => {
      const price = await yahooPrice(code, q.market, `yahooprice:${code}`, TTL.INTRADAY);
      if (price !== null) applyPrice(q, price);
    })
  );
}

/**
 * 向 Yahoo 取某一檔當日的最新成交價。
 *
 * 兩個呼叫端共用：盤中補價（MIS 給不出價格）與收盤校正的最後手段。
 * 兩者的時效需求不同，因此快取鍵與 TTL 由呼叫端決定。
 *
 * @param {string} code
 * @param {string} market 'OTC' 或 'TSE'，只用來決定先試哪個後綴
 * @param {string} cacheKey
 * @param {number} ttl
 * @returns {Promise<number|null>} 取不到回 null，絕不回昨收或零
 */
async function yahooPrice(code, market, cacheKey, ttl) {
  return (await yahooQuote(code, market, cacheKey, ttl))?.price ?? null;
}

/**
 * 向 Yahoo 取某一檔當日的報價。
 *
 * 回傳的是 MIS 報價的子集：Yahoo 沒有漲停價與跌停價，那兩個欄位一律留空。
 * **不自己用昨收乘上 10% 推算**——股票股利、減資與新股上市都會讓那個算法出錯，
 * 這是既有的決定（見 README 的漲跌停一節），不因為換了來源就放寬。
 *
 * @param {string} code
 * @param {string} market 'OTC' 或 'TSE'，只用來決定先試哪個後綴
 * @param {string} cacheKey
 * @param {number} ttl
 * @returns {Promise<{price:number, prevClose:number|null, open:number|null,
 *   high:number|null, low:number|null, volume:number|null, market:string}|null>}
 */
async function yahooQuote(code, market, cacheKey, ttl) {
  try {
    // 用 withPartialCache 而不是 withCache：取不到時回傳的 null 也會被快取，
    // 收盤那條路的 TTL 是三十分鐘，Yahoo 一次抽風就會把「查無價格」鎖住半小時。
    // complete 為 false 時只快取一分鐘，下一次輪詢就會重試。
    return await withPartialCache(cacheKey, ttl, async () => {
      // 與 historyHandler 相同的後綴策略，理由見 peekMarket。
      const suffixes = market === 'OTC' ? ['.TWO', '.TW'] : ['.TW', '.TWO'];
      for (const suffix of suffixes) {
        // try 必須在迴圈**裡面**。對照表沒快取時後綴順序是猜的，猜錯那一次
        // Yahoo 回 404、fetchJson 直接拋出；try 放在迴圈外會讓上櫃股再也試不到
        // .TWO 就放棄。intradayHandler 同樣把 try 放在迴圈裡，理由相同。
        try {
          const json = await fetchJson(`${YAHOO_CHART}/${code}${suffix}?interval=1m&range=1d`);
          const result = json?.chart?.result?.[0];
          if (!result) continue;

          // meta 的現價是 Yahoo 自己認定的最新成交價。取不到就退回
          // 最後一筆有成交的分鐘線——盤中最後幾分鐘可能是 null，要由後往前找。
          const closes = result.indicators?.quote?.[0]?.close ?? [];
          let last = null;
          for (let i = closes.length - 1; i >= 0; i -= 1) {
            if (Number.isFinite(closes[i])) {
              last = closes[i];
              break;
            }
          }
          const meta = result.meta ?? {};
          const price = round2(meta.regularMarketPrice) ?? round2(last);
          if (price !== null && price > 0) {
            return {
              value: {
                price,
                prevClose: round2(meta.chartPreviousClose) ?? round2(meta.previousClose),
                open: round2(meta.regularMarketOpen),
                high: round2(meta.regularMarketDayHigh),
                low: round2(meta.regularMarketDayLow),
                // Yahoo 的成交量單位是股，與日 K 相同，一律換算為張。
                volume: Number.isFinite(meta.regularMarketVolume)
                  ? Math.round(meta.regularMarketVolume / SHARES_PER_LOT)
                  : null,
                market: suffix === '.TWO' ? 'OTC' : 'TSE',
              },
              complete: true,
            };
          }
        } catch {
          // 這個後綴不通，換下一個。
        }
      }
      return { value: null, complete: false };
    });
  } catch {
    // 取不到就回 null，由呼叫端決定如何呈現。絕不退回昨收——那會偽裝成平盤。
    return null;
  }
}

/**
 * 把新的價格寫回一筆報價，並同步重算漲跌。
 *
 * 抽出來是因為漏算 `changePercent` 會讓畫面出現「有漲跌金額卻沒有百分比」，
 * 而三個呼叫端各寫一次遲早會漏。
 *
 * @param {object} q 會就地修改
 * @param {number} price
 * @param {string} [source] 非 MIS 的來源記號
 */
function applyPrice(q, price, source = 'yahoo') {
  q.price = price;
  q.change = q.prevClose === null ? null : round2(price - q.prevClose);
  q.changePercent = q.change !== null && q.prevClose ? (q.change / q.prevClose) * 100 : null;
  // 這個數字不是 MIS 給的。留一個記號，下次對不上時才查得出來源。
  if (source) q.priceSource = source;
}

/**
 * 收盤後把「現價」換成官方收盤價。
 *
 * MIS 的 z 是最後一筆成交價，收盤後不會再改。台股的收盤價由 13:25～13:30 的
 * 收盤集合競價決定，兩者通常相同，但不保證——實測 2026-09-01 的 00944，
 * MIS 停在 21.26，證交所公告的收盤價是 21.25。持有一萬股就差一百元，
 * 而且那個數字會被拿去跟券商對帳。
 *
 * **只在收盤後才動作，盤中完全不額外請求。** 盤中的即時價本來就該用 MIS，
 * 而官方行情要收盤後才公布。
 *
 * **閘門看的是台北的牆上時鐘，不是 MIS 回報的成交時間。** 原本用
 * `tradeTime >= '13:30'` 當「已經收盤」的代理，那對冷門股是錯的：MIS 的 `t`
 * 會停在最後一筆成交，收盤前沒再成交的那幾檔永遠過不了閘門，校正整個跳過。
 * 而那幾檔正是最需要校正的——它們的 `z` 停在收盤前，與收盤集合競價定出來的
 * 收盤價不同。實際症狀就是「各檔現價有些不是最後的收盤價」，只錯一部分。
 * 改用牆上時鐘之後條件只會變寬，原本會校正的仍然會校正。
 *
 * **官方資料還沒公布時，退而用 Yahoo。** 證交所的日行情要收盤後一段時間才
 * 出得來，13:30 到那之前官方查無今日資料，原本就只能沿用 MIS 的舊價。
 * 這段空窗期 Yahoo 已經有收盤價了（使用者看到的分時圖是對的）。
 *
 * 退路只給 `tradeTime < '13:30'` 的那幾檔，也就是 MIS 自己沒看到收盤的。
 * MIS 的 `t` 已經到 13:30 代表它收到了收盤快照，`z` 就是收盤價，不必多問。
 * 這把額外請求限制在真正可疑的少數幾檔，而不是收盤後每一檔都多打一次。
 *
 * @param {Record<string, object>} quotes 會就地修改
 */
async function applyOfficialClose(quotes) {
  // 台北的牆上時鐘。取法與 taipeiToday 相同，理由見該函式。
  const taipeiClock = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 16);
  if (taipeiClock < '13:30') return;

  const today = taipeiToday();
  const todayCompact = isoToCompact(today);
  const entries = Object.entries(quotes).filter(([, q]) => q.tradeDate === todayCompact);
  if (entries.length === 0) return;

  const month = today.slice(0, 7);
  // MIS 沒看到收盤的那幾檔，官方也查無資料時才向 Yahoo 問。
  const unseen = [];

  await Promise.all(
    entries.map(async ([code, q]) => {
      try {
        const { map } = await loadOfficialMonth(code, q.market === 'OTC' ? 'OTC' : 'TSE', month);
        const row = map.get(today);
        if (!row || !Number.isFinite(row.close) || row.close <= 0) {
          if (String(q.tradeTime ?? '') < '13:30') unseen.push([code, q]);
          return;
        }
        q.open = row.open ?? q.open;
        q.high = row.high ?? q.high;
        q.low = row.low ?? q.low;
        // 官方收盤價是最權威的來源，蓋掉先前任何補價，連記號一起清掉。
        applyPrice(q, row.close, null);
        delete q.priceSource;
      } catch {
        // 取不到就沿用 MIS 的價格，不讓報價整批失敗。
        if (String(q.tradeTime ?? '') < '13:30') unseen.push([code, q]);
      }
    })
  );

  // 同樣是「只補前幾檔」而不是整批放棄，理由見 fillMissingPrices。
  const fill = unseen.slice(0, CLOSE_FILL_LIMIT);
  if (fill.length === 0) return;
  await Promise.all(
    fill.map(async ([code, q]) => {
      // 收盤後這個數字不會再變，快取可以放長，收盤後反覆輪詢不會一直打 Yahoo。
      const price = await yahooPrice(code, q.market, `yahooclose:${code}:${today}`, TTL.DAILY);
      if (price !== null) applyPrice(q, price);
    })
  );
}

/* ------------------------------------------------------------------ */
/* 除權息與官方收盤行情                                                 */
/* ------------------------------------------------------------------ */

/**
 * 民國日期轉西元 YYYY-MM-DD。
 *
 * 兩個上游的格式不同：證交所是「115年08月18日」，櫃買是「1150818」。
 * @param {string} value
 * @returns {string|null}
 */
function rocToIso(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  // 民國年可能是二位或三位數，從尾端切出月與日比較安全。
  if (digits.length < 6) return null;
  const day = digits.slice(-2);
  const month = digits.slice(-4, -2);
  const rocYear = Number(digits.slice(0, -4));
  if (!rocYear) return null;
  return `${rocYear + 1911}-${month}-${day}`;
}

/** YYYY-MM-DD → YYYYMMDD */
function isoToCompact(iso) {
  return iso.replace(/-/g, '');
}

/**
 * 台北時間的今天。
 *
 * 不能用 `new Date().toISOString()`——那是 UTC，比台北慢八小時。
 * 台北凌晨到早上八點之間，UTC 還停在前一天，會把昨天那個已經收盤的
 * 交易日誤判成「今天」而略過校正。伺服器可能跑在任何時區，不能靠本機時間。
 * @returns {string} YYYY-MM-DD
 */
function taipeiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 取得近期的除權息資料，來源為證交所與櫃買中心。
 *
 * 為什麼不沿用 Yahoo 帶回的除權息事件：Yahoo 的事件表落後於價格。
 * 2026-08-18 有六檔 ETF 除息（00878、00891、00900、00944、00945B、00980A），
 * Yahoo 的收盤價當天就已經扣掉配息，事件表卻還沒有那一筆，
 * 結果是憑空多出一筆等於配息的虧損——以該日的部位計算是一萬六千餘元。
 * 證交所在除息當天就會公布，是這件事唯一可靠的來源。
 *
 * 證交所提供「除權息前收盤價」與「除權息參考價」，兩者相減就是當天要補回的金額。
 * 這個差額對現金股利等於每股配息，對股票股利則是參考價的調整幅度，
 * 用它做淨值還原在兩種情況下都成立（股票股利另有股數變動，需自行補交易紀錄）。
 *
 * @returns {Promise<Record<string, Record<string, number>>>} 代號 → 日期 → 每股還原金額
 */
async function loadExRights() {
  return withPartialCache('exrights', TTL.DAILY, async () => {
    const map = {};
    let twseOk = false;
    let tpexOk = false;

    /** 寫入時取較大值，避免同一天重複來源互相覆蓋成較小的金額。 */
    const put = (code, date, amount) => {
      if (!code || !date || !Number.isFinite(amount) || amount <= 0) return;
      map[code] ??= {};
      map[code][date] = Math.max(map[code][date] ?? 0, amount);
    };

    // 證交所：除權除息計算結果表。查詢區間往回一百二十天，足以涵蓋季配與月配。
    try {
      const end = new Date();
      const start = new Date(Date.now() - 120 * 86400000);
      const url =
        `${TWSE_RWD}/exRight/TWT49U?startDate=${isoToCompact(start.toISOString().slice(0, 10))}` +
        `&endDate=${isoToCompact(end.toISOString().slice(0, 10))}&response=json`;
      const json = await fetchJson(url, BULK_FETCH);
      for (const row of json?.data ?? []) {
        // 欄位順序：資料日期、股票代號、股票名稱、除權息前收盤價、除權息參考價、權值+息值
        const before = toNumber(row[3]);
        const reference = toNumber(row[4]);
        const combined = toNumber(row[5]);
        // 前收減參考價是實際的價格調整幅度；取不到時退而用申報的權值加息值。
        const amount =
          before !== null && reference !== null ? before - reference : combined;
        put(String(row[1] ?? '').trim(), rocToIso(row[0]), amount);
      }
      twseOk = true;
    } catch {
      // 單一市場失敗不應讓另一個市場的資料一起消失。
    }

    // 櫃買中心：除權息預告與結果。此表沒有參考價，只能用申報的現金股利。
    try {
      const rows = await fetchJson(`${TPEX_OPENAPI}/tpex_exright_prepost`, BULK_FETCH);
      for (const row of rows ?? []) {
        put(
          String(row.SecuritiesCompanyCode ?? '').trim(),
          rocToIso(row.ExRrightsExDividendDate),
          toNumber(row.CashDividend)
        );
      }
      tpexOk = true;
    } catch {
      // 同上。
    }

    return { value: map, complete: twseOk && tpexOk };
  });
}

/**
 * 把上游的日期字串正規化為 YYYY-MM-DD，取不到有效日期時回傳 null。
 *
 * FinMind 的日期欄位在資料尚未公告時可能是空字串或 0000-00-00，
 * 直接當成日期用會在介面上顯示出一個不存在的日子。
 *
 * @param {*} value
 * @returns {string|null}
 */
function normalizeIsoDate(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text.startsWith('0000')) return null;
  return text;
}

/**
 * 取得單檔的「除息日 → 現金股利發放日」對照。
 *
 * 為什麼要另外查一次：證交所的除權除息預告表與櫃買的除權息預告都只給除息日，
 * 沒有發放日——那兩張表的用途是除息當天的參考價計算，不是股利撥付。
 * 發放日要到 FinMind 的 TaiwanStockDividend 才有。
 *
 * **以除息日為鍵，不是取最近一筆。** 月配 ETF 一年有十二次配息，
 * 取最近一筆會把上一次的發放日安到這一次頭上，而那個日期看起來完全合理，
 * 錯了也不會有人發現。
 *
 * 股利政策一年只變動幾次，快取一天即可，TTL 設短只是消耗 FinMind 的每小時額度。
 *
 * @param {string} code
 * @param {string} token
 * @returns {Promise<Record<string, string>>}
 */
async function loadPaymentDates(code, token) {
  return withCache(`dividend:payment:${code}`, TTL.FUNDAMENTAL, async () => {
    const start = new Date(Date.now() - 730 * 86400 * 1000).toISOString().slice(0, 10);
    const url =
      `${FINMIND}?dataset=TaiwanStockDividend` +
      `&data_id=${encodeURIComponent(code)}&start_date=${start}`;
    const json = await fetchJson(url, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 8000,
      retries: 0,
    });

    const map = {};
    for (const row of json?.data ?? []) {
      // 鍵名以樣式比對取得。這兩個欄位的兄弟欄位（CashEarningsDistribution 等）
      // 專案已在用，但鍵名仍以比對取值，與 handlers.js 其餘部分的慣例一致。
      const exDate = normalizeIsoDate(pickKey(row, /^CashExDividendTradingDate$/i));
      const payDate = normalizeIsoDate(pickKey(row, /^CashDividendPaymentDate$/i));
      if (exDate && payDate) map[exDate] = payDate;
    }
    return map;
  });
}

/**
 * 一次請求最多查幾檔的發放日。
 *
 * 實際查詢數遠低於此：只查「在使用者清單中，而且確實有即將除息」的那幾檔，
 * 一般是零到五檔。這個上限只是擋掉異常的大量請求。
 */
const PAYMENT_LOOKUP_LIMIT = 30;

/**
 * GET /api/exdividend[?codes=2330,0056]
 *
 * 即將除權息的標的。來源為證交所的除權除息預告表與櫃買的除權息預告，
 * 兩者都只涵蓋已公告的區間（實測約往後兩個月）。
 *
 * 與 loadExRights() 的差別：那個用的是**結果表**，只有已經發生的，
 * 用途是還原歷史淨值；這裡要的是還沒發生的，用途是提醒。
 *
 * 配息金額可能尚未定案。證交所在該欄位放的是「待公告實際收益分配金額」這串文字
 * （而且帶 HTML 標籤），此時金額回傳 null，由介面顯示「金額待公告」，
 * 不可當成零——那會讓使用者以為這次不配息。
 *
 * 帶入 codes 時，會對其中確實即將除息的那幾檔補上現金股利發放日（需 FINMIND_TOKEN）。
 * 全市場清單本身不分代號、共用同一份快取，發放日是在那之後才併上去的，
 * 因此不同的 codes 不會各自重建一份全市場清單。
 */
export async function exDividendHandler(query = {}, env = {}) {
  const today = new Date().toISOString().slice(0, 10);

  const body = await withPartialCache('exdividend:upcoming', TTL.DAILY, async () => {
    const items = [];
    let twseOk = false;
    let tpexOk = false;

    // 證交所：除權除息預告表。不帶日期參數，回傳的就是目前已公告的整個區間。
    try {
      const json = await fetchJson(`${TWSE_RWD}/exRight/TWT48U?response=json`, BULK_FETCH);
      for (const row of json?.data ?? []) {
        const date = rocToIso(row[0]);
        const code = String(row[1] ?? '').trim();
        if (!date || !code || date < today) continue;
        items.push({
          code,
          name: String(row[2] ?? '').trim(),
          date,
          // 欄位順序：日期、代號、名稱、權/息、無償配股率、現金增資配股率、認購價、現金股利
          cash: toNumber(row[7]),
          stock: toNumber(row[4]),
          kind: String(row[3] ?? '').trim(),
          market: 'TSE',
        });
      }
      twseOk = true;
    } catch {
      // 單一市場失敗不應讓另一個市場的提醒一起消失。
    }

    // 櫃買：除權息預告與結果同表，需自行濾掉已發生的日期。
    try {
      const rows = await fetchJson(`${TPEX_OPENAPI}/tpex_exright_prepost`, BULK_FETCH);
      for (const row of rows ?? []) {
        const date = rocToIso(row.ExRrightsExDividendDate);
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        if (!date || !code || date < today) continue;
        items.push({
          code,
          name: String(row.CompanyName ?? '').trim(),
          date,
          cash: toNumber(row.CashDividend),
          stock: toNumber(row.StockDividendRatio),
          kind: String(row.ExRrightsExDividend ?? '').trim(),
          market: 'OTC',
        });
      }
      tpexOk = true;
    } catch {
      // 同上。
    }

    items.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code));
    return {
      value: { items, from: today, fetchedAt: new Date().toISOString() },
      complete: twseOk && tpexOk,
    };
  });

  const codes = new Set(
    String(query.codes ?? '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean)
      .slice(0, PAYMENT_LOOKUP_LIMIT)
  );
  if (codes.size === 0 || !env.FINMIND_TOKEN) return { status: 200, body };

  // 只查「在清單中，而且確實有即將除息」的那幾檔。持有二十幾檔時，
  // 同一個月真正要除息的通常只有幾檔，對全部持股查是白費額度。
  const targets = [...new Set(body.items.filter((i) => codes.has(i.code)).map((i) => i.code))];
  if (targets.length === 0) return { status: 200, body };

  const entries = await Promise.all(
    targets.map(async (code) => {
      try {
        return [code, await loadPaymentDates(code, env.FINMIND_TOKEN)];
      } catch {
        // 發放日是加值資訊。取不到就留白讓介面顯示「待公告」，
        // 不能讓它把整份除息提醒一起拖垮。
        return [code, {}];
      }
    })
  );
  const byCode = Object.fromEntries(entries);

  // 一律產生新物件，不改動快取中的那份——那份會被後續所有請求共用。
  return {
    status: 200,
    body: {
      ...body,
      items: body.items.map((item) => ({
        ...item,
        payDate: byCode[item.code]?.[item.date] ?? null,
      })),
    },
  };
}

/**
 * 從表格中依欄位名稱取出數值，找不到欄位回傳 null。
 * @param {string[]} fields
 * @param {string[]} row
 * @param {string} name
 * @returns {number|null}
 */
function cellByField(fields, row, name) {
  const index = fields.indexOf(name);
  return index === -1 ? null : toNumber(row[index]);
}

/**
 * 同上，但取原始字串。日期欄位不能經過 toNumber。
 * @param {string[]} fields
 * @param {string[]} row
 * @param {string} name
 * @returns {string}
 */
function cellByFieldRaw(fields, row, name) {
  const index = fields.indexOf(name);
  return index === -1 ? '' : String(row[index] ?? '');
}

/**
 * 取得某一交易日的全市場官方行情。
 *
 * 存在的理由是 Yahoo 對台股 ETF 的日線不可靠，而且有兩種不同的壞法：
 *
 * 1. **缺值**：近一兩天的 close 是 null。跳過那天會讓該日損益變成零，
 *    隔天則同時承擔兩天的漲跌——總額沒錯，但逐日數字全部對不上。
 * 2. **錯值**：2026-08-17 的 00940，Yahoo 給 12.54，證交所是 12.46。
 *    這種錯誤不會自己浮現，只會讓當天與隔天的損益各錯一段。
 *
 * 因此近期的收盤價一律以證交所與櫃買的官方行情為準，不只是補缺值。
 *
 * 兩個市場分開查也分開快取。只持有上市股時不必去打櫃買，而且櫃買掛掉時
 * 上市的結果不會跟著被標成不完整、每分鐘重試一次。
 *
 * **改成「單檔單月」而不是「全市場單日」是為了修 504。**
 *
 * 原本 TSE 走 `MI_INDEX?type=ALL`，那是**單日 4.5 MB、耗時 4.2 秒**的全市場行情，
 * 而且校正三天就要打三次。一次開頁會同時查二十幾檔歷史，每檔在各自的
 * serverless 實例上冷啟動（跨實例不共用記憶體快取），等於同時向證交所要
 * 三百多 MB。上游一慢就撞上逾時，整個 /api/history 回 504。
 *
 * 改用單檔端點後：**2.4 KB、0.12 秒，而且一次涵蓋整個月**。
 * 實測同一份資料，體積約為原本的一千九百分之一。
 *
 * @param {string} code 股票代號
 * @param {'TSE'|'OTC'} market
 * @param {string} month YYYY-MM
 * @returns {Promise<Map<string, {open:number|null, high:number|null, low:number|null, close:number}>>}
 */
async function loadOfficialMonth(code, market, month) {
  return withPartialCache(`officialmonth:${market}:${code}:${month}`, TTL.DAILY, async () => {
    const [year, mon] = month.split('-');
    // 兩個市場的網址、日期格式與欄位名稱全都不同，只有「一個月一張表」的結構相同。
    const spec =
      market === 'OTC'
        ? {
            url:
              `https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock` +
              `?code=${encodeURIComponent(code)}&date=${year}/${mon}/01&id=&response=json`,
            date: '日 期',
            open: '開盤',
            high: '最高',
            low: '最低',
            close: '收盤',
          }
        : {
            url:
              `${TWSE_RWD}/afterTrading/STOCK_DAY` +
              `?stockNo=${encodeURIComponent(code)}&date=${year}${mon}01&response=json`,
            date: '日期',
            open: '開盤價',
            high: '最高價',
            low: '最低價',
            close: '收盤價',
          };

    const map = new Map();
    // 「取用失敗」與「這個月本來就沒有資料」必須分開。
    // 用 map.size 去推會把新上市、當月尚未開盤這些正常情形誤判成失敗。
    let ok = true;
    try {
      const json = await fetchJson(spec.url, OFFICIAL_FETCH);
      // TWSE 把資料放在頂層的 fields/data，TPEx 放在 tables 陣列裡，兩種都要能讀。
      const tables = json?.tables ?? (json?.fields ? [{ fields: json.fields, data: json.data }] : []);
      for (const table of tables) {
        const fields = (table.fields ?? []).map((f) => String(f).trim());
        if (!fields.includes(spec.close)) continue;
        for (const row of table.data ?? []) {
          const isoDate = rocToIso(cellByFieldRaw(fields, row, spec.date));
          const close = cellByField(fields, row, spec.close);
          // 無成交的日子開高低收會是「--」，解析後為 null，整列跳過。
          if (!isoDate || close === null || close <= 0) continue;
          map.set(isoDate, {
            open: cellByField(fields, row, spec.open),
            high: cellByField(fields, row, spec.high),
            low: cellByField(fields, row, spec.low),
            close,
          });
        }
        break;
      }
    } catch {
      // 取不到就沿用 Yahoo 的數字，不讓整個歷史查詢失敗。但要讓呼叫端知道，
      // 否則一次逾時就會讓那一檔的收盤價整天停在未校正的數字，而且毫無跡象。
      ok = false;
    }

    // 空結果不視為完整，讓當月尚未有資料的情形能很快重試。
    return { value: { map, ok }, complete: map.size > 0 };
  });
}

/**
 * 以官方行情校正的月份數（含當月）。
 *
 * **原本只校正最近三個交易日，那樣不夠。**
 *
 * Yahoo 對部分標的回傳的是「還原股價」——除息日之前的每一根都被往下調整過。
 * 實測 1453：2026-08-28 除息 0.35 元，8/03～8/27 每一天都比證交所低約 0.33，
 * 比值固定 0.9709；而 8/28 起又變回未還原。`close` 與 `adjclose` 兩個欄位
 * 給的是同一組數字，因此無法改讀另一個欄位繞過。
 *
 * 這對本專案是實質錯誤：權益曲線另外在除息日把配息當現金加回，
 * 若價格序列也已經還原過，等於同一筆配息算了兩次；而且還原與未還原的交界
 * 會生出一段假漲幅——實測 1453 在 8/28 那天憑空多出約 2,572 元。
 *
 * 單檔月報表只有兩三 KB，一次涵蓋整個月，因此改成校正最近幾個月的每一天。
 *
 * **取三個月而不是兩個月，是為了避開交界的假跳空。** 校正區間的第一天會拿
 * 未校正的前一天當基準，那個落差會整包變成當天的損益：實測只校正兩個月時，
 * 8/03 相對 7/31 憑空多出 2,451 元。多補一個月，交界就落在對帳區間之外。
 * 再往前的資料仍可能是還原價，需要對更早的期間時要再調大。
 */
const OFFICIAL_CLOSE_MONTHS = 3;

/**
 * 官方行情的取用預算。
 *
 * 單檔月報表只有兩三 KB、實測 0.12 秒，逾時給五秒已經很寬鬆，還可以重試一次。
 * 這與先前的全市場行情不同——那個回應有 4.5 MB，只能設短逾時且不重試。
 */
const OFFICIAL_FETCH = { timeoutMs: 5000, retries: 1 };

/**
 * 除權息表的取用預算。
 *
 * 這幾個上游的回應是上千列，而且是每次冷啟動必打的。逾時設短、不重試，
 * 失敗就少一層資訊，讓整個請求逾時卻是完全沒有資料。
 */
const BULK_FETCH = { timeoutMs: 6000, retries: 0 };

/* ------------------------------------------------------------------ */
/* 端點：歷史 K 線                                                      */
/* ------------------------------------------------------------------ */

/**
 * GET /api/history?code=2330&range=1y&interval=1d
 *
 * 資料來源 Yahoo Finance。台股代號需加市場後綴：上市 .TW、上櫃 .TWO。
 * 對照表查不到時，兩種後綴依序嘗試。
 *
 * 一併帶回除權息資料。收盤價是未還原的原始價格，除息當天會直接跌掉配息金額；
 * 績效計算若只看價差，那一天會憑空多出一筆等於配息的虧損。
 * 把配息金額交給前端，權益曲線才能在除息日補回這筆現金。
 *
 * 除權息以證交所與櫃買的官方資料為準——Yahoo 的事件表會落後於它自己的價格。
 * Yahoo 近期缺漏的收盤價也會用證交所的每日收盤行情補上。
 */
export async function historyHandler(query) {
  const code = String(query.code ?? '').trim();
  const range = String(query.range ?? '1y');
  const interval = String(query.interval ?? '1d');

  if (!/^\d{4,6}[A-Z]?$/.test(code)) {
    return { status: 400, body: { error: '代號格式不正確' } };
  }
  if (!['1d', '1wk', '1mo'].includes(interval)) {
    return { status: 400, body: { error: 'interval 僅支援 1d / 1wk / 1mo' } };
  }
  if (!['1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'max'].includes(range)) {
    return { status: 400, body: { error: 'range 參數不在允許清單' } };
  }

  const cacheKey = `history:${code}:${range}:${interval}`;
  // withPartialCache 而不是 withCache：官方行情取不到時這份資料是殘缺的，
  // 只能快取一分鐘等著重試，不能當成好資料鎖住十分鐘。理由見下方 droppedPast。
  const body = await withPartialCache(cacheKey, TTL.HISTORY, async () => {
    // 只在對照表已經快取時用它決定順序，沒有就直接用預設順序——
    // 為了排順序而去建一次對照表並不划算，理由見 peekMarket。
    const market = peekMarket(code);
    // 兩種後綴都會嘗試，順序猜錯只是多打一次 Yahoo。
    const suffixes = market === 'OTC' ? ['.TWO', '.TW'] : ['.TW', '.TWO'];

    let lastError;
    for (const suffix of suffixes) {
      try {
        const url = `${YAHOO_CHART}/${code}${suffix}?interval=${interval}&range=${range}&events=div`;
        const json = await fetchJson(url);
        const result = json?.chart?.result?.[0];
        if (!result?.timestamp?.length) {
          lastError = new Error('無資料');
          continue;
        }

        const q = result.indicators.quote[0];
        const raw = result.timestamp.map((ts, i) => ({
          date: new Date(ts * 1000).toISOString().slice(0, 10),
          open: q.open?.[i] ?? null,
          high: q.high?.[i] ?? null,
          low: q.low?.[i] ?? null,
          close: q.close?.[i] ?? null,
          // Yahoo 的成交量單位是股，換算為張與報價端點一致。
          volume: q.volume?.[i] == null ? null : q.volume[i] / SHARES_PER_LOT,
        }));

        // 近幾個交易日改以證交所與櫃買的官方行情為準，Yahoo 只作為更早期資料的來源。
        // 這一步同時處理 Yahoo 的缺值與錯值，兩種情況都出現過。
        // 只校正「今天以前」的日期。
        //
        // 官方收盤行情要等收盤後才會公布，盤中查今天必然是空的——
        // 空結果會被標成不完整而只快取一分鐘，於是每分鐘重抓一次全市場行情，
        // 是純粹的浪費，也是最容易讓整個請求逾時的一段。
        // 而今天那根 K 棒在權益曲線裡本來就會被即時報價覆蓋，根本用不到官方值。
        const todayIso = taipeiToday();
        // 最近 N 個月的月報表。一份就涵蓋整個月，因此校正的天數多寡不影響請求數。
        const months = [];
        const cursor = new Date(`${todayIso.slice(0, 7)}-01T00:00:00Z`);
        for (let i = 0; i < OFFICIAL_CLOSE_MONTHS; i += 1) {
          months.push(cursor.toISOString().slice(0, 7));
          cursor.setUTCMonth(cursor.getUTCMonth() - 1);
        }

        const official = new Map();
        // 有任何一個月取用失敗，這份資料就是未校正完成的。
        let officialOk = true;
        for (const part of await Promise.all(
          months.map((m) => loadOfficialMonth(code, suffix === '.TWO' ? 'OTC' : 'TSE', m))
        )) {
          if (!part.ok) officialOk = false;
          for (const [date, row] of part.map) official.set(date, row);
        }

        let corrected = 0;
        // 今天也校正，但只在官方已經公布時（收盤後）。盤中月報表裡沒有今天那列，
        // official.has 自然為 false，因此不需要另外判斷是否收盤。
        const recent = raw.filter((c) => official.has(c.date));
        recent.forEach((candle) => {
          const row = official.get(candle.date);
          if (!row) return;
          // Yahoo 的價格是浮點數，直接比對會把 12.489999771 與 12.49 當成不同，
          // 這個計數只是給人看的，用半個最小跳動單位當容差。
          if (candle.close === null || Math.abs(candle.close - row.close) > 0.005) corrected += 1;
          candle.open = row.open ?? candle.open;
          candle.high = row.high ?? candle.high;
          candle.low = row.low ?? candle.low;
          candle.close = row.close;
        });

        /*
         * 官方有、Yahoo **整根沒回傳**的交易日，直接以官方資料補上。
         *
         * 上面那段只校正「已經存在的列」。Yahoo 若給 null 收盤，校正後就有值；
         * 但它也會**整根不回傳**，那種情形校正碰不到，那一天就永遠不存在。
         *
         * 實測 2026-09-29：0056、00713、00878、00891、00900、00904、00915、00919、
         * 00929、00940、00944、00403A 等十五檔 ETF 在 Yahoo 的序列裡沒有那一天，
         * 而證交所的月報表有。症狀是每日損益被挪到下一個有價格的日子，
         * 而且重抓完全無效——Yahoo 每次都給同一份缺漏的資料。
         * 這與 2026-08-17 那次是同一批 ETF，屬於 Yahoo 對台股 ETF 的慣性缺漏。
         *
         * 官方月報表本來就已經抓回來了（上面用來校正收盤價），拿它補洞不需要
         * 任何額外請求。
         *
         * 兩道界線：
         *
         * - **不補今天。** 今天在權益曲線裡一律以即時報價評價，補了也用不到；
         *   而盤中官方月報表還沒有今天那列，本來就補不了。
         * - **不補早於 Yahoo 序列起點的日期。** 官方資料涵蓋最近三個月，
         *   range=1mo 時會比 Yahoo 的區間更長，補進去等於擅自延長查詢範圍。
         *
         * 成交量留 null：官方月報表的成交量欄位在上市與上櫃的單位不同
         * （股與仟股），為了一根補上的 K 棒去處理那個單位陷阱不值得。
         * 損益完全不用成交量，只有量能比會受一天影響。
         */
        const firstRawDate = raw[0]?.date;
        let inserted = 0;
        for (const [date, row] of official) {
          if (date >= todayIso) continue;
          if (firstRawDate && date < firstRawDate) continue;
          if (raw.some((c) => c.date === date)) continue;
          raw.push({
            date,
            open: row.open,
            high: row.high,
            low: row.low,
            close: row.close,
            volume: null,
          });
          inserted += 1;
        }
        if (inserted > 0) raw.sort((a, b) => a.date.localeCompare(b.date));

        // 仍為 null 的空列必須濾掉，保留會讓指標計算出錯。
        const candles = raw.filter((c) => c.close !== null);

        // 濾掉的若是「今天以前」的交易日，代表這份資料有洞。
        //
        // Yahoo 對台股 ETF 常常給 null 收盤（實測 00915 的 2026-09-07），
        // 正常情況由上面的官方月報表補上；官方那一趟失敗時就補不了，
        // 那一天會整根消失。缺一根 K 棒不會有任何錯誤訊息，症狀是
        // **當日損益被挪到下一個有價格的日子**——缺的那天少算它的漲跌，
        // 隔天一次補回來。實測五檔 ETF 同時缺 09-07 時，9/07 與 9/08 各差七千多元。
        //
        // 因此這種結果必須標成不完整，只快取一分鐘。先前一律當成好資料鎖十分鐘，
        // 上游一次限流就會讓所有裝置在那十分鐘內都拿到有洞的資料。
        //
        // 只算「官方校正涵蓋得到」的那幾個月，而且不算今天。
        //
        // 這兩個界線都不能少：
        //
        // - **今天那一根不算**：盤前 Yahoo 給 null 是正常的，官方行情也還沒公布，
        //   算進去會讓開盤前的每一分鐘都在重抓。
        // - **超出校正窗的不算**：range=2y 時，兩年前那些 Yahoo 缺值本來就補不了，
        //   重抓一百次還是缺。算進去會讓每一份長區間的歷史都被判為不完整、
        //   每分鐘重建一次——實測 28 檔持股有 11 檔會中，那正是先前把
        //   /api/history 打到 504 的請求形狀。
        const correctableFrom = `${months[months.length - 1]}-01`;
        const droppedPast = raw.filter(
          (c) => c.close === null && c.date < todayIso && c.date >= correctableFrom
        ).length;

        // 另一種缺漏：Yahoo 的序列**整根少掉**，不是給 null。
        //
        // 上面那個計數只看得到「有這一列但收盤是 null」，看不到「這一天根本沒回傳」。
        // 最常見的形狀是**尾端落後**：Yahoo 的資料停在某一天，後面幾個交易日全無。
        // 那種回應會被判為完整而快取十分鐘，於是抓到它的裝置整天都拿到殘缺資料，
        // 另一台正常，兩台的每日損益因此對不起來——症狀是「數字怪怪的」，
        // 完全看不出是資料缺漏。
        //
        // 官方月報表已經抓好了（上面用來校正收盤價），它的日期就是這一檔真正
        // 有交易的日子，拿來比對即可涵蓋這種形狀。官方那一趟失敗時 official 是空的，
        // 計數自然為零，不會誤報。
        // 界線與上面補洞那段一致：早於 Yahoo 序列起點的官方日期不算缺漏。
        // 官方資料涵蓋最近三個月，range=1mo 時會比 Yahoo 的區間更長，
        // 少了這道界線，短區間的查詢會永遠被判為不完整而只快取一分鐘。
        const rawDates = new Set(raw.map((c) => c.date));
        const absentDays = [...official.keys()].filter(
          (d) =>
            d < todayIso &&
            d >= correctableFrom &&
            (!firstRawDate || d >= firstRawDate) &&
            !rawDates.has(d)
        ).length;

        // 除權息以證交所與櫃買的官方資料為準，Yahoo 的事件表僅作為補充。
        //
        // Yahoo 的事件表落後於它自己的價格：除息當天收盤價已經扣掉配息，
        // 事件表卻還沒有那一筆，權益曲線會因此多出一筆等於配息的虧損。
        const officialDividends = (await loadExRights())[code] ?? {};
        const byDate = new Map();
        for (const ev of Object.values(result.events?.dividends ?? {})) {
          const date = new Date(ev.date * 1000).toISOString().slice(0, 10);
          if (Number.isFinite(ev.amount) && ev.amount > 0) byDate.set(date, ev.amount);
        }
        // 官方資料後寫入，同一天以官方為準。
        for (const [date, amount] of Object.entries(officialDividends)) byDate.set(date, amount);

        const first = candles[0]?.date;
        const last = candles[candles.length - 1]?.date;
        const dividends = [...byDate.entries()]
          .map(([date, amount]) => ({ date, amount }))
          // 落在本次 K 線區間之外的配息與這段曲線無關，帶出去只會讓使用端誤用。
          .filter((d) => (!first || d.date >= first) && (!last || d.date <= last))
          .sort((a, b) => a.date.localeCompare(b.date));

        return {
          value: {
            code,
            symbol: `${code}${suffix}`,
            market: suffix === '.TWO' ? 'OTC' : 'TSE',
            currency: result.meta?.currency ?? 'TWD',
            candles,
            dividends,
            // 近幾日有幾根 K 棒的收盤價與 Yahoo 不同，已改用官方數字。供除錯對帳用。
            correctedCloses: corrected,
            // Yahoo 整根沒回傳、由官方月報表補上的 K 棒數。同樣供除錯對帳用。
            insertedCloses: inserted,
            // 這份資料少了幾個過去的交易日。使用端據此知道逐日損益不可信。
            // 兩種缺漏形狀都算進來：有列但收盤為 null，以及整根沒回傳。
            missingPastDays: droppedPast + absentDays,
            // 官方行情有沒有全部取到。取不到時收盤價仍是 Yahoo 的原始數字。
            officialOk,
            fetchedAt: new Date().toISOString(),
          },
          // **官方校正失敗也算不完整。** 這一行原本只看 K 棒有沒有缺，
          // 於是校正失敗的資料會被當成好資料鎖住十分鐘——而上方的註解
          // 早就寫著「官方行情取不到時這份資料是殘缺的，只能快取一分鐘等著重試」，
          // 意圖寫對了、實作沒跟上。實際發生過：www.tpex.org.tw 逾時，
          // 上櫃股的收盤價整天停在未校正的數字，畫面上毫無跡象。
          complete: droppedPast + absentDays === 0 && officialOk,
        };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error('查無歷史資料');
  });

  return { status: 200, body };
}

/* ------------------------------------------------------------------ */
/* 端點：融資融券                                                       */
/* ------------------------------------------------------------------ */

/**
 * 建立單一標的的融資融券資料結構。
 * @param {object} base 代號、名稱、日期
 * @param {number|null} marginBalance 融資今日餘額（張）
 * @param {number|null} marginPrev 融資前日餘額（張）
 * @param {number|null} shortBalance 融券今日餘額（張）
 * @param {number|null} shortPrev 融券前日餘額（張）
 */
function buildMarginRow(base, marginBalance, marginPrev, shortBalance, shortPrev) {
  return {
    ...base,
    marginBalance,
    marginPrevBalance: marginPrev,
    marginChange:
      marginBalance !== null && marginPrev !== null ? marginBalance - marginPrev : null,
    marginChangePercent:
      marginBalance !== null && marginPrev ? ((marginBalance - marginPrev) / marginPrev) * 100 : null,
    shortBalance,
    shortPrevBalance: shortPrev,
    shortChange: shortBalance !== null && shortPrev !== null ? shortBalance - shortPrev : null,
    shortChangePercent:
      shortBalance !== null && shortPrev ? ((shortBalance - shortPrev) / shortPrev) * 100 : null,
    // 券資比反映軋空壓力，融資餘額為零時無意義。
    shortMarginRatio:
      shortBalance !== null && marginBalance ? (shortBalance / marginBalance) * 100 : null,
  };
}

/**
 * GET /api/margin?codes=2330,6488
 *
 * 上市取證交所 MI_MARGN（中文欄位名），上櫃取櫃買中心 margin_balance（英文欄位名）。
 * 兩邊都是一次回傳全市場，整包快取後依代號過濾，比逐檔查詢有效率。單位為張。
 */
export async function marginHandler(query) {
  const codes = String(query.codes ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  const all = await withPartialCache('margin:all', TTL.DAILY, async () => {
    const map = {};
    let listedOk = false;
    let otcOk = false;

    // 上市。證交所此端點使用中文欄位名稱。
    try {
      const rows = await fetchJson(`${TWSE_OPENAPI}/exchangeReport/MI_MARGN`);
      for (const row of rows ?? []) {
        const code = String(pickKey(row, /^股票代號$/) ?? '').trim();
        if (!code) continue;
        map[code] = buildMarginRow(
          {
            code,
            name: String(pickKey(row, /^股票名稱$/) ?? '').trim(),
            market: 'TSE',
            date: String(pickKey(row, /^日期$|^Date$/i) ?? ''),
          },
          toNumber(pickKey(row, /^融資今日餘額$/)),
          toNumber(pickKey(row, /^融資前日餘額$/)),
          toNumber(pickKey(row, /^融券今日餘額$/)),
          toNumber(pickKey(row, /^融券前日餘額$/))
        );
      }
      listedOk = true;
    } catch {
      // 單一市場失敗不影響另一市場。
    }

    // 上櫃。
    try {
      const rows = await fetchJson(`${TPEX_OPENAPI}/tpex_mainboard_margin_balance`);
      for (const row of rows ?? []) {
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        if (!code || map[code]) continue;
        map[code] = buildMarginRow(
          {
            code,
            name: String(row.CompanyName ?? '').trim(),
            market: 'OTC',
            date: String(row.Date ?? ''),
          },
          toNumber(row.MarginPurchaseBalance),
          toNumber(row.MarginPurchaseBalancePreviousDay),
          toNumber(row.ShortSaleBalance),
          toNumber(row.ShortSaleBalancePreviousDay)
        );
      }
      otcOk = true;
    } catch {
      // 同上。
    }

    return { value: map, complete: listedOk && otcOk };
  });

  const picked = codes.length ? Object.fromEntries(codes.map((c) => [c, all[c] ?? null])) : all;
  return { status: 200, body: { items: picked, fetchedAt: new Date().toISOString() } };
}

/* ------------------------------------------------------------------ */
/* 端點：三大法人買賣超                                                  */
/* ------------------------------------------------------------------ */

/**
 * 取得上市三大法人買賣超。
 *
 * 證交所 OpenAPI 並未提供 T86，只能改用官網的 rwd 端點，它需要指定日期，
 * 且假日與尚未收盤時會回傳空資料，因此逐日往前回溯到最近一個有資料的交易日。
 * 回傳格式是 { fields, data } 的欄位陣列，需依欄位名稱找出索引再對應。
 * 原始單位為股。
 * @returns {Promise<Record<string, object>>}
 */
async function loadListedInstitutional() {
  for (const date of recentDates(8)) {
    let json;
    try {
      json = await fetchJson(`${TWSE_RWD}/fund/T86?date=${date}&selectType=ALL&response=json`, {
        headers: { Referer: 'https://www.twse.com.tw/zh/trading/foreign/t86.html' },
        // 逐日回溯本身就是一種重試機制，單次請求不再重試，逾時也壓短。
        // 否則最壞情況是 8 個日期各自重試三次，累積時間會超過函式執行上限。
        // 保留 8 天的回溯範圍是為了跨過農曆年的連續休市。
        timeoutMs: 4000,
        retries: 0,
      });
    } catch {
      continue;
    }
    if (json?.stat !== 'OK' || !Array.isArray(json.data) || json.data.length === 0) continue;

    const fields = json.fields ?? [];
    const indexOf = (pattern) => fields.findIndex((f) => pattern.test(String(f)));

    const iCode = indexOf(/證券代號/);
    const iName = indexOf(/證券名稱/);
    const iForeignMain = indexOf(/^外陸資買賣超股數/);
    const iForeignDealer = indexOf(/^外資自營商買賣超股數/);
    const iTrust = indexOf(/^投信買賣超股數/);
    const iDealer = indexOf(/^自營商買賣超股數$/);
    const iTotal = indexOf(/^三大法人買賣超股數/);

    const map = {};
    for (const row of json.data) {
      const code = String(row[iCode] ?? '').trim();
      if (!code) continue;

      // 市場慣稱的「外資」是外陸資與外資自營商的合計。
      const foreign = (toNumber(row[iForeignMain]) ?? 0) + (toNumber(row[iForeignDealer]) ?? 0);
      const trust = toNumber(row[iTrust]) ?? 0;
      const dealer = toNumber(row[iDealer]) ?? 0;
      const total = toNumber(row[iTotal]);

      map[code] = {
        code,
        name: String(row[iName] ?? '').trim(),
        market: 'TSE',
        date: json.date ?? date,
        foreign: foreign / SHARES_PER_LOT,
        trust: trust / SHARES_PER_LOT,
        dealer: dealer / SHARES_PER_LOT,
        total: (total ?? foreign + trust + dealer) / SHARES_PER_LOT,
      };
    }
    if (Object.keys(map).length > 0) return map;
  }
  return {};
}

/**
 * 取得上櫃三大法人買賣超。
 *
 * 櫃買中心 OpenAPI 的欄位名稱含有不規則空格，只能用樣式比對。原始單位為股。
 * @returns {Promise<Record<string, object>>}
 */
async function loadOtcInstitutional() {
  const rows = await fetchJson(`${TPEX_OPENAPI}/tpex_3insti_daily_trading`);
  const map = {};
  for (const row of rows ?? []) {
    const code = String(row.SecuritiesCompanyCode ?? '').trim();
    if (!code) continue;

    // 「ForeignInvestorsIncludeMainlandAreaInvestors-Difference」已是含外資自營商的合計，
    // 優先採用，缺漏時才用不含外資自營商的欄位加上外資自營商欄位。
    const foreignAll = toNumber(pickKey(row, /^ForeignInvestorsInclude\s*MainlandAreaInvestors-Difference$/i));
    const foreignExcl = toNumber(pickKey(row, /Foreign Investors.*Dealers excluded\)-Difference$/i)) ?? 0;
    const foreignDealer = toNumber(pickKey(row, /^ForeignDealers-Difference$/i)) ?? 0;
    const foreign = foreignAll ?? foreignExcl + foreignDealer;

    const trust = toNumber(pickKey(row, /^SecuritiesInvestmentTrustCompanies-Difference$/i)) ?? 0;
    const dealer = toNumber(pickKey(row, /^Dealers-Difference$/i)) ?? 0;
    const total = toNumber(pickKey(row, /^TotalDifference$/i));

    map[code] = {
      code,
      name: String(row.CompanyName ?? '').trim(),
      market: 'OTC',
      date: String(row.Date ?? ''),
      foreign: foreign / SHARES_PER_LOT,
      trust: trust / SHARES_PER_LOT,
      dealer: dealer / SHARES_PER_LOT,
      total: (total ?? foreign + trust + dealer) / SHARES_PER_LOT,
    };
  }
  return map;
}

/**
 * GET /api/institutional?codes=2330[&days=30]
 *
 * 預設回傳當日買賣超（免費、免 token）。
 * 帶入 days 時改抓 FinMind 取得歷史序列，需伺服器設有 FINMIND_TOKEN。
 * 單位為張。
 */
export async function institutionalHandler(query, env = {}) {
  const codes = String(query.codes ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const days = Number(query.days ?? 0);

  if (days > 0) {
    if (codes.length !== 1) {
      return { status: 400, body: { error: '查詢歷史序列時只能帶入單一代號' } };
    }
    if (days > 365) {
      return { status: 400, body: { error: 'days 上限為 365' } };
    }
    // 未設定 token 時回傳明確的不可用狀態，而不是悄悄退回當日資料。
    // 兩者的資料結構不同，混在一起會讓前端難以判斷拿到的究竟是什麼。
    if (!env.FINMIND_TOKEN) {
      return {
        status: 200,
        body: {
          source: 'none',
          code: codes[0],
          available: false,
          reason: '伺服器未設定 FINMIND_TOKEN，無法取得法人歷史資料',
          series: [],
        },
      };
    }
    return institutionalHistory(codes[0], days, env.FINMIND_TOKEN);
  }

  const all = await withPartialCache('institutional:all', TTL.DAILY, async () => {
    // 兩個市場互不相依，並行取用；任一失敗不影響另一邊。
    const [listed, otc] = await Promise.allSettled([
      loadListedInstitutional(),
      loadOtcInstitutional(),
    ]);
    // 上市走逐日回溯，全部日期都查無資料時會回空物件而不是拋錯，
    // 因此完整性要看內容是否非空，只看 fulfilled 會漏判。
    const listedOk = listed.status === 'fulfilled' && Object.keys(listed.value).length > 0;
    const otcOk = otc.status === 'fulfilled' && Object.keys(otc.value).length > 0;
    return {
      value: {
        ...(otc.status === 'fulfilled' ? otc.value : {}),
        ...(listed.status === 'fulfilled' ? listed.value : {}),
      },
      complete: listedOk && otcOk,
    };
  });

  const picked = codes.length ? Object.fromEntries(codes.map((c) => [c, all[c] ?? null])) : all;
  return {
    status: 200,
    body: { source: 'TWSE/TPEx', items: picked, fetchedAt: new Date().toISOString() },
  };
}

/**
 * 透過 FinMind 取得單檔的法人買賣超歷史。單位換算為張。
 * @param {string} code
 * @param {number} days
 * @param {string} token
 */
async function institutionalHistory(code, days, token) {
  return withCache(`institutional:history:${code}:${days}`, TTL.DAILY, async () => {
    const start = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);
    const url =
      `${FINMIND}?dataset=TaiwanStockInstitutionalInvestorsBuySell` +
      `&data_id=${encodeURIComponent(code)}&start_date=${start}`;

    // FinMind v4 以 Authorization 標頭認證。舊版可用的 token 查詢參數已不是官方寫法，
    // 且把金鑰放在網址會被各層代理與日誌記錄下來，不應使用。
    const json = await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } });
    if (json?.status !== 200) {
      return { status: 502, body: { error: `FinMind 回應：${json?.msg ?? '未知錯誤'}` } };
    }

    // FinMind 每個法人別各一列，需依日期彙整成單列。
    //
    // 實測回傳的法人別共五種：Foreign_Investor、Foreign_Dealer_Self、
    // Investment_Trust、Dealer_self、Dealer_Hedging。
    // 判斷順序不能調換：Foreign_Dealer_Self 同時符合外資與自營商兩種樣式，
    // 市場慣稱的「外資」包含外資自營商，因此必須先判定外資。
    const byDate = {};
    for (const row of json.data ?? []) {
      const d = row.date;
      byDate[d] ??= { date: d, foreign: 0, trust: 0, dealer: 0, total: 0 };
      const net = ((row.buy ?? 0) - (row.sell ?? 0)) / SHARES_PER_LOT;
      const type = String(row.name ?? '');
      if (/Foreign/i.test(type)) byDate[d].foreign += net;
      else if (/Investment_Trust/i.test(type)) byDate[d].trust += net;
      else if (/Dealer/i.test(type)) byDate[d].dealer += net;
      byDate[d].total += net;
    }

    return {
      status: 200,
      body: {
        source: 'FinMind',
        code,
        available: true,
        series: Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date)),
        fetchedAt: new Date().toISOString(),
      },
    };
  });
}

/* ------------------------------------------------------------------ */
/* 端點：估值指標                                                       */
/* ------------------------------------------------------------------ */

/**
 * 全市場的本益比、股價淨值比與殖利率快照。
 *
 * 上市取證交所 BWIBBU_ALL，上櫃取櫃買中心 peratio_analysis，
 * 兩者皆免費且免 token，比參考站另接第三方服務穩定。
 *
 * 抽成獨立函式是為了讓同業比較重用同一份快取。兩個端點各抓一次全市場清單，
 * 拿到的會是同一份資料，卻要付兩趟跨太平洋的往返，還可能因為抓取時間不同
 * 而讓「本檔估值」與「同業中位數」落在不同的交易日。
 *
 * @returns {Promise<Record<string, object>>}
 */
async function loadValuationAll() {
  return withPartialCache('valuation:all', TTL.DAILY, async () => {
    const map = {};
    let listedOk = false;
    let otcOk = false;

    try {
      const rows = await fetchJson(`${TWSE_OPENAPI}/exchangeReport/BWIBBU_ALL`);
      for (const row of rows ?? []) {
        const code = String(row.Code ?? '').trim();
        if (!code) continue;
        map[code] = {
          code,
          name: String(row.Name ?? '').trim(),
          market: 'TSE',
          peRatio: toNumber(row.PEratio),
          pbRatio: toNumber(row.PBratio),
          dividendYield: toNumber(row.DividendYield),
          dividendPerShare: null,
        };
      }
      listedOk = true;
    } catch {
      // 允許只有其中一個市場的資料。
    }

    try {
      const rows = await fetchJson(`${TPEX_OPENAPI}/tpex_mainboard_peratio_analysis`);
      for (const row of rows ?? []) {
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        if (!code || map[code]) continue;
        map[code] = {
          code,
          name: String(row.CompanyName ?? '').trim(),
          market: 'OTC',
          peRatio: toNumber(row.PriceEarningRatio),
          pbRatio: toNumber(row.PriceBookRatio),
          dividendYield: toNumber(row.YieldRatio),
          dividendPerShare: toNumber(row.DividendPerShare),
        };
      }
      otcOk = true;
    } catch {
      // 同上。
    }

    return { value: map, complete: listedOk && otcOk };
  });
}

/**
 * GET /api/valuation?codes=2330,6488
 *
 * 上市取證交所 BWIBBU_ALL，上櫃取櫃買中心 peratio_analysis，
 * 兩者皆免費且免 token，比參考站另接第三方服務穩定。
 */
export async function valuationHandler(query) {
  const codes = String(query.codes ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  const all = await loadValuationAll();
  const picked = codes.length ? Object.fromEntries(codes.map((c) => [c, all[c] ?? null])) : all;
  return { status: 200, body: { items: picked, fetchedAt: new Date().toISOString() } };
}

/* ------------------------------------------------------------------ */
/* 端點：同業估值比較                                                   */
/* ------------------------------------------------------------------ */

/**
 * GET /api/peers?code=2330
 *
 * 回傳同產業的本益比、股價淨值比與殖利率統計，以及本檔在其中的分位與名次。
 * 全部由程式計算，不呼叫任何語言模型。
 *
 * 產業分類需要 FINMIND_TOKEN；估值數字重用 /api/valuation 的全市場快取，
 * 因此熱快取時這個端點不會產生任何上游流量。
 */
export async function peersHandler(query, env = {}) {
  const code = String(query.code ?? '').trim();
  if (!/^\d{4,6}[A-Z]?$/.test(code)) {
    return { status: 400, body: { error: '代號格式不正確' } };
  }
  if (!env.FINMIND_TOKEN) {
    return {
      status: 200,
      body: {
        available: false,
        code,
        reason: '伺服器未設定 FINMIND_TOKEN，無法取得產業分類',
      },
    };
  }

  // 兩份資料互不相依，並行取用。
  const [industries, valuations] = await Promise.all([
    loadIndustryMap(env.FINMIND_TOKEN),
    loadValuationAll(),
  ]);

  return {
    status: 200,
    body: {
      ...buildPeerReport({ code, industries, valuations }),
      fetchedAt: new Date().toISOString(),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 端點：當日分時走勢                                                   */
/* ------------------------------------------------------------------ */

/** 台股價格最多兩位小數。Yahoo 回的是浮點數，32.2599983215332 要收成 32.26。 */
function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/**
 * GET /api/intraday?code=2330
 *
 * 當日逐分鐘走勢。**刻意不掛在 /api/history 上。**
 *
 * 那支端點後面接了一整串只對日 K 有意義的後處理：官方月報表校正收盤價、
 * 用官方資料補整根缺掉的 K 棒、missingPastDays 缺漏偵測、除權息事件合併。
 * 分時資料塞進去不會報錯，會壞得很安靜——月報表是一天一筆，對不上任何一分鐘，
 * 補洞那段還會把「日期」當成分鐘插進序列裡。
 *
 * 這一層只做取回與正規化，不做任何校正。**官方沒有免費的逐分鐘資料**，
 * 無從對照，只能照 Yahoo 給的呈現。這與日 K 的可靠性不同級，介面必須說明。
 */
export async function intradayHandler(query) {
  const code = String(query.code ?? '').trim();
  if (!/^\d{4,6}[A-Z]?$/.test(code)) {
    return { status: 400, body: { error: '代號格式不正確' } };
  }

  const body = await withCache(`intraday:${code}`, TTL.INTRADAY, async () => {
    // 與 historyHandler 相同的後綴策略：只在對照表已經快取時用它決定順序，
    // 猜錯只是多打一次 Yahoo。理由見 peekMarket。
    const market = peekMarket(code);
    const suffixes = market === 'OTC' ? ['.TWO', '.TW'] : ['.TW', '.TWO'];

    let lastError;
    for (const suffix of suffixes) {
      try {
        const url = `${YAHOO_CHART}/${code}${suffix}?interval=1m&range=1d`;
        const json = await fetchJson(url);
        const result = json?.chart?.result?.[0];
        if (!result?.timestamp?.length) {
          lastError = new Error('無分時資料');
          continue;
        }

        const q = result.indicators?.quote?.[0] ?? {};
        const points = [];
        result.timestamp.forEach((ts, i) => {
          const close = round2(q.close?.[i]);
          // 沒有成交的那一分鐘整筆捨棄，不用零或前一筆充數。
          //
          // 實測 00919 的 11:07 就是 null（當下尚無成交）。填零會讓線直接掉到底；
          // 而 X 軸是時間軸，少一個頂點只是讓線段跨過那一分鐘，
          // 視覺上等同於沿用前一價，又不必憑空造一個數值出來。
          if (close === null) return;
          points.push({
            time: ts,
            close,
            // Yahoo 的分時成交量單位是股，與日 K 相同，一律換算為張。
            volume: Number.isFinite(q.volume?.[i]) ? q.volume[i] / SHARES_PER_LOT : null,
          });
        });

        if (points.length === 0) {
          lastError = new Error('分時資料全為空值');
          continue;
        }

        const session = result.meta?.currentTradingPeriod?.regular ?? null;
        const prevClose = round2(result.meta?.chartPreviousClose);
        const latest = points[points.length - 1];
        const change = prevClose === null ? null : round2(latest.close - prevClose);

        return {
          code,
          symbol: `${code}${suffix}`,
          market: suffix === '.TWO' ? 'OTC' : 'TSE',
          // 分時圖的基準線。Yahoo 直接給，不必自己回頭查前一個交易日。
          prevClose,
          /*
           * 盤中區間的起訖時間戳（秒）。
           *
           * X 軸一定要用這一段當定義域，不能用資料點的範圍：
           *
           * 1. **起點不固定。** 實測 2330 從 09:00 開始，00919 從 09:02 開始，
           *    依索引對齊會讓整張圖平移兩分鐘。
           * 2. **盤中橫軸會隨時間伸縮。** 若讓軸貼著資料走，11:00 看到的斜率與
           *    13:30 看到的不能互相比較，而那正是看分時圖的重點。
           */
          session: session
            ? { start: session.start, end: session.end }
            : null,
          // 最後一筆的時間戳可能不是整分（實測 11:07:37），那是進行中的那一根。
          points,
          latest: {
            price: latest.close,
            time: latest.time,
            change,
            changePercent:
              change !== null && prevClose ? round2((change / prevClose) * 100) : null,
          },
          totalVolume: round2(
            points.reduce((acc, p) => acc + (p.volume ?? 0), 0)
          ),
          fetchedAt: new Date().toISOString(),
        };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error('查無分時資料');
  });

  return { status: 200, body };
}

/* ------------------------------------------------------------------ */
/* 路由表                                                              */
/* ------------------------------------------------------------------ */

/** 端點名稱對應到 handler，供 Vite dev middleware 與 Vercel function 共用。 */
export const routes = {
  quote: quoteHandler,
  history: historyHandler,
  intraday: intradayHandler,
  margin: marginHandler,
  institutional: institutionalHandler,
  valuation: valuationHandler,
  peers: peersHandler,
  fundamentals: fundamentalsHandler,
  exdividend: exDividendHandler,
  universe: universeHandler,
  analyze: analyzeHandler,
  marketindex: marketIndexHandler,
};
