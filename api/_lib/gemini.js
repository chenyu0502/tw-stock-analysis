/**
 * Gemini API 呼叫層。
 *
 * 金鑰只存在伺服器端環境變數，不會出現在前端 bundle 或網路請求的網址中。
 * 參考站是讓使用者把金鑰貼進網頁並存在 localStorage，那等於把金鑰暴露在瀏覽器裡，
 * 任何一段第三方腳本都讀得到。
 */

import { fetchWithRetry } from './http.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** 預設模型。可用 GEMINI_MODEL 環境變數覆寫。 */
export const DEFAULT_MODEL = 'gemini-3.7-flash';

/**
 * 依序嘗試的備援模型。
 *
 * 兩種情況會往下換：
 *
 * 1. **模型退役。** Google 會讓舊模型「仍列在清單中，但對新使用者回傳 404」。
 *    實測 gemini-2.5 系列就是這個狀態，光看清單無法察覺，直到實際呼叫才會失敗。
 * 2. **配額用盡。** 免費層是**每個模型每天各自計算**——實測 gemini-3.7-flash
 *    每日 20 次，用完後回 429，但 gemini-3.6-flash 仍然可用。
 *
 * 順序**依實測速度**排，不是依版本新舊。同一份請求在正式環境的耗時：
 * gemini-3-flash-preview 為 12 至 15 秒，gemini-3.6-flash 為 32 至 48 秒。
 * 快的排前面，主要模型逾時後剩下的時間才夠它完成。
 *
 * gemini-flash-latest 放最後：它是別名，配額用盡時指向的往往就是剛失敗的那一個，
 * 但在「主要模型退役」時它是唯一保證有效的目標，因此留作安全網。
 *
 * 這個順序只在主要模型不可用時才會走到，平常不影響輸出品質。
 * 結構由 responseSchema 保證，不同模型的差異在敘述風格，
 * 因此實際使用的模型會回傳並顯示在畫面上。
 */
const FALLBACK_MODELS = ['gemini-3-flash-preview', 'gemini-3.6-flash', 'gemini-flash-latest'];

/**
 * 整段流程的時間預算。
 *
 * 必須明顯小於 vercel.json 裡 api/analyze.js 的 maxDuration（120 秒），留下回應的餘裕。
 * 超過的話函式會被平台直接中斷，前端拿到的是沒有任何訊息的 504，
 * 使用者無從得知是額度用完、上游忙碌還是網路問題。
 */
const TOTAL_BUDGET_MS = 110_000;

/** 一個模型至少要有這麼多時間才值得嘗試，否則不如把錯誤如實回報。 */
const MIN_MODEL_ATTEMPT_MS = 10_000;

/**
 * 單一模型的最長等待。總預算內容得下三次完整的嘗試。
 *
 * 2026-12-31 的紀錄：四個模型裡兩個立刻回 503、兩個掛著不回應，後者各吃掉
 * 五十餘秒。Google 端忙碌時，多等同一個模型沒有用，換下一個才有機會。
 * 思考程度降為 low 之後生成也不需要原本那麼久（見 THINKING_LEVEL）。
 */
const PER_MODEL_TIMEOUT_MS = 36_000;

/**
 * 思考程度。
 *
 * Gemini 3 不指定時預設為 high，是耗時最長的一級。這裡的數字全部由程式算好，
 * 模型只負責歸納敘述，不需要深度推理。
 */
const THINKING_LEVEL = 'low';

/**
 * 每次嘗試留一行紀錄：模型、耗時、結果。
 *
 * 不記提示詞與回應內容。錯誤訊息來自上游，萬一夾帶金鑰就先遮掉——
 * 這裡的金鑰可能是使用者自己的，不能留在伺服器日誌裡。
 *
 * @param {string} model
 * @param {number} startedAt
 * @param {string} outcome
 * @param {string} apiKey
 */
function logAttempt(model, startedAt, outcome, apiKey) {
  const safe = String(outcome)
    .split(apiKey || '\0')
    .join('***')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  console.log(`[gemini] model=${model} ms=${Date.now() - startedAt} ${safe}`);
}

/** 判斷錯誤是否為模型不可用，這種情況重試同一個模型沒有意義。 */
function isModelUnavailable(message) {
  return /no longer available|not found|is not supported/i.test(message);
}

/**
 * 判斷錯誤是否為地區限制（User location is not supported）。
 *
 * **這一條必須先於 isModelUnavailable 判定。** 那個樣式含有「is not supported」，
 * 會把地區限制誤認成「這個模型不可用」，於是整條備援鏈四個模型逐一重試——
 * 但地區是依來源 IP 判定的，對每個模型都一樣，四次注定全部失敗，
 * 只是讓使用者多等好幾秒才看到同一個錯誤。
 */
function isLocationBlocked(message) {
  return /location is not supported/i.test(message);
}

/** 判斷錯誤是否為配額用盡。免費層按模型分別計算，換一個模型就有機會成功。 */
function isQuotaExhausted(message) {
  return /429|quota|RESOURCE_EXHAUSTED/i.test(message);
}

/**
 * 判斷錯誤是否為逾時或上游忙碌。
 *
 * 這兩種都是「這個模型現在不行」，換一個模型有真正的機會成功。
 * 剩餘預算不足時外層會自行停手，因此不必擔心無止境地換下去。
 */
function isTransient(message) {
  return /abort|timeout|逾時|50[023]|overload|UNAVAILABLE/i.test(message);
}

/** 上游明確表示忙碌（立刻回 5xx），與掛著不回應的逾時分開。 */
function isBusy(message) {
  return /50[023]|overload|UNAVAILABLE/i.test(message);
}

/**
 * 呼叫 Gemini 產生結構化 JSON。
 *
 * 使用 responseSchema 強制輸出格式，而不是在提示詞裡請模型「回傳 JSON」。
 * 後者在模型偶爾多加一段說明文字時就會解析失敗，前者由 API 層保證結構。
 *
 * @param {object} params
 * @param {string} params.apiKey
 * @param {string} [params.model]
 * @param {string} params.systemInstruction 角色與規則
 * @param {string} params.prompt 本次要分析的內容
 * @param {object} params.schema responseSchema 定義
 * @param {number} [params.temperature=0.2] 分析任務需要穩定輸出，預設偏低
 * @returns {Promise<{data: object, model: string}>} 解析後的 JSON 與實際使用的模型
 *
 * 實際使用的模型獨立回傳，不併進 data。把它混進模型的結構化輸出裡，
 * 等於在 responseSchema 定義的結果上多長出一個欄位，
 * 使用端就無法信任「analysis 的內容全部來自 schema」這件事。
 */
export async function generateJson(params) {
  const primary = params.model || DEFAULT_MODEL;
  // 已在鏈上的主要模型不重複嘗試。
  const chain = [primary, ...FALLBACK_MODELS.filter((m) => m !== primary)];

  // 整段流程的截止時間。逐一嘗試多個模型時，每個模型的逾時會相加，
  // 沒有總預算就會超過 vercel.json 的 maxDuration，
  // 使用者看到的是沒有任何訊息的 504——比一句「服務忙碌」還難處理。
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  let lastError;
  let busyError;
  // 第一輪試過全部模型。立刻回 503 的那幾個排進第二輪：忙碌往往幾十秒就過去，
  // 還有時間就值得再問一次，總比把剩下的預算丟掉好。
  const queue = chain.map((model) => ({ model, retry: false }));
  for (const { model, retry } of queue) {
    // 剩餘時間不足以完成一次有意義的嘗試就停手，把錯誤如實回報。
    if (deadline - Date.now() <= MIN_MODEL_ATTEMPT_MS) break;
    const startedAt = Date.now();
    try {
      const { data, usage } = await callModel(model, { ...params, deadline });
      // 思考與輸出的 token 數是耗時的主要來源，逾時頻繁時先看這兩個。
      logAttempt(
        model,
        startedAt,
        `ok prompt=${usage?.promptTokenCount ?? '?'} thoughts=${usage?.thoughtsTokenCount ?? 0}` +
          ` output=${usage?.candidatesTokenCount ?? '?'}`,
        params.apiKey
      );
      return { data, model };
    } catch (err) {
      lastError = err;
      logAttempt(model, startedAt, `失敗：${err.message}`, params.apiKey);
      // 地區限制對整個 API 生效，換模型不會有不同結果，立刻往上拋。
      if (isLocationBlocked(err.message)) throw err;
      // 模型不可用、配額用盡、逾時或忙碌都值得換一個模型試試。
      // 其餘錯誤（金鑰無效、請求格式錯誤）換幾個模型都是一樣的結果，
      // 硬換只會拖長使用者等待的時間，還把真正的原因藏在最後一個模型的訊息裡。
      const worthRetrying =
        isModelUnavailable(err.message) || isQuotaExhausted(err.message) || isTransient(err.message);
      if (!worthRetrying) throw err;
      if (isBusy(err.message)) {
        busyError = err;
        if (!retry) queue.push({ model, retry: true });
      }
    }
  }
  // 有任何一個模型明說忙碌，就回報忙碌：那才是原因，逾時只是同一件事的另一種表現。
  throw busyError ?? lastError;
}

/**
 * 對指定模型送出一次請求。
 * @param {string} target 模型名稱
 * @param {object} params 同 generateJson
 * @returns {Promise<{data: object, usage: object|undefined}>}
 */
async function callModel(
  target,
  { apiKey, systemInstruction, prompt, schema, temperature = 0.2, deadline = null },
  thinkingLevel = THINKING_LEVEL
) {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(target)}:generateContent`;

  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // 金鑰放標頭而非查詢字串，避免被沿途的代理與日誌記錄下來。
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: schema,
        temperature,
        ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
      },
    }),
    timeoutMs: PER_MODEL_TIMEOUT_MS,
    // 不重試同一個模型：備援鏈本身就是重試，而且是更好的重試。
    // 對忙碌或已無額度的模型再敲一次多半還是失敗，卻要付出一次完整的等待；
    // 換一個模型則有真正的機會成功。生成逾時更不該重試——
    // 慢代表它需要更多時間，再送一次只會更慢。
    retries: 0,
    deadline,
  });

  const text = await res.text();
  if (!res.ok) {
    // Gemini 的錯誤訊息藏在巢狀結構裡，取出來才知道是金鑰無效還是配額超限。
    let detail = text.slice(0, 300);
    try {
      detail = JSON.parse(text)?.error?.message ?? detail;
    } catch {
      /* 保留原始文字 */
    }
    // 用 GEMINI_MODEL 指定的舊模型可能不認得思考程度，拿掉再送一次，
    // 不要因為一個加速用的參數讓整個分析失敗。
    if (res.status === 400 && thinkingLevel && /thinking/i.test(detail)) {
      return callModel(
        target,
        { apiKey, systemInstruction, prompt, schema, temperature, deadline },
        null
      );
    }
    throw new Error(`Gemini 回應 ${res.status}：${detail}`);
  }

  const json = JSON.parse(text);
  const candidate = json?.candidates?.[0];

  if (candidate?.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
    throw new Error(`Gemini 未正常結束：${candidate.finishReason}`);
  }

  const payload = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  if (!payload) throw new Error('Gemini 回傳空內容');

  try {
    return { data: JSON.parse(payload), usage: json.usageMetadata };
  } catch {
    throw new Error('Gemini 回傳的內容不是有效的 JSON');
  }
}

/**
 * 列出金鑰可用的模型，用於診斷設定問題。
 * @param {string} apiKey
 * @returns {Promise<string[]>}
 */
export async function listModels(apiKey) {
  const res = await fetchWithRetry(`${GEMINI_BASE}/models`, {
    headers: { 'x-goog-api-key': apiKey },
    timeoutMs: 15000,
    retries: 1,
  });
  const json = await res.json();
  return (json?.models ?? [])
    .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
    .map((m) => String(m.name).replace(/^models\//, ''));
}
