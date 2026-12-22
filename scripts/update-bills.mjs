import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY;
const DATA_DIR = path.resolve("data");
const BILLS_JSON_PATH = path.join(DATA_DIR, "bills.json");
const QUEUE_PATH = path.join(DATA_DIR, "queue.json");
const MODEL_NAME = "gemini-3.5-flash-lite";
const PROMPT_VERSION = "v1.0";

const SYSTEM_PROMPT = `
あなたは「確率の府（民間オープンアーカイブ）」のデータ生成エンジンです。
以下の法案情報を読み、指定されたJSON形式のみを出力してください。Markdownのコードブロックや前置き・解説は不要です。

【厳守ルール】
1. 歴史的・文化的・道徳的評価は除外し、経済・社会データ／制度設計の観点のみで評価すること。
2. 入力にない具体的な数値（例：「破綻確率68%」など）を捏造しないこと。不明な点は定性的方向性または missing_data に入れること。
3. schools は必ず以下の4つをこの順番・IDで含めること：
   - A_fiscal_discipline（財政規律重視派）
   - B_keynesian（需要喚起重視派）
   - C_market_reform（市場機能重視派）
   - D_distribution（分配・社会保障派）
4. signal は必ず "RED" / "YELLOW" / "GREEN" のいずれかにすること。
5. falsification_condition（反証条件）と time_horizon_years（整数）を必ず入れること。
`.trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BILLS_JSON_PATH)) {
    fs.writeFileSync(BILLS_JSON_PATH, "[]\n", "utf8");
  }
  if (!fs.existsSync(QUEUE_PATH)) {
    const sampleQueue = [
      {
        bill_id: "2026-shugiin-003",
        bill_title: "消費税減税法案（時限的・税率引き下げ）",
        submitted_at: "2026-12-01",
        status: "審議中",
        summary_note: "食料品等の消費税率を時限的に引き下げる法案。年間減収額の公式試算や代替財源の詳細は審議中。"
      }
    ];
    fs.writeFileSync(QUEUE_PATH, JSON.stringify(sampleQueue, null, 2) + "\n", "utf8");
  }
}

function validateEvaluation(obj) {
  const validSignals = new Set(["RED", "YELLOW", "GREEN"]);
  const requiredIds = [
    "A_fiscal_discipline",
    "B_keynesian",
    "C_market_reform",
    "D_distribution"
  ];
  if (!obj || !Array.isArray(obj.schools) || obj.schools.length !== 4) {
    throw new Error("schools must contain exactly 4 items");
  }
  requiredIds.forEach((id, i) => {
    const s = obj.schools[i];
    if (!s || s.school_id !== id) throw new Error(`Expected school_id=${id}`);
    if (!validSignals.has(s.signal)) throw new Error(`Invalid signal for ${id}: ${s.signal}`);
    if (typeof s.time_horizon_years !== "number") throw new Error(`Invalid time_horizon_years for ${id}`);
    if (!s.falsification_condition) throw new Error(`Missing falsification_condition for ${id}`);
  });
}

async function fetchWithRetry(url, options, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);

    if (res.ok) {
      return res;
    }

    const errText = await res.text();
    const isRetryable = res.status === 503 || res.status === 429 || res.status >= 500;

    if (isRetryable && attempt < maxRetries) {
      const waitMs = attempt * 5000; // 1回目は5秒、2回目は10秒待機
      console.warn(`Gemini API error (${res.status}). Retrying in ${waitMs / 1000}s... (attempt ${attempt}/${maxRetries})`);
      await sleep(waitMs);
      continue;
    }

    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }
}

async function evaluateBillWithGemini(bill) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent?key=${API_KEY}`;
  const today = new Date().toISOString().slice(0, 10);

  const userPrompt = `
${SYSTEM_PROMPT}

【出力JSONスキーマ】
{
  "bill_id": "${bill.bill_id}",
  "bill_title": "${bill.bill_title}",
  "submitted_at": "${bill.submitted_at}",
  "status": "${bill.status}",
  "evaluated_at": "${today}",
  "model_name": "${MODEL_NAME}",
  "prompt_version": "${PROMPT_VERSION}",
  "schools": [
    {
      "school_id": "A_fiscal_discipline",
      "school_name": "財政規律重視派",
      "signal": "RED",
      "summary": "120文字以内",
      "key_assumptions": ["前提1"],
      "expected_effects": ["効果1"],
      "side_effects_and_risks": ["リスク1"],
      "missing_data": ["欠損データ1"],
      "time_horizon_years": 2,
      "check_indicators": ["指標1"],
      "falsification_condition": "反証条件"
    }
  ]
}

【法案情報】
- 法案ID: ${bill.bill_id}
- 法案名: ${bill.bill_title}
- 提出日: ${bill.submitted_at}
- ステータス: ${bill.status}
- 概要・メモ: ${bill.summary_note}
`.trim();

  const res = await fetchWithRetry(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json"
      }
    })
  });

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error("Empty response from Gemini API");

  const parsed = JSON.parse(rawText);
  validateEvaluation(parsed);
  return parsed;
}

async function main() {
  if (!API_KEY) {
    throw new Error("GEMINI_API_KEY is not set.");
  }

  ensureDirs();

  const existingBills = JSON.parse(fs.readFileSync(BILLS_JSON_PATH, "utf8"));
  const existingIds = new Set(existingBills.map((b) => b.bill_id));
  const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));

  const targets = queue.filter((b) => !existingIds.has(b.bill_id));
  if (targets.length === 0) {
    console.log("No new bills to evaluate.");
    return;
  }

  for (const bill of targets) {
    console.log(`Evaluating ${bill.bill_id}: ${bill.bill_title}`);
    const evaluated = await evaluateBillWithGemini(bill);

    const billDir = path.join(DATA_DIR, bill.bill_id);
    fs.mkdirSync(billDir, { recursive: true });
    fs.writeFileSync(
      path.join(billDir, "evaluation.json"),
      JSON.stringify(evaluated, null, 2) + "\n",
      "utf8"
    );

    existingBills.push(evaluated);
    existingIds.add(bill.bill_id);
  }

  fs.writeFileSync(BILLS_JSON_PATH, JSON.stringify(existingBills, null, 2) + "\n", "utf8");
  console.log(`Saved ${targets.length} new evaluated bill(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
