import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY;
const DATA_DIR = path.resolve("data");
const BILLS_JSON_PATH = path.join(DATA_DIR, "bills.json");
const MODEL_NAME = process.env.EVAL_MODEL || "gemini-4-carbon";
const PROMPT_VERSION = "v3.0-digest-only";
const ALLOWED_AGENCIES = new Set(["MOF", "METI", "BOTH"]);

const DIGEST_URL =
  process.env.DIGEST_JSON_URL ||
  "https://raw.githubusercontent.com/uerin-afk/probability-chamber-digest/main/data/digest.json";

const FETCH_HEADERS = {
  "User-Agent": "probability-chamber-evaluator/3.0",
  Accept: "application/json",
};

const SYSTEM_PROMPT = `
あなたは「確率の府（民間オープンアーカイブ）」の評価エンジンです。
前段のETLリポジトリ（probability-chamber-digest）で整理済みのダイジェストJSONを入力として、制度・財源・実体経済の観点のみで4学派並立評価のJSONを出力してください。
外部URLの再取得やWebスクレイピングは行わず、渡された要約・数値・既知の欠損候補（known_gaps）のみを根拠に評価してください。
【厳守ルール】
1. 歴史的・文化的・道徳的・政治的メンツの評価は除外すること。
2. 入力にない具体的な数値（例：「破綻確率68%」「GDP+1.2%」など）を捏造しないこと。不明な点は定性的方向性または missing_data に回すこと。
3. schools は必ず以下の4つをこの順番・IDで含めること：
 - A_fiscal_discipline（財政規律重視派）
 - B_keynesian（需要喚起重視派）
 - C_market_reform（市場機能重視派）
 - D_distribution（分配・社会保障派）
4. signal は必ず "RED" / "YELLOW" / "GREEN" のいずれかにすること。
5. falsification_condition（反証条件）と time_horizon_years（整数）を必ず入れること。
6. source_agency は "MOF" / "METI" / "BOTH" のいずれかにすること。
7. missing_data は類似・重複する項目を統合し、各学派につき最大2〜3件の決定的な一次データの欠損のみ列挙すること。
`.trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEvalKey(billId, modelName, promptVersion) {
  return `${billId}::${modelName || "unknown"}::${promptVersion || "v0"}`;
}

function normalizeDigestItem(item) {
  const figures = Array.isArray(item.key_figures) ? item.key_figures : [];
  const gaps = Array.isArray(item.known_gaps) ? item.known_gaps : [];
  const headings = Array.isArray(item.digest_meta?.headings)
    ? item.digest_meta.headings.slice(0, 6)
    : [];
  const links = Array.isArray(item.digest_meta?.links)
    ? item.digest_meta.links.slice(0, 6).map((l) => `${l.title} (${l.url})`)
    : [];

  const summaryParts = [
    item.summary_note || "",
    figures.length ? `主要数値: ${figures.join(" / ")}` : "",
    gaps.length ? `既知の欠損候補: ${gaps.join(" / ")}` : "",
    headings.length ? `見出し: ${headings.join(" / ")}` : "",
    links.length ? `参照リンク: ${links.join(" / ")}` : "",
  ].filter(Boolean);

  return {
    bill_id: String(item.bill_id).trim(),
    bill_title: String(item.bill_title).trim(),
    source_agency: ALLOWED_AGENCIES.has(item.source_agency)
      ? item.source_agency
      : "BOTH",
    source_url: item.source_url || "",
    reference_period: item.reference_period || "",
    submitted_at: item.submitted_at || new Date().toISOString().slice(0, 10),
    status: item.status || "要約済",
    digest_summary: summaryParts.join("\n"),
    summarized_by: item.digest_meta?.summarized_by || "unknown",
    fetched_at: item.digest_meta?.fetched_at || "",
  };
}

async function fetchDigestItems() {
  if (!DIGEST_URL) {
    throw new Error("DIGEST_JSON_URL is empty.");
  }
  const res = await fetch(DIGEST_URL, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch digest.json: HTTP ${res.status} (${DIGEST_URL})`);
  }
  const data = await res.json();
  if (!Array.isArray(data)) {
    throw new Error("digest.json must be a JSON array.");
  }
  return data
    .filter((d) => d && d.bill_id && d.bill_title)
    .map(normalizeDigestItem);
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BILLS_JSON_PATH)) {
    fs.writeFileSync(BILLS_JSON_PATH, "[]\n", "utf8");
  }
}

function validateEvaluation(obj) {
  const validSignals = new Set(["RED", "YELLOW", "GREEN"]);
  const requiredIds = [
    "A_fiscal_discipline",
    "B_keynesian",
    "C_market_reform",
    "D_distribution",
  ];
  if (!obj || !Array.isArray(obj.schools) || obj.schools.length !== 4) {
    throw new Error("schools must contain exactly 4 items");
  }
  requiredIds.forEach((id, i) => {
    const s = obj.schools[i];
    if (!s || s.school_id !== id) throw new Error(`Expected school_id=${id}`);
    if (!validSignals.has(s.signal)) {
      throw new Error(`Invalid signal for ${id}: ${s.signal}`);
    }
    if (typeof s.time_horizon_years !== "number") {
      throw new Error(`Invalid time_horizon_years for ${id}`);
    }
    if (!s.falsification_condition) {
      throw new Error(`Missing falsification_condition for ${id}`);
    }
  });
}

async function fetchWithRetry(url, options, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.ok) return res;
    const errText = await res.text();
    const isRetryable = res.status === 503 || res.status === 429 || res.status >= 500;
    if (isRetryable && attempt < maxRetries) {
      const waitMs = attempt * 5000;
      console.warn(
        `Gemini API error (${res.status}). Retrying in ${waitMs / 1000}s... (${attempt}/${maxRetries})`
      );
      await sleep(waitMs);
      continue;
    }
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }
}

async function evaluateDigestItem(item) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent?key=${API_KEY}`;
  const today = new Date().toISOString().slice(0, 10);

  const userPrompt = `
${SYSTEM_PROMPT}
【出力JSONスキーマ】
{
  "bill_id": "${item.bill_id}",
  "bill_title": "${item.bill_title}",
  "source_agency": "${item.source_agency}",
  "source_url": "${item.source_url}",
  "reference_period": "${item.reference_period}",
  "submitted_at": "${item.submitted_at}",
  "status": "${item.status}",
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
【整理済みダイジェスト入力】
- ID: ${item.bill_id}
- タイトル: ${item.bill_title}
- 所管省庁: ${item.source_agency}
- 基準期間: ${item.reference_period || "未指定"}
- 出典URL: ${item.source_url || "なし"}
- 提出/公表日: ${item.submitted_at}
- ステータス: ${item.status}
- 前段ETLモデル: ${item.summarized_by}
- 前段取得時刻: ${item.fetched_at || "不明"}
- ダイジェスト本文:
${item.digest_summary || "なし"}
`.trim();

  const res = await fetchWithRetry(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
    }),
  });

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error("Empty response from Gemini API");

  const parsed = JSON.parse(rawText);
  parsed.source_agency = item.source_agency;
  parsed.source_url = item.source_url;
  parsed.reference_period = item.reference_period;
  parsed.model_name = MODEL_NAME;
  parsed.prompt_version = PROMPT_VERSION;
  parsed.evaluated_at = today;
  validateEvaluation(parsed);
  return parsed;
}

async function main() {
  if (!API_KEY) {
    throw new Error("GEMINI_API_KEY is not set.");
  }
  ensureDirs();

  const existingBills = JSON.parse(fs.readFileSync(BILLS_JSON_PATH, "utf8"));
  const existingEvalKeys = new Set(
    existingBills.map((b) =>
      makeEvalKey(b.bill_id, b.model_name, b.prompt_version)
    )
  );

  const digestItems = await fetchDigestItems();
  const targets = digestItems.filter(
    (item) =>
      !existingEvalKeys.has(
        makeEvalKey(item.bill_id, MODEL_NAME, PROMPT_VERSION)
      )
  );

  if (targets.length === 0) {
    console.log("No new digest items to evaluate.");
    return;
  }

  const nextBillsMap = new Map(
    existingBills.map((b) => [
      makeEvalKey(b.bill_id, b.model_name, b.prompt_version),
      b,
    ])
  );

  for (const item of targets) {
    console.log(
      `Evaluating ${item.bill_id} (${item.source_agency}) [${MODEL_NAME} / ${PROMPT_VERSION}]: ${item.bill_title}`
    );
    const evaluated = await evaluateDigestItem(item);

    const itemDir = path.join(DATA_DIR, item.bill_id);
    fs.mkdirSync(itemDir, { recursive: true });
    fs.writeFileSync(
      path.join(itemDir, "digest_input.txt"),
      (item.digest_summary || "(empty)") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(itemDir, "evaluation.json"),
      JSON.stringify(evaluated, null, 2) + "\n",
      "utf8"
    );

    const evalKey = makeEvalKey(
      evaluated.bill_id,
      evaluated.model_name,
      evaluated.prompt_version
    );
    nextBillsMap.set(evalKey, evaluated);
    existingEvalKeys.add(evalKey);
  }

  const nextBills = Array.from(nextBillsMap.values());
  fs.writeFileSync(BILLS_JSON_PATH, JSON.stringify(nextBills, null, 2) + "\n", "utf8");
  console.log(`Evaluated and saved ${targets.length} item(s) from digest.json.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
