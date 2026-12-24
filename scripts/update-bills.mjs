import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY;
const DATA_DIR = path.resolve("data");
const BILLS_JSON_PATH = path.join(DATA_DIR, "bills.json");
const QUEUE_PATH = path.join(DATA_DIR, "queue.json");
const MODEL_NAME = "gemini-4-carbon";
const PROMPT_VERSION = "v2.2-ministry-auto";
const ALLOWED_AGENCIES = new Set(["MOF", "METI", "BOTH"]);

const DIGEST_URL =
  process.env.DIGEST_JSON_URL ||
  "https://raw.githubusercontent.com/uerin-afk/probability-chamber-digest/main/data/digest.json";

const MINISTRY_SOURCES = [
  {
    agency: "MOF",
    listUrl: "https://www.mof.go.jp/",
    prefix: "mof-auto",
    keywords: ["税制", "予算", "国債", "財政", "補正", "統計", "公債"],
  },
  {
    agency: "METI",
    listUrl: "https://www.meti.go.jp/statistics/index.html",
    prefix: "meti-auto",
    keywords: ["鉱工業", "生産", "投資", "エネルギー", "中小企業", "貿易"],
  },
];

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
};

const SYSTEM_PROMPT = `
あなたは「確率の府（民間オープンアーカイブ）」のデータ生成エンジンです。
国会法案ではなく、財務省（MOF）または経済産業省（METI）の公開データ（URLから取得した抜粋・基準年月・メモ）を起点に、制度・財源・実体経済の観点のみで4学派並立評価のJSONを出力してください。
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
  const extraParts = [
    item.summary_note || "",
    figures.length ? `主要数値メモ: ${figures.join(" / ")}` : "",
    gaps.length ? `既知の欠損候補: ${gaps.join(" / ")}` : "",
  ].filter(Boolean);

  return {
    bill_id: item.bill_id,
    bill_title: item.bill_title,
    source_agency: item.source_agency || "BOTH",
    source_url: item.source_url || "",
    reference_period: item.reference_period || "",
    submitted_at: item.submitted_at || new Date().toISOString().slice(0, 10),
    status: item.status || "審議中",
    summary_note: extraParts.join(" | "),
  };
}

async function fetchRemoteDigest() {
  if (!DIGEST_URL) return [];
  try {
    const res = await fetch(DIGEST_URL, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`[digest] fetch failed: HTTP ${res.status}`);
      return [];
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      console.warn("[digest] invalid format: expected array");
      return [];
    }
    return data
      .filter((d) => d && d.bill_id && d.bill_title)
      .map(normalizeDigestItem);
  } catch (err) {
    console.warn(`[digest] fetch error: ${err.message}`);
    return [];
  }
}

function mergeQueues(localQueue, remoteItems) {
  const merged = [...localQueue];
  const seenIds = new Set(localQueue.map((q) => q.bill_id).filter(Boolean));
  const seenUrls = new Set(localQueue.map((q) => q.source_url).filter(Boolean));

  let added = 0;
  for (const item of remoteItems) {
    if (seenIds.has(item.bill_id)) continue;
    if (item.source_url && seenUrls.has(item.source_url)) continue;
    merged.push(item);
    seenIds.add(item.bill_id);
    if (item.source_url) seenUrls.add(item.source_url);
    added += 1;
  }
  console.log(`[digest] Merged ${added} remote item(s) into queue.`);
  return merged;
}

function stripHtmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractLinks(html, baseUrl) {
  const results = [];
  const regex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const rawHref = match[1].trim();
    const text = stripHtmlToText(match[2]).trim();
    if (
      !text ||
      text.length < 4 ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("javascript:")
    ) {
      continue;
    }
    try {
      const absUrl = new URL(rawHref, baseUrl).toString();
      results.push({ title: text.slice(0, 120), url: absUrl });
    } catch {
      // 不正URLはスキップ
    }
  }
  return results;
}

async function discoverMinistryItems() {
  const discovered = [];
  for (const src of MINISTRY_SOURCES) {
    try {
      const res = await fetch(src.listUrl, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        console.warn(`[discover] ${src.agency} list fetch failed: HTTP ${res.status}`);
        continue;
      }
      const html = await res.text();
      const links = extractLinks(html, src.listUrl);
      const matched = links
        .filter((l) => src.keywords.some((k) => l.title.includes(k)))
        .slice(0, 3);
      matched.forEach((item, idx) => {
        const today = new Date().toISOString().slice(0, 10);
        const slug = Buffer.from(item.url).toString("base64url").slice(0, 8);
        discovered.push({
          bill_id: `2026-${src.prefix}-${today.replace(/-/g, "")}-${idx + 1}-${slug}`,
          bill_title: item.title,
          source_agency: src.agency,
          source_url: item.url,
          reference_period: today.slice(0, 7),
          submitted_at: today,
          status: "審議中",
          summary_note: `${src.agency}の公開一覧（${src.listUrl}）から自動検知した項目。`,
        });
      });
    } catch (err) {
      console.warn(`[discover] ${src.agency} error: ${err.message}`);
    }
  }
  return discovered;
}

async function syncMinistryQueue(queue, existingBills) {
  const knownUrls = new Set([
    ...queue.map((q) => q.source_url).filter(Boolean),
    ...existingBills.map((b) => b.source_url).filter(Boolean),
  ]);
  const knownIds = new Set([
    ...queue.map((q) => q.bill_id),
    ...existingBills.map((b) => b.bill_id),
  ]);
  const candidates = await discoverMinistryItems();
  let added = 0;
  for (const c of candidates) {
    if (knownUrls.has(c.source_url) || knownIds.has(c.bill_id)) continue;
    queue.push(c);
    knownUrls.add(c.source_url);
    knownIds.add(c.bill_id);
    added += 1;
  }
  if (added > 0) {
    fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + "\n", "utf8");
    console.log(`[discover] Added ${added} new ministry item(s) to queue.json.`);
  } else {
    console.log("[discover] No new ministry items found.");
  }
}

async function fetchSourceExcerpt(sourceUrl) {
  if (!sourceUrl) return "";
  try {
    const res = await fetch(sourceUrl, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      return `[URL取得失敗: HTTP ${res.status}]`;
    }
    const contentType = res.headers.get("content-type") || "";
    const raw = await res.text();
    const text = contentType.includes("html")
      ? stripHtmlToText(raw)
      : raw.replace(/\s+/g, " ").trim();
    return text.slice(0, 15000);
  } catch (err) {
    return `[URL取得エラー: ${err.message}]`;
  }
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BILLS_JSON_PATH)) {
    fs.writeFileSync(BILLS_JSON_PATH, "[]\n", "utf8");
  }
  if (!fs.existsSync(QUEUE_PATH)) {
    const sampleQueue = [
      {
        bill_id: "2026-mof-001",
        bill_title: "税収・国債発行・財政収支の公表データ評価",
        source_agency: "MOF",
        source_url: "https://www.mof.go.jp/",
        reference_period: "2026年度",
        submitted_at: "2026-12-01",
        status: "審議中",
        summary_note:
          "財務省公表の予算・税収・公債金関連資料を起点とした財政持続性メモ。未確定の補正・代替財源は要確認。",
      },
      {
        bill_id: "2026-meti-001",
        bill_title: "鉱工業生産・投資・産業政策の公表データ評価",
        source_agency: "METI",
        source_url: "https://www.meti.go.jp/",
        reference_period: "2026年Q4",
        submitted_at: "2026-12-01",
        status: "審議中",
        summary_note:
          "経産省公表の産業動向・設備投資・エネルギー関連資料を起点とした供給力評価メモ。",
      },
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
    "D_distribution",
  ];
  if (!obj || !Array.isArray(obj.schools) || obj.schools.length !== 4) {
    throw new Error("schools must contain exactly 4 items");
  }
  requiredIds.forEach((id, i) => {
    const s = obj.schools[i];
    if (!s || s.school_id !== id) throw new Error(`Expected school_id=${id}`);
    if (!validSignals.has(s.signal)) throw new Error(`Invalid signal for ${id}: ${s.signal}`);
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

async function evaluateItemWithGemini(item, excerpt) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent?key=${API_KEY}`;
  const today = new Date().toISOString().slice(0, 10);
  const agency = ALLOWED_AGENCIES.has(item.source_agency) ? item.source_agency : "BOTH";

  const userPrompt = `
${SYSTEM_PROMPT}
【出力JSONスキーマ】
{
  "bill_id": "${item.bill_id}",
  "bill_title": "${item.bill_title}",
  "source_agency": "${agency}",
  "source_url": "${item.source_url || ""}",
  "reference_period": "${item.reference_period || ""}",
  "submitted_at": "${item.submitted_at || today}",
  "status": "${item.status || "審議中"}",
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
【省庁データ入力】
- ID: ${item.bill_id}
- タイトル: ${item.bill_title}
- 所管省庁: ${agency}
- 基準期間: ${item.reference_period || "未指定"}
- 出典URL: ${item.source_url || "なし"}
- 提出/公表日: ${item.submitted_at || today}
- ステータス: ${item.status || "審議中"}
- 補足メモ: ${item.summary_note || ""}
- 取得抜粋（最大15000文字）: ${excerpt || "なし"}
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
  parsed.source_agency = agency;
  parsed.source_url = item.source_url || parsed.source_url || "";
  parsed.reference_period = item.reference_period || parsed.reference_period || "";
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

  const localQueue = JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));
  const remoteDigest = await fetchRemoteDigest();
  const queue = mergeQueues(localQueue, remoteDigest);

  await syncMinistryQueue(queue, existingBills);

  const targets = queue.filter(
    (item) =>
      !existingEvalKeys.has(
        makeEvalKey(item.bill_id, MODEL_NAME, PROMPT_VERSION)
      )
  );

  if (targets.length === 0) {
    console.log("No new ministry items to evaluate.");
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
    const excerpt = await fetchSourceExcerpt(item.source_url);
    const evaluated = await evaluateItemWithGemini(item, excerpt);

    const itemDir = path.join(DATA_DIR, item.bill_id);
    fs.mkdirSync(itemDir, { recursive: true });
    fs.writeFileSync(
      path.join(itemDir, "excerpt.txt"),
      (excerpt || "(no excerpt)") + "\n",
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
  console.log(`Saved ${targets.length} new evaluated ministry item(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
