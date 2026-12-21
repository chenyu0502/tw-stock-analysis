/**
 * 市場資料的快取狀態。
 *
 * 這裡存的都是可重新取得的衍生資料，不需要同步到雲端，也不寫入 localStorage。
 */

import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import * as api from '../services/stockApi.js';
import { today } from './portfolioSlice.js';

/**
 * 這份日 K 是否該重抓。
 *
 * **日 K 原本只在「尚未載入」時抓，一整個分頁生命週期都不會更新。**
 * 應用程式開著跨過換日就會出事，而且症狀不像資料過期：
 *
 * 1. 曲線最後一天停在昨天，於是月曆**今天那格根本不存在**。
 * 2. 昨天那根 K 棒是昨天盤中抓的，收盤價其實是當時的盤中價，
 *    不是官方收盤價，於是**昨天那格的數字是錯的**。
 *
 * 同一時間「今日損益」用的是會自己更新的即時報價，兩邊因此對不起來。
 *
 * @param {{loadedOn?: string}|undefined} entry
 * @returns {boolean}
 */
export function isHistoryStale(entry) {
  return !entry || entry.loadedOn !== today();
}

/** 載入多檔即時報價。 */
export const loadQuotes = createAsyncThunk('market/loadQuotes', async (codes) =>
  api.fetchQuotes(codes)
);

/**
 * 同時最多幾個歷史查詢在飛。
 *
 * **三十檔一起送出會把上游打到拒絕服務。** 每個 /api/history 在伺服器端會打
 * Yahoo 再加最多三個月的官方行情，三十檔同時送就是上百個上游請求擠在一兩秒內，
 * 全部來自同一個 IP。2026-12-21 11:32 的正式站紀錄就是這個形狀：一秒內五筆
 * www.tpex.org.tw 逾時，而同一時間連只查五檔的即時報價也被拒。
 *
 * 五是沿用自動修復那條路已經在用的數字（PerformanceTab 的 AUTO_REPAIR_BATCH），
 * 兩邊面對的是同一個問題。
 */
const HISTORY_CONCURRENCY = 5;

/** 目前在飛的歷史查詢數，以及排隊等著的解鎖函式。 */
let historyInFlight = 0;
const historyQueue = [];

/** 等到有空位再往下走。 */
function acquireHistorySlot() {
  if (historyInFlight < HISTORY_CONCURRENCY) {
    historyInFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => historyQueue.push(resolve));
}

/** 讓出空位，有人在排隊就直接交棒，不把計數歸還。 */
function releaseHistorySlot() {
  const next = historyQueue.shift();
  if (next) next();
  else historyInFlight -= 1;
}

/**
 * 載入單檔歷史 K 線。
 *
 * `condition` 擋掉同一檔正在進行中的重複請求。守衛條件是「資料還沒進 store」，
 * 而在第一個回應回來之前那個條件對每個元件都成立——實測十檔會送出四十四次請求，
 * 全部擠在 0.35 秒內。這正是先前把 /api/history 打到 504 的那種併發形狀。
 *
 * 併發上限則是另一個問題：就算每一檔只送一次，三十檔同時送仍然太多。
 * 節流放在這裡而不是呼叫端，三個呼叫端（開頁載入、缺漏修復、單檔重試）
 * 才會共用同一個上限，不會各自為政。
 */
export const loadHistory = createAsyncThunk(
  'market/loadHistory',
  async ({ code, range }) => {
    await acquireHistorySlot();
    try {
      const data = await api.fetchHistory(code, { range });
      return { code, data };
    } finally {
      releaseHistorySlot();
    }
  },
  {
    condition: ({ code }, { getState }) => !getState().market.historyPending[code],
  }
);

/**
 * 載入單檔的當日分時走勢。
 *
 * 只在使用者把卡片展開並切到分時時才取用——一百多筆的序列不該為了二十幾張
 * 收合的卡片整批抓回來。伺服器端快取一分鐘，與資料本身的更新頻率對齊。
 */
export const loadIntraday = createAsyncThunk('market/loadIntraday', async ({ code }) => {
  const data = await api.fetchIntraday(code);
  return { code, data };
});

/** 載入單檔的三大法人買賣超歷史序列。 */
export const loadInstitutionalHistory = createAsyncThunk(
  'market/loadInstitutionalHistory',
  async ({ code, days = 30 }) => {
    const data = await api.fetchInstitutionalHistory(code, days);
    return { code, data };
  }
);

/** 載入單檔的基本面深度指標。伺服器快取 24 小時，前端只在未載入時取用。 */
export const loadFundamentals = createAsyncThunk(
  'market/loadFundamentals',
  async ({ code }) => {
    const data = await api.fetchFundamentals(code);
    return { code, data };
  }
);

/** 載入單檔的同業估值比較。產業分類伺服器快取 24 小時，前端只在未載入時取用。 */
export const loadPeers = createAsyncThunk('market/loadPeers', async ({ code }) => {
  const data = await api.fetchPeers(code);
  return { code, data };
});

/**
 * 載入即將除權息的清單。
 *
 * 全市場只需一次請求，由使用端自行比對自己關心的標的。
 * 帶入代號時伺服器會對其中即將除息的那幾檔補上現金股利發放日——
 * 發放日不在預告表裡，得另外查 FinMind，因此只對需要的代號查。
 *
 * @param {string[]} [codes]
 */
export const loadExDividend = createAsyncThunk('market/loadExDividend', async (codes = []) =>
  api.fetchExDividend(codes)
);

/**
 * 載入加權指數與櫃買指數。
 *
 * 全市場共用，與持股清單無關，因此不帶參數。
 */
export const loadMarketIndices = createAsyncThunk(
  'market/loadMarketIndices',
  async ({ withCandles = true } = {}) => api.fetchMarketIndices({ withCandles })
);

/** 一次載入融資融券、三大法人、估值三項每日更新的資料。 */
export const loadDailyStats = createAsyncThunk('market/loadDailyStats', async (codes) => {
  // 三個端點互不相依，並行取用。任一失敗不應拖垮其他兩項，因此用 allSettled。
  const [margin, institutional, valuation] = await Promise.allSettled([
    api.fetchMargin(codes),
    api.fetchInstitutional(codes),
    api.fetchValuation(codes),
  ]);
  return {
    margin: margin.status === 'fulfilled' ? margin.value.items : {},
    institutional: institutional.status === 'fulfilled' ? institutional.value.items : {},
    valuation: valuation.status === 'fulfilled' ? valuation.value.items : {},
  };
});

const initialState = {
  quotes: {},
  history: {},
  margin: {},
  institutional: {},
  /** 各檔的法人買賣超歷史，鍵為代號，值為 { available, series, reason } */
  institutionalHistory: {},
  /** 各檔的當日分時走勢，鍵為代號，值為 { points, prevClose, session, latest } */
  intraday: {},
  /** 分時取用失敗的訊息，鍵為代號。分時屬加值資訊，不寫進全域 error。 */
  intradayError: {},
  valuation: {},
  /** 各檔的基本面深度指標，鍵為代號，值為 { available, bands, revenue, income, ... } */
  fundamentals: {},
  /** 各檔的同業估值比較，鍵為代號，值為 { available, industry, metrics, neighbors, reason } */
  peers: {},
  /**
   * 即將除權息的標的，鍵為代號，值為該檔最近一次的 { date, cash, stock, kind }。
   * 同一檔在公告區間內可能有多筆（月配 ETF），只留最近的那一次。
   */
  exDividend: {},
  /** 大盤指數，鍵為 TAIEX / TPEX，值含即時報價與日 K。 */
  indices: {},
  /** 即時指數取用失敗的訊息。日 K 仍可能是好的，因此與 error 分開存。 */
  indicesQuoteError: null,
  /** 正在請求中的日 K 代號，用於擋掉重複請求。 */
  historyPending: {},
  loading: {
    quotes: false,
    history: false,
    daily: false,
    chips: false,
    fundamentals: false,
    peers: false,
    intraday: false,
    indices: false,
  },
  error: null,
  lastQuoteAt: null,
  /** 最後一次報價的來源：'mis' 為證交所即時報價，'yahoo' 為 MIS 掛掉時的備援。 */
  quoteSource: 'mis',
};

const marketSlice = createSlice({
  name: 'market',
  initialState,
  reducers: {
    clearError(state) {
      state.error = null;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(loadQuotes.pending, (state) => {
        state.loading.quotes = true;
      })
      .addCase(loadQuotes.fulfilled, (state, action) => {
        state.loading.quotes = false;
        Object.assign(state.quotes, action.payload.quotes);
        state.lastQuoteAt = Date.now();
        // 證交所 MIS 掛掉時伺服器會改用 Yahoo。那是降級（沒有漲停價與跌停價），
        // 畫面必須說得出來，否則又是一個安靜的替換：數字看起來都正常，
        // 只有漲跌停方塊莫名不亮，沒有人查得出為什麼。
        state.quoteSource = action.payload.source ?? 'mis';
      })
      .addCase(loadQuotes.rejected, (state, action) => {
        state.loading.quotes = false;
        state.error = action.error.message;
      })

      .addCase(loadHistory.pending, (state, action) => {
        state.loading.history = true;
        state.historyPending[action.meta.arg.code] = true;
      })
      .addCase(loadHistory.fulfilled, (state, action) => {
        state.loading.history = false;
        delete state.historyPending[action.payload.code];
        // 記下抓取當天的日期，換日後才知道這份要重抓。見 isHistoryStale。
        state.history[action.payload.code] = { ...action.payload.data, loadedOn: today() };
      })
      .addCase(loadHistory.rejected, (state, action) => {
        state.loading.history = false;
        // 失敗也要清掉，否則這一檔在整個分頁生命週期內都不會再重試。
        delete state.historyPending[action.meta.arg.code];
        state.error = action.error.message;
      })

      .addCase(loadMarketIndices.pending, (state) => {
        state.loading.indices = true;
      })
      .addCase(loadMarketIndices.fulfilled, (state, action) => {
        state.loading.indices = false;
        // 日 K 拿到了但即時指數沒拿到，端點仍然算成功。這種半成功要留下訊息，
        // 否則畫面只會顯示一片空白的指數，看不出是上游取不到。
        state.indicesQuoteError = action.payload.quoteError ?? null;
        // 只更新報價的那幾次不會帶 K 線，要保留既有的，否則展開中的圖會清空。
        const next = action.payload.indices ?? {};
        for (const [id, value] of Object.entries(next)) {
          const candles = value.candles?.length ? value.candles : (state.indices[id]?.candles ?? []);
          state.indices[id] = { ...value, candles };
        }
      })
      .addCase(loadMarketIndices.rejected, (state) => {
        // 大盤只是參考資訊，取不到就不顯示，不蓋掉報價的錯誤訊息。
        state.loading.indices = false;
      })

      .addCase(loadExDividend.fulfilled, (state, action) => {
        // 上游已依日期排序，先到的即為最近一次，因此同一檔只寫入第一筆。
        const map = {};
        for (const item of action.payload.items ?? []) {
          if (!map[item.code]) map[item.code] = item;
        }
        state.exDividend = map;
      })
      .addCase(loadExDividend.rejected, (state) => {
        // 除息提醒是加值資訊，取不到就不顯示，不打斷其他功能也不蓋掉報價錯誤訊息。
        state.exDividend = {};
      })

      .addCase(loadFundamentals.pending, (state) => {
        state.loading.fundamentals = true;
      })
      .addCase(loadFundamentals.fulfilled, (state, action) => {
        state.loading.fundamentals = false;
        state.fundamentals[action.payload.code] = action.payload.data;
      })
      .addCase(loadFundamentals.rejected, (state, action) => {
        state.loading.fundamentals = false;
        // 基本面屬於加值資訊，取不到時記錄於該檔自身，
        // 不寫進全域 error，避免蓋掉更重要的報價錯誤訊息。
        state.fundamentals[action.meta.arg.code] = {
          available: false,
          reason: action.error.message,
        };
      })

      .addCase(loadPeers.pending, (state) => {
        state.loading.peers = true;
      })
      .addCase(loadPeers.fulfilled, (state, action) => {
        state.loading.peers = false;
        state.peers[action.payload.code] = action.payload.data;
      })
      .addCase(loadPeers.rejected, (state, action) => {
        state.loading.peers = false;
        // 同業比較屬於加值資訊，取不到時記錄於該檔自身，
        // 不寫進全域 error，避免蓋掉更重要的報價錯誤訊息。
        state.peers[action.meta.arg.code] = {
          available: false,
          reason: action.error.message,
        };
      })

      .addCase(loadIntraday.pending, (state, action) => {
        state.loading.intraday = true;
        delete state.intradayError[action.meta.arg.code];
      })
      .addCase(loadIntraday.fulfilled, (state, action) => {
        state.loading.intraday = false;
        state.intraday[action.payload.code] = action.payload.data;
      })
      .addCase(loadIntraday.rejected, (state, action) => {
        state.loading.intraday = false;
        // 分時屬加值資訊，取不到時記在該檔自身，不蓋掉更重要的報價錯誤訊息。
        state.intradayError[action.meta.arg.code] = action.error.message;
      })

      .addCase(loadInstitutionalHistory.pending, (state) => {
        state.loading.chips = true;
      })
      .addCase(loadInstitutionalHistory.fulfilled, (state, action) => {
        state.loading.chips = false;
        state.institutionalHistory[action.payload.code] = action.payload.data;
      })
      .addCase(loadInstitutionalHistory.rejected, (state, action) => {
        state.loading.chips = false;
        // 法人歷史屬於加值資訊，取不到時記錄於該檔自身，
        // 不寫進全域 error，避免蓋掉更重要的報價錯誤訊息。
        state.institutionalHistory[action.meta.arg.code] = {
          available: false,
          reason: action.error.message,
          series: [],
        };
      })

      .addCase(loadDailyStats.pending, (state) => {
        state.loading.daily = true;
      })
      .addCase(loadDailyStats.fulfilled, (state, action) => {
        state.loading.daily = false;
        Object.assign(state.margin, action.payload.margin);
        Object.assign(state.institutional, action.payload.institutional);
        Object.assign(state.valuation, action.payload.valuation);
      })
      .addCase(loadDailyStats.rejected, (state, action) => {
        state.loading.daily = false;
        state.error = action.error.message;
      });
  },
});

export const { clearError } = marketSlice.actions;
export default marketSlice.reducer;
