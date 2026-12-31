/* =========================================================
 * 競馬AI Worker（再構築版）
 *  - JRAの出馬表・結果・払戻・オッズの取得（動作確認済みの取得部分を整理して再利用）
 *  - 自動バックアップ（KV: BACKUP）
 *  - 画面（/）。計算は端末のブラウザ側で行うため、Workerは軽く保つ
 * ======================================================= */
const JRA_BASE =
  "https://www.jra.go.jp";

const WORKER_VERSION =
  "2026-12-06-rebuild-22";

const HISTORY_VENUES = {

  "01": "札幌",
  "02": "函館",
  "03": "福島",
  "04": "新潟",
  "05": "東京",
  "06": "中山",
  "07": "中京",
  "08": "京都",
  "09": "阪神",
  "10": "小倉"

};


/* =========================================================
 * 共通JSON
 * ======================================================= */

function json(
  data,
  status = 200
) {

  return new Response(

    JSON.stringify(
      data,
      null,
      2
    ),

    {
      status,

      headers: {

        "Content-Type":
          "application/json; charset=UTF-8",

        "Access-Control-Allow-Origin":
          "*",

        "Access-Control-Allow-Methods":
          "GET,HEAD,OPTIONS",

        "Access-Control-Allow-Headers":
          "*",

        "Cache-Control":
          "no-store"

      }

    }

  );

}


/* =========================================================
 * OPTIONS
 * ======================================================= */

function handleOptions() {

  return new Response(
    null,
    {
      status: 204,

      headers: {

        "Access-Control-Allow-Origin":
          "*",

        "Access-Control-Allow-Methods":
          "GET,PUT,DELETE,HEAD,OPTIONS",

        "Access-Control-Allow-Headers":
          "*",

        "Access-Control-Max-Age":
          "86400"

      }
    }
  );

}


/* =========================================================
 * エラー
 * ======================================================= */

function errorResponse(
  message,
  status = 500
) {

  return json(

    {
      ok: false,
      error:
        String(
          message ||
          "Unknown Error"
        )
    },

    status

  );

}


/* =========================================================
 * 文字列正規化
 * ======================================================= */

function normalizeText(
  value
) {

  return String(
    value || ""
  )

    .replace(
      /&nbsp;/gi,
      " "
    )

    .replace(
      /&amp;/gi,
      "&"
    )

    .replace(
      /&lt;/gi,
      "<"
    )

    .replace(
      /&gt;/gi,
      ">"
    )

    .replace(
      /&quot;/gi,
      '"'
    )

    .replace(
      /&#39;/gi,
      "'"
    )

    .replace(
      /&#x27;/gi,
      "'"
    )

    .replace(
      /\s+/g,
      " "
    )

    .trim();

}


/* =========================================================
 * HTMLタグ除去
 * ======================================================= */

function stripHtml(
  html
) {

  return String(
    html || ""
  )

    .replace(
      /<script[\s\S]*?<\/script>/gi,
      " "
    )

    .replace(
      /<style[\s\S]*?<\/style>/gi,
      " "
    )

    .replace(
      /<[^>]+>/g,
      " "
    );

}


/* =========================================================
 * 数値変換
 * ======================================================= */

function toNumberOrNull(
  value
) {

  const text =
    normalizeText(
      value
    );

  if (!text) {
    return null;
  }

  const number =
    Number(
      text.replace(
        /,/g,
        ""
      )
    );

  return Number.isFinite(
    number
  )
    ? number
    : null;

}


/* =========================================================
 * 日付文字列
 * ======================================================= */

function getDaysInMonth(
  year,
  month
) {

  return new Date(
    year,
    month,
    0
  ).getDate();

}


/* =========================================================
 * 日付チェック
 * ======================================================= */

function isValidDateString(
  date
) {

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(
      date || ""
    )
  ) {

    return false;

  }

  const parts =
    date.split("-");

  const year =
    Number(parts[0]);

  const month =
    Number(parts[1]);

  const day =
    Number(parts[2]);

  if (
    year < 1900 ||
    year > 2100
  ) {

    return false;

  }

  if (
    month < 1 ||
    month > 12
  ) {

    return false;

  }

  const maxDay =
    getDaysInMonth(
      year,
      month
    );

  return (
    day >= 1 &&
    day <= maxDay
  );

}


/* =========================================================
 * JRA HTML取得
 *
 * JRAはShift_JISのページがあるため
 * arrayBufferからTextDecoderで変換する。
 * ======================================================= */

async function fetchJRAHtmlOnce(
  url
) {

  const response =
    await fetch(

      url,

      {
        method: "GET",

        headers: {

          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",

          "Accept":
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",

          "Accept-Language":
            "ja,en-US;q=0.9,en;q=0.8",

          "Cache-Control":
            "no-cache"

        }

      }

    );

  if (
    !response.ok
  ) {

    throw new Error(
      `JRA取得失敗: HTTP ${response.status} ${url}`
    );

  }

  const buffer =
    await response.arrayBuffer();

  const decoder =
    new TextDecoder(
      "shift_jis"
    );

  return decoder.decode(
    buffer
  );

}


/* =========================================================
 * JRA URLを絶対URLへ変換
 * ======================================================= */

function extractJRAInternalCnames(
  html,
  targetPrefix
) {

  const found =
    new Set();

  if (!html) {
    return [];
  }

  /*
   * CNAME=形式
   */

  const cnamePattern =
    /CNAME\s*=\s*["']?([^"'&<>\s#]+)["']?/gi;

  let match;

  while (
    (match =
      cnamePattern.exec(html)) !== null
  ) {

    let cname =
      match[1]
        .replace(/&amp;/gi, "&")
        .replace(/%26/gi, "&")
        .trim();

    cname =
      cname
        .split('"')[0]
        .split("'")[0]
        .split(">")[0]
        .split("<")[0];

    if (
      cname
        .toLowerCase()
        .startsWith(
          targetPrefix.toLowerCase()
        )
    ) {

      found.add(
        cname
      );

    }
  }


  /*
   * JavaScript等に直接書かれている形式
   */

  const directPattern =
    new RegExp(
      `(${targetPrefix}[^"'<>\\s]+)`,
      "gi"
    );

  while (
    (match =
      directPattern.exec(html)) !== null
  ) {

    let cname =
      match[1]
        .replace(
          /&amp;/gi,
          "&"
        )
        .trim();

    cname =
      cname
        .split('"')[0]
        .split("'")[0]
        .split(">")[0]
        .split("<")[0]
        .split(")")[0]
        .split(";")[0];

    if (
      cname
        .toLowerCase()
        .startsWith(
          targetPrefix.toLowerCase()
        )
    ) {

      found.add(
        cname
      );

    }
  }


  return Array.from(
    found
  );
}


/* =========================================================
 * JRAレースリンク抽出
 * ======================================================= */

function parseJRACname(url) {

  try {

    const u =
      new URL(url);

    const cname =
      u.searchParams.get("CNAME") || "";

    const m =
      cname.match(
        /pw01sde(\d{4})(\d{8})(\d{2})(\d{8})(?:\/[^\/]+)?$/i
      );

    if (!m) {
      return null;
    }

    return {

      type: "result",

      venueCode:
        m[1].slice(-2),

      meetingDate:
        m[2],

      raceNo:
        Number(m[3]),

      date:
        `${m[4].slice(0, 4)}-${m[4].slice(4, 6)}-${m[4].slice(6, 8)}`,

      url

    };

  } catch {

    return null;

  }

}

function extractCourseInfo(
  html
) {
  const result = { surface: "", distance: null, raw: "" };
  // 全角の数字・記号（１，６００ｍ など）を半角に揃える
  const T = normalizeText(stripHtml(html)).normalize("NFKC");
  const validDistance = n => Number.isFinite(n) && n >= 800 && n <= 4500;
  const toDist = v => Number(String(v).replace(/[,，]/g, ""));
  const SURF = /(ダート|芝|障害|ダ(?!ート))/;
  const toSurface = w => (w === "芝" ? "芝" : w === "障害" ? "障害" : w ? "ダート" : "");

  // 診断用：コース情報の周辺の文字（取得できなかったときに原因を確認できる）
  const ci = T.search(/コース/);
  const near = ci >= 0 ? T.slice(ci, ci + 90) : "";
  result.raw = near;

  // 距離①：「コース：」の直後
  let m = near.match(/([\d,]{3,6})\s*(?:メートル|m|M)/);
  if (m && validDistance(toDist(m[1]))) result.distance = toDist(m[1]);

  // 距離②：全体から「数字＋メートル/m」を順に探し、距離として妥当な最初のもの
  let distIndex = -1;
  if (!result.distance) {
    for (const mm of T.matchAll(/([\d,]{3,6})\s*(?:メートル|m|M)/g)) {
      if (validDistance(toDist(mm[1]))) { result.distance = toDist(mm[1]); distIndex = mm.index; break; }
    }
  }
  // 距離③：「芝1,600」「ダート1200」「芝・外 1,600」型
  if (!result.distance) {
    const mm = T.match(/(?:芝|ダート|ダ|障害)[^\d]{0,8}([\d,]{4,6})/);
    if (mm && validDistance(toDist(mm[1]))) result.distance = toDist(mm[1]);
  }

  // 芝・ダート①：「コース：」の周辺（括弧の中の順序が違っても拾う）
  m = near.match(SURF);
  if (m) result.surface = toSurface(m[1]);
  // ②：距離の前後
  if (!result.surface && result.distance) {
    const k = distIndex >= 0 ? distIndex : T.search(new RegExp(String(result.distance).replace(/(\d)(\d{3})$/, "$1,?$2") + "\\s*(?:メートル|m|M)"));
    if (k >= 0) {
      const around = T.slice(Math.max(0, k - 40), k + 60);
      const mm = around.match(SURF);
      if (mm) result.surface = toSurface(mm[1]);
    }
  }
  // ③：ページ冒頭付近（ナビゲーションなど無関係な文字が混ざりにくい範囲）
  if (!result.surface) {
    const mm = T.slice(0, 1500).match(SURF);
    if (mm) result.surface = toSurface(mm[1]);
  }
  return result;
}

/* =========================================================
 * レース名
 * ======================================================= */

function extractRaceName(
  html
) {

  const patterns = [

    /<span[^>]*class=["'][^"']*\brace_name\b[^"']*["'][^>]*>\s*([\s\S]*?)\s*<\/span>/i,

    /<h1[^>]*>\s*([\s\S]*?)\s*<\/h1>/i

  ];


  for (
    const pattern of patterns
  ) {

    const match =
      html.match(
        pattern
      );

    if (!match) {
      continue;
    }


    const value =
      normalizeText(
        stripHtml(
          match[1]
        )
      );


    if (value) {
      return value;
    }

  }


  return "";

}


/* =========================================================
 * 天候
 * ======================================================= */

function extractWeather(
  html
) {

  const patterns = [

    /<li[^>]*class=["'][^"']*\bweather\b[^"']*["'][\s\S]*?<span[^>]*class=["'][^"']*\btxt\b[^"']*["'][^>]*>\s*([^<]+?)\s*<\/span>/i,

    /天候[：:]\s*([^ <]+)/i

  ];


  for (
    const pattern of patterns
  ) {

    const match =
      html.match(
        pattern
      );


    if (!match) {
      continue;
    }


    const value =
      normalizeText(
        match[1]
      );


    if (value) {
      return value;
    }

  }


  return "";

}


/* =========================================================
 * 馬場状態
 * ======================================================= */

function extractTrackCondition(
  html
) {

  const patterns = [

    /<li[^>]*class=["'][^"']*\bdurt\b[^"']*["'][\s\S]*?<span[^>]*class=["'][^"']*\btxt\b[^"']*["'][^>]*>\s*([^<]+?)\s*<\/span>/i,

    /馬場[：:]\s*([^ <]+)/i

  ];


  for (
    const pattern of patterns
  ) {

    const match =
      html.match(
        pattern
      );


    if (!match) {
      continue;
    }


    const value =
      normalizeText(
        match[1]
      );


    if (value) {
      return value;
    }

  }


  return "";

}


/* =========================================================
 * TDセルの文字列取得
 * ======================================================= */

function getCellText(
  row,
  className
) {

  const escaped =
    className.replace(
      /[-/\\^$*+?.()|[\]{}]/g,
      "\\$&"
    );


  const re =
    new RegExp(

      `<td[^>]*class=["'][^"']*\\b${escaped}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/td>`,

      "i"

    );


  const match =
    row.match(
      re
    );


  if (!match) {
    return "";
  }


  return normalizeText(
    stripHtml(
      match[1]
    )
  );

}


/* =========================================================
 * 枠番
 * ======================================================= */

function extractFrameNumber(
  row
) {

  const patterns = [

    /<td[^>]*class=["'][^"']*\bwaku\b[^"']*["'][^>]*>[\s\S]*?<img[^>]*alt=["']枠(\d+)[^"']*["']/i,

    /枠(\d+)/i

  ];


  for (
    const pattern of patterns
  ) {

    const match =
      row.match(
        pattern
      );


    if (!match) {
      continue;
    }


    const value =
      Number(
        match[1]
      );


    if (
      Number.isFinite(
        value
      )
    ) {

      return value;

    }

  }


  return null;

}
/* =========================================================
 * 第3回 / 10
 * 馬データ解析・JRA結果解析
 * ======================================================= */


/* =========================================================
 * 馬名取得
 * ======================================================= */

function extractHorseName(row) {
  const horseCell = String(row || "").match(
    /<td[^>]*class=["'][^"']*\bhorse\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i
  );
  if (!horseCell) return "";

  const inner = horseCell[1];
  const anchorPattern = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(inner)) !== null) {
    const name = normalizeText(stripHtml(match[1]));
    if (name) return name;
  }

  const plain = normalizeText(stripHtml(inner));
  return plain;
}


/* =========================================================
 * 性齢解析
 * ======================================================= */

function parseSexAge(
  value
) {

  const text =
    normalizeText(
      value
    );


  const ageMatch =
    text.match(
      /(\d+)/
    );


  const age =
    ageMatch
      ? Number(
          ageMatch[1]
        )
      : null;


  const sex =
    text
      .replace(
        /\d/g,
        ""
      )
      .trim();


  return {

    sex,

    age

  };

}


/* =========================================================
 * 馬体重解析
 * ======================================================= */

function parseHorseWeight(
  value
) {

  const text =
    normalizeText(
      value
    );


  const match =
    text.match(
      /^(\d+)\s*(?:\(([+-]?\d+)\))?$/
    );


  if (!match) {

    return {

      horseWeight:
        null,

      horseWeightChange:
        null

    };

  }


  return {

    horseWeight:
      Number(
        match[1]
      ),

    horseWeightChange:
      match[2] != null
        ? Number(
            match[2]
          )
        : null

  };

}


/* =========================================================
 * コーナー情報
 * ======================================================= */

function extractCornerInfo(
  row
) {

  const result = [];


  const re =
    /title=["'][^"']*(?:コーナー|corner)[^"']*["'][^>]*>\s*([^<]+)\s*</gi;


  let match;


  while (
    (match = re.exec(
      row
    )) !== null
  ) {

    const value =
      normalizeText(
        match[1]
      );


    if (value) {

      result.push(
        value
      );

    }

  }


  return [
    ...new Set(
      result
    )
  ];

}


/* =========================================================
 * JRA馬1頭分の解析
 * ======================================================= */


/* 馬ごとのコーナー通過順位（数値の配列）。表のcorner列(li/div/テキスト)→title属性の順に試す */
function extractCornerPositions(row) {
  const src = String(row || "");
  const cell = src.match(/<td[^>]*class="[^"]*\bcorner\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
  let vals = [];
  if (cell) {
    const body = cell[1];
    const lis = [...body.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => normalizeText(stripHtml(m[1])));
    vals = lis.map(t => (t.match(/\d{1,2}/g) || []).pop()).filter(Boolean).map(Number);
    if (!vals.length) vals = (normalizeText(stripHtml(body)).match(/\d{1,2}/g) || []).map(Number);
  }
  if (!vals.length) {
    const re = /title=["'][^"']*コーナー[^"']*["'][^>]*>\s*(?:<[^>]+>\s*)*(\d{1,2})/gi;
    let m;
    while ((m = re.exec(src)) !== null) vals.push(Number(m[1]));
  }
  return vals.filter(v => v >= 1 && v <= 18).slice(0, 4);
}

/* レースのラップ（ハロンタイム）。「ハロンタイム」の後ろの 10〜20秒台の数値の並び */
function extractJRALap(html) {
  const text = String(html || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  for (const label of ["ハロンタイム", "ラップタイム"]) {
    let from = 0;
    while (true) {
      const i = text.indexOf(label, from);
      if (i < 0) break;
      const seg = text.slice(i + label.length, i + label.length + 420);
      const nums = [];
      const re = /(\d{1,2}\.\d)(?!\d)/g;
      let m, lastEnd = 0;
      while ((m = re.exec(seg)) !== null) {
        const gap = seg.slice(lastEnd, m.index);
        if (nums.length && /[^\s\-－―–~〜,、.:：]/.test(gap)) break;
        const v = Number(m[1]);
        if (v < 9 || v > 20) { if (nums.length) break; lastEnd = re.lastIndex; continue; }
        nums.push(v);
        lastEnd = re.lastIndex;
      }
      if (nums.length >= 5) return nums;
      from = i + label.length;
    }
  }
  return null;
}

/* 診断：ラップ・通過順位がページのどこにどう書かれているか */
async function handleDebugResult(request) {
  const url = new URL(request.url);
  const cname = String(url.searchParams.get("cname") || "");
  if (!/^pw01sde\d{4}\d{8}\d{2}\d{8}\/[0-9A-Za-z]{1,4}$/.test(cname)) return errorResponse("cname=pw01sde… を指定してください。", 400);
  try {
    const html = await fetchJRAHtml(`${JRA_BASE}/JRADB/accessS.html?CNAME=${encodeURIComponent(cname)}`);
    const flat = s => String(s || "").replace(/\s+/g, " ");
    const at = (needle, w) => { const i = html.indexOf(needle); return i < 0 ? "" : flat(html.slice(Math.max(0, i - 80), i + w)); };
    const rows = (html.match(/<tr[\s\S]*?<\/tr>/gi) || []).filter(t => /accessU\.html/i.test(t));
    return json({
      ok: true, htmlLength: html.length,
      hasHalon: html.includes("ハロンタイム"), hasLapLabel: html.includes("ラップ"),
      lap: extractJRALap(html),
      lapSnippet: at("ハロンタイム", 700) || at("ラップ", 700),
      cornerLabelSnippet: at("コーナー", 500),
      rowCount: rows.length,
      firstRowCorner: rows.slice(0, 6).map(r => extractCornerPositions(r)),
      cornerCellHtml: flat((rows[0] || "").match(/<td[^>]*class="[^"]*\bcorner\b[^"]*"[\s\S]*?<\/td>/i)?.[0] || "").slice(0, 700),
      firstRowHtml: flat(rows[0] || "").slice(0, 1800)
    });
  } catch (error) {
    return errorResponse(error?.message || error, 500);
  }
}

function parseJRAHorseRow(
  row
) {

  const horseName =
    extractHorseName(
      row
    );


  /*
   * 馬名がない行は
   * 馬データではない。
   *
   * これにより
   * 「1:32.9」
   * 「不良」
   * 「稍重」
   * などの誤認識を防ぐ。
   */

  if (!horseName) {
    return null;
  }


  const finishText =
    getCellText(
      row,
      "place"
    );


  const numberText =
    getCellText(
      row,
      "num"
    );


  const weightText =
    getCellText(
      row,
      "weight"
    );


  const jockey =
    getCellText(
      row,
      "jockey"
    )
      .replace(
        /^☆\s*/,
        ""
      )
      .trim();


  const trainer =
    getCellText(
      row,
      "trainer"
    );


  const time =
    getCellText(
      row,
      "time"
    );


  const estimatedLast3F =
    toNumberOrNull(
      getCellText(
        row,
        "f_time"
      )
    );


  const sexAgeText =
    getCellText(
      row,
      "age"
    );


  const sexAge =
    parseSexAge(
      sexAgeText
    );


  const horseWeight =
    parseHorseWeight(
      getCellText(
        row,
        "h_weight"
      )
    );


  /*
   * 人気は保存する。
   *
   * ただしAI入力では使用しない。
   */

  const popularity =
    toNumberOrNull(
      getCellText(
        row,
        "pop"
      )
    );


  return {

    finishPosition:
      toNumberOrNull(
        finishText
      ),

    frame:
      extractFrameNumber(
        row
      ),

    horseNumber:
      toNumberOrNull(
        numberText
      ),

    horseName,

    sex:
      sexAge.sex,

    age:
      sexAge.age,

    weight:
      toNumberOrNull(
        weightText
      ),

    jockey,

    trainer,

    time,

    estimatedLast3F,

    horseWeight:
      horseWeight.horseWeight,

    horseWeightChange:
      horseWeight.horseWeightChange,

    corner: extractCornerPositions(row),

    popularity

  };

}


/* =========================================================
 * JRA結果ページ解析
 * ======================================================= */

function extractJRAResultInfo(
  html
) {

  const result = {

    raceName:
      extractRaceName(
        html
      ),

    surface:
      "",

    distance:
      null,

    weather:
      extractWeather(
        html
      ),

    trackCondition:
      extractTrackCondition(
        html
      ),

    horses:
      []

  };


  const course =
    extractCourseInfo(
      html
    );


  result.surface =
    course.surface;


  result.distance =
    course.distance;


  /*
   * tbodyごとに解析する。
   */

  const tbodyMatches =
    String(
      html || ""
    ).match(
      /<tbody[\s\S]*?<\/tbody>/gi
    ) || [];


  for (
    const tbody of tbodyMatches
  ) {

    const rows =
      tbody.match(
        /<tr[\s\S]*?<\/tr>/gi
      ) || [];


    for (
      const row of rows
    ) {

      const horse =
        parseJRAHorseRow(
          row
        );


      if (horse) {

        result.horses.push(
          horse
        );

      }

    }

  }


  return result;

}


/* =========================================================
 * 1レース取得
 * ======================================================= */

function raceResultToRows(
  result
) {

  const rows = [];

  /*
   * raceNumber が存在しない場合は
   * raceNo から取得する。
   *
   * 現在のJRAデータでは raceNo が
   * 入っているため、これで undefined を防ぐ。
   */
  const raceNumber =
    result.raceNumber ??
    result.raceNo;

  for (
    const horse of
      result.horses || []
  ) {

    rows.push({

      date:
        result.date,

      raceId:
        makeRaceId(
          result.date,
          result.venueCode,
          raceNumber
        ),

      raceNumber:
        raceNumber,

      place:
        result.venue,

      venueCode:
        result.venueCode,

      raceName:
        result.raceName,

      surface:
        result.surface,

      distance:
        result.distance,

      weather:
        result.weather,

      going:
        result.trackCondition,

      finish:
        horse.finishPosition,

      frame:
        horse.frame,

      number:
        horse.horseNumber,

      horse:
        horse.horseName,

      age:
        horse.age,

      sex:
        horse.sex,

      weight:
        horse.weight,

      jockey:
        horse.jockey,

      trainer:
        horse.trainer,

      horseWeight:
        horse.horseWeight,

      horseWeightChange:
        horse.horseWeightChange,

      time:
        horse.time,

      estimatedLast3F:
        horse.estimatedLast3F,

      corner:
        horse.corner,

      /*
       * 保存はする。
       * AI入力には使用しない。
       */
      popularity:
        horse.popularity

    });

  }

  return rows;
}

/* =========================================================
 * レースID生成
 * ======================================================= */

function makeRaceId(
  date,
  venueCode,
  raceNumber
) {

  return (

    `${date}-` +
    `${venueCode}-` +
    `${String(
      raceNumber
    ).padStart(2, "0")}`

  );

}


/* =========================================================
 * AI入力からオッズ・人気を除外
 * ======================================================= */

async function fetchJRAHtmlPostOnce(
  path,
  cname
) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Accept":
      "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language":
      "ja,en-US;q=0.9,en;q=0.8",
    "Cache-Control":
      "no-cache"
  };

  // まずPOST方式で取得
  try {
    const response = await fetch(
      `${JRA_BASE}${path}`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type":
            "application/x-www-form-urlencoded"
        },
        body:
          `cname=${encodeURIComponent(cname)}`
      }
    );

    if (response.ok) {
      const buffer =
        await response.arrayBuffer();

      return new TextDecoder(
        "shift_jis"
      ).decode(buffer);
    }
  } catch (error) {
    // POST失敗時はGET方式を試す
  }

  // POSTが失敗した場合はGET方式で再試行
  const url = new URL(
    `${JRA_BASE}${path}`
  );

  url.searchParams.set(
    "CNAME",
    cname
  );

  const response = await fetch(
    url.toString(),
    {
      method: "GET",
      headers
    }
  );

  if (!response.ok) {
    throw new Error(
      `JRA取得失敗: POSTおよびGETが失敗。HTTP ${response.status} ${url.toString()}`
    );
  }

  const buffer =
    await response.arrayBuffer();

  return new TextDecoder(
    "shift_jis"
  ).decode(buffer);
}


/* =========================================================
 * JRA年月チェックコード取得
 *
 * JRA形式:
 * objParam["1904"]="XX"
 *
 * 1904 = 2019年04月
 * 2301 = 2023年01月
 * ======================================================= */


/* 一時的な失敗（5xx・429・通信断）は間隔をあけて最大3回まで再試行する */
async function withRetry(fn) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      const msg = String(e?.message || e);
      if (/HTTP 4(?!29)\d\d/.test(msg)) break;          // 404などは再試行しない
      await new Promise(r => setTimeout(r, 400 * (i + 1) * (i + 1)));
    }
  }
  throw last;
}
async function fetchJRAHtml(url) { return withRetry(() => fetchJRAHtmlOnce(url)); }
async function fetchJRAHtmlPost(path, cname) { return withRetry(() => fetchJRAHtmlPostOnce(path, cname)); }

async function getJRAMonthCheckCode(
  year,
  month
) {

  const searchPage =
    await fetchJRAHtmlPost(
      "/JRADB/accessS.html",
      "pw01skl00999999/B3"
    );


  const yy =
    String(year)
      .slice(-2);

  const mm =
    String(month)
      .padStart(2, "0");

  const targetKey =
    `${yy}${mm}`;


  /*
   * JRAページ内の
   *
   * objParam["1901"]="XX"
   * objParam["1902"]="XX"
   *
   * を全部取得する。
   *
   * 特定年月だけを直接検索するより
   * JRA側の空白・改行等にも強い。
   */

  const pattern =
    /objParam\s*\[\s*["'](\d{4})["']\s*\]\s*=\s*["']([^"']+)["']/gi;


  const params =
    new Map();

  let match;

  while (
    (match =
      pattern.exec(
        searchPage
      )) !== null
  ) {

    params.set(
      match[1],
      match[2]
    );

  }


  const checkCode =
    params.get(
      targetKey
    );


  if (!checkCode) {

    throw new Error(
      `JRA年月チェックコード取得失敗: ${year}-${mm} / key=${targetKey} / found=${params.size}`
    );

  }


  return checkCode;
}


/* =========================================================
 * 指定年月の開催日ページを取得
 *
 * 過去レース検索
 * ↓
 * pw01srl
 * ↓
 * 開催日ページ
 * ======================================================= */

async function discoverJRAMeetingPages(
  year,
  month
) {

  const checkCode =
    await getJRAMonthCheckCode(
      year,
      month
    );


  const yyyymm =
    `${year}${String(month).padStart(2, "0")}`;


  const cname =
    `pw01skl10${yyyymm}/${checkCode}`;


  const html =
    await fetchJRAHtmlPost(
      "/JRADB/accessS.html",
      cname
    );

 
console.log("JRA開催ページHTML調査", {
  cname,
  htmlLength: html ? html.length : 0,
  hasSrl: /pw01srl/i.test(html || ""),
  srlMatches: (html || "").match(/.{0,100}pw01srl.{0,200}/gi)?.slice(0, 5) || [],
  links: (html || "").match(/(?:href|action)\s*=\s*["'][^"']+["']/gi)?.slice(0, 15) || [],
  scripts: (html || "").match(/<script[^>]*src=["'][^"']+["']/gi)?.slice(0, 10) || [],
  title: (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim(),
  hasObjParam: /objParam/i.test(html),
  hasKaisai: /開催|競馬場|レース検索/.test(html),
  bodyStart: (html.match(/<body[^>]*>([\s\S]{0,600})/i)?.[1] || "").replace(/\s+/g, " ").slice(0, 400)
});



  if (
    !html ||
    html.length < 500
  ) {

    throw new Error(
      `JRA過去レース検索ページ取得失敗: ${yyyymm}`
    );

  }


  /*
   * 開催日ページ
   *
   * pw01srl
   *
   * を抽出する。
   */

  const srlCnames =
    extractJRAInternalCnames(
      html,
      "pw01srl"
    );

  console.log("JRA月別ページ調査", {
  htmlLength: html.length,
  meetingLinkCount: srlCnames.length,
  meetingLinks: srlCnames.slice(0, 10)
});

  return srlCnames;
}


/* =========================================================
 * 指定日のレース結果URLを発見
 *
 * 年月
 * ↓
 * 開催日ページ
 * ↓
 * レース結果URL
 * ======================================================= */

function parseJRAEntryCname(cname, sourceUrl = "") {
  const value = String(cname || "").replace(/&amp;/gi, "&").trim();
  // JRA公式ページでは pw01dde / sw01dde / sw01ddd など複数の接頭辞が使われる。
  // 接頭辞や末尾の識別コードをレース番号から推測せず、実際のCNAMEを解析する。
  const m = value.match(
    /^(?:pw|sw)01dd[de]01(\d{2})(\d{8})(\d{2})(\d{8})\/([0-9a-f]+)$/i
  );
  if (!m) return null;

  const [, venueCode, meetingDate, raceNoText, dateText] = m;
  const raceNo = Number(raceNoText);
  if (!HISTORY_VENUES[venueCode] || raceNo < 1 || raceNo > 12) return null;
  if (!/^\d{8}$/.test(dateText) || !/^\d{8}$/.test(meetingDate)) return null;

  // リンクから取得できた場合は、JRA側が実際に指定したホストを維持する。
  // CNAME単独の場合のみ接頭辞に基づく既知の公式ホストを選ぶ。
  let host = "www.jra.go.jp";
  try {
    if (sourceUrl) host = new URL(sourceUrl).hostname;
    else if (/^sw01ddd/i.test(value)) host = "sp.jra.jp";
    else if (/^sw01dde/i.test(value)) host = "app.jra.jp";
  } catch {}

  return {
    type: "entry",
    date: `${dateText.slice(0, 4)}-${dateText.slice(4, 6)}-${dateText.slice(6, 8)}`,
    venueCode,
    venue: HISTORY_VENUES[venueCode],
    venueName: HISTORY_VENUES[venueCode],
    meetingDate,
    raceNo,
    raceNumber: raceNo,
    cname: value,
    url: `https://${host}/JRADB/accessD.html?CNAME=${encodeURIComponent(value)}`
  };
}


const isPwEntry = c => /^pw01dd/i.test(String(c || ""));
const entryKey = r => `${r.date}-${r.venueCode}-${r.raceNo}`;
/* 同じレースに複数の版があるときは、PC版(pw01dde)だけを残す。PC版が無いレースはそのまま残す */
function dedupePreferPw(list) {
  const best = new Map();
  for (const r of list) {
    const k = entryKey(r), prev = best.get(k);
    if (!prev || (isPwEntry(r.cname) && !isPwEntry(prev.cname))) best.set(k, r);
  }
  return [...best.values()];
}

function extractJRAEntryLinks(html, baseUrl = JRA_BASE) {
  const found = new Map();
  if (!html) return [];

  const addCandidate = (raw) => {
    if (!raw) return;
    let absolute;
    try {
      absolute = new URL(
        String(raw).replace(/&amp;/gi, "&").replace(/&#x2f;/gi, "/").replace(/&#47;/gi, "/"),
        baseUrl
      );
    } catch {
      return;
    }

    if (!["www.jra.go.jp", "sp.jra.jp", "app.jra.jp", "own.jra.jp"].includes(absolute.hostname)) return;
    if (!/\/JRADB\/accessD\.html$/i.test(absolute.pathname)) return;

    const cname = absolute.searchParams.get("CNAME");
    const parsed = parseJRAEntryCname(cname, absolute.toString());
    if (!parsed) return;

    // 公式リンクで指定されたホストとCNAMEを維持する。
    found.set(parsed.cname, { ...parsed, url: absolute.toString() });
  };

  const attrPattern = /(?:href|action)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = attrPattern.exec(html)) !== null) addCandidate(match[1]);

  // JRA pages sometimes embed CNAME links in JavaScript rather than href.
  const cnamePattern = /(?:https?:\/\/(?:www\.jra\.go\.jp|sp\.jra\.jp|app\.jra\.jp|own\.jra\.jp)?\/?[^"'<> ]*\/JRADB\/accessD\.html)?[^"'<> ]*CNAME(?:=|%3D)([^"'<> &]+)(?:&amp;|&|["'])?/gi;
  while ((match = cnamePattern.exec(html)) !== null) {
    let cname = match[1] || "";
    try { cname = decodeURIComponent(cname); } catch {}
    const parsed = parseJRAEntryCname(cname);
    if (parsed) found.set(parsed.cname, parsed);
  }

  // Also catch bare CNAME values embedded in script strings.
  const directPattern = /(((?:pw|sw)01dd[de])01\d{2}\d{8}\d{2}\d{8}\/[0-9a-f]{1,16})/gi;
  while ((match = directPattern.exec(html)) !== null) {
    const parsed = parseJRAEntryCname(match[1]);
    if (parsed) found.set(parsed.cname, parsed);
  }

  return [...found.values()];
}

function extractJRAEntryLinksForDate(html, date) {
  const found = new Map();
  if (!html) return [];
  // Lightweight scan: only inspect JRA's embedded CNAME-shaped race links.
  // This avoids the three full-HTML scans used by the general-purpose extractor.
  const directPattern = /(((?:pw|sw)01dd[de])01\d{2}\d{8}\d{2}\d{8}\/[0-9a-f]{1,16})/gi;
  let match;
  while ((match = directPattern.exec(html)) !== null) {
    const parsed = parseJRAEntryCname(match[1]);
    if (parsed && parsed.date === date) found.set(parsed.cname, parsed);
  }
  return [...found.values()];
}

/* =========================================================
 * 出馬表メニュー経由の探索
 * JRA公式の「出馬表」メニュー（固定CNAME）→ 開催場別ページ → 各レース
 * 結果ページの探索（月別→開催日→レース）と同じ考え方。
 * ======================================================= */

const JRA_ENTRY_TOP_CNAME = "pw01dli00/F3";

function extractJRAEntryListCnames(html) {
  const found = new Set();
  const re = /pw01dr[a-z]\d{2}\d*\/[0-9A-Fa-f]{1,4}/gi;
  let m;
  while ((m = re.exec(String(html || ""))) !== null) found.add(m[0]);
  return [...found];
}

async function discoverJRAEntryLinksViaMenu(date, diagnostics, venueFilter = null) {
  const out = [];
  let availableDates = [];
  try {
    const top = await fetchJRAHtmlPost("/JRADB/accessD.html", JRA_ENTRY_TOP_CNAME);
    const lists = extractJRAEntryListCnames(top);
    // 実物の形式：pw01drl00 + 開催場(2) + 開催(8) + 日付(8) + /チェック
    const parsed = lists.map(c => {
      const m = c.match(/^pw01dr[a-z]\d{2}(\d{2})(\d{8})(\d{8})\//i);
      return m
        ? { cname: c, venueCode: m[1], date: `${m[3].slice(0, 4)}-${m[3].slice(4, 6)}-${m[3].slice(6, 8)}` }
        : { cname: c, venueCode: null, date: null };
    });
    availableDates = [...new Set(parsed.map(p => p.date).filter(Boolean))].sort();
    let target = parsed.filter(p => p.date === date && (!venueFilter || p.venueCode === venueFilter));
    if (!target.length && !availableDates.length) target = parsed; // 形式が想定外のときだけ全て候補にする
    diagnostics.push({
      step: "menu-top",
      htmlLength: top.length,
      listCount: lists.length,
      availableDates,
      targetCount: target.length,
      sample: lists.slice(0, 6)
    });
    for (const l of extractJRAEntryLinksForDate(top, date)) out.push(l);
    for (const p of target.slice(0, 6)) {
      try {
        const html = await fetchJRAHtmlPost("/JRADB/accessD.html", p.cname);
        const links = extractJRAEntryLinksForDate(html, date);
        diagnostics.push({
          step: "menu-list",
          cname: p.cname,
          htmlLength: html.length,
          raceLinks: links.length,
          ddeSamples: (html.match(/pw01dd[a-z]\d+\/[0-9A-Fa-f]+/gi) || []).slice(0, 3)
        });
        for (const l of links) out.push(l);
      } catch (error) {
        diagnostics.push({ step: "menu-list", cname: p.cname, error: String(error?.message || error) });
      }
    }
  } catch (error) {
    diagnostics.push({ step: "menu-top", error: String(error?.message || error) });
  }
  return { links: out, availableDates };
}

async function discoverJRAEntryRacesForDate(date = null, venueFilter = null) {
  if (date != null && !isValidDateString(date)) {
    throw new Error("date は YYYY-MM-DD 形式で指定してください");
  }

  const seedPages = [
    "https://www.jra.go.jp/keiba/thisweek/",
    "https://www.jra.go.jp/keiba/"
  ];
  const seeds = new Map();
  const diagnostics = [];

  // 最初の2ページだけを入口として確認する。
  for (const pageUrl of seedPages) {
    try {
      const html = await fetchJRAHtml(pageUrl);
      const links = extractJRAEntryLinks(html, pageUrl);
      diagnostics.push({ pageUrl, htmlLength: html.length, entryLinks: links.length });
      for (const link of links) seeds.set(link.cname, link);
    } catch (error) {
      diagnostics.push({ pageUrl, error: String(error?.message || error) });
    }
  }

  // 開催場を指定した場合は、その開催場のページだけをたどる（1回あたりの通信回数を減らす）。
  // 入口ページにその開催場のリンクがない場合のみ、他開催場のページ経由で探す。
  // 入口ページだけでは指定開催場の全レースが揃わない場合、出馬表メニュー経由で補う
  let menuInfo = null;
  if (date != null) {
    const have = [...seeds.values()].filter(r => isPwEntry(r.cname) && r.date === date && (!venueFilter || r.venueCode === venueFilter)).length;
    if (have < 12) {
      menuInfo = await discoverJRAEntryLinksViaMenu(date, diagnostics, venueFilter);
      for (const link of menuInfo.links) seeds.set(link.cname, link);
    }
  }

  const baseSeeds = dedupePreferPw([...seeds.values()]);
  const pwKeys = new Set(baseSeeds.filter(r => isPwEntry(r.cname)).map(entryKey));
  const strictVenue = !!venueFilter && baseSeeds.some(r => r.venueCode === venueFilter);
  const allSeeds = strictVenue ? baseSeeds.filter(r => r.venueCode === venueFilter) : baseSeeds;
  const sameDateSeeds = date == null
    ? []
    : allSeeds.filter(race => race.date === date);

  // 指定日が入口ページにない場合、無関係なページを最大45件たどる旧処理を避け、
  // まず最大8件だけを探索する。対象日が見つかったら、その日の出馬表を優先する。
  const discoveryLimit = 8;
  const queue = date == null
    ? [...allSeeds]
    : sameDateSeeds.length > 0
      ? [...sameDateSeeds]
      : allSeeds.slice(0, discoveryLimit);

  const visited = new Set();
  const queued = new Set(queue.map(race => race.cname));
  const matches = new Map();
  const visitedByVenue = new Map();
  const maxPages = 45;

  while (queue.length > 0 && visited.size < maxPages) {
    const race = queue.shift();
    if (!race || visited.has(race.cname)) continue;
    visited.add(race.cname);

    try {
      const html = await fetchJRAHtml(race.url);

      // 1開催場あたり最初の2ページだけ、指定日分のCNAMEを軽量抽出する。
      // 旧処理は探索全体の先頭4ページだけを調べたため、7-10Rや12Rなどが欠落することがあった。
      // 汎用リンク抽出の3回スキャンを避け、対象日だけを拾ってCPU負荷も抑える。
      const venueVisits = (visitedByVenue.get(race.venueCode) || 0) + 1;
      visitedByVenue.set(race.venueCode, venueVisits);
      const shouldDiscoverLinks = date == null
        ? visited.size <= 6
        : (venueVisits <= 2 || matches.size === 0);
      const links = shouldDiscoverLinks
        ? (date == null
            ? extractJRAEntryLinks(html, race.url)
            : extractJRAEntryLinksForDate(html, date))
        : [];

      if ((date == null || race.date === date) && (!venueFilter || race.venueCode === venueFilter)) {
        {
        const mk = `${race.date}-${race.venueCode}-${race.raceNo}`, prev = matches.get(mk);
        // すでにPC版を読めているレースは、スマホ版・アプリ版で上書きしない
        if (!(prev && isPwEntry(prev.cname) && !isPwEntry(race.cname))) {
          matches.set(mk, { ...race, entryInfo: extractJRAEntryInfo(html), htmlLength: html.length });
        }
      }
      }

      for (const link of links) {
        if (visited.has(link.cname) || queued.has(link.cname)) continue;
        if (!isPwEntry(link.cname) && pwKeys.has(entryKey(link))) continue;   // PC版があるレースの、スマホ版・アプリ版は取らない
        if (date != null && link.date !== date) continue;
        if (strictVenue && link.venueCode !== venueFilter) continue;
        if (queue.length >= maxPages) continue;
        queue.push(link);
        queued.add(link.cname);
      }
    } catch (error) {
      diagnostics.push({
        cname: race.cname,
        error: String(error?.message || error)
      });
      if ((date == null || race.date === date) && (!venueFilter || race.venueCode === venueFilter)) {
        matches.set(`${race.date}-${race.venueCode}-${race.raceNo}`, {
          ...race,
          entryInfo: { raceName: "", surface: "", distance: null, horses: [] },
          fetchError: String(error?.message || error)
        });
      }
    }
  }

  const result = [...matches.values()]
    .filter(race => (date == null || race.date === date) && (!venueFilter || race.venueCode === venueFilter))
    .sort((a, b) =>
      a.date.localeCompare(b.date) ||
      a.venueCode.localeCompare(b.venueCode) ||
      a.raceNo - b.raceNo
    );

  console.log("JRA出馬表リンク探索", {
    date,
    seedCount: seeds.size,
    sameDateSeedCount: sameDateSeeds.length,
    visitedCount: visited.size,
    raceCount: result.length,
    diagnostics: diagnostics.slice(0, 8)
  });

  if (result.length === 0 && menuInfo && menuInfo.availableDates.length && !menuInfo.availableDates.includes(date)) {
    throw new Error(
      `${date} はJRAの開催日ではありません。現在公開されている開催日：${menuInfo.availableDates.join("、")}`
    );
  }

  if (result.length === 0) {
    const searchNote = date != null && sameDateSeeds.length === 0
      ? ` 指定日のリンクが入口ページにないため、先頭${Math.min(discoveryLimit, allSeeds.length)}件だけ追加探索しました。`
      : "";
    throw new Error(
      `JRA公式ページから${date || "次回開催"}の出馬表リンクを発見できませんでした。` +
      `JRAの出馬表公開状況、または公式ページのリンク構造を確認してください。` +
      searchNote +
      ` (seed=${seeds.size}, visited=${visited.size})` +
      ` 診断=${JSON.stringify(diagnostics.slice(0, 6)).slice(0, 900)}`
    );
  }

  return result;
}

function getCellTextAny(row, classNames) {
  for (const className of classNames) {
    const value = getCellText(row, className);
    if (value) return value;
  }
  return "";
}

// JRA出馬表のHTMLは開催・端末向けページによってclass名が変わるため、
// class名が一致しない場合も馬リンクとセル順から必要情報を補完する。

function getEntryCells(row) {
  const cells = [];
  const re = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
  let m;
  while ((m = re.exec(String(row || ""))) !== null) {
    cells.push({ attrs: m[1] || "", html: m[2] || "", text: normalizeText(stripHtml(m[2] || "")) });
  }
  return cells;
}

function extractEntryHorseName(row) {
  const byClass = extractHorseName(row);
  if (byClass) return byClass;
  const anchors = String(row || "").match(/<a\b[^>]*href=["'][^"']*(?:accessU\.html|horse)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi) || [];
  for (const anchor of anchors) {
    const m = anchor.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
    const name = m ? normalizeText(stripHtml(m[1])) : "";
    if (name && !/^\d+$/.test(name)) return name;
  }
  return "";
}

/* 出馬表の騎手欄は「58.0kg 川田 将雅 (栗東)」のように重量・所属が混ざることがあるため、名前だけにする */

function cleanJockeyText(text) {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  t = t
    .replace(/\d{2}(?:\.\d)?\s*(?:kg|ｋｇ|Kg)/gi, " ")
    .replace(/(?:^|\s)\d{2}\.\d(?=\s|$)/g, " ")
    .replace(/[（(][^）)]{0,8}[）)]/g, " ")
    .replace(/(?:栗東|美浦|地方|外国|招待|ＪＲＡ|JRA)/g, " ")
    .replace(/[☆★▲△◇◆]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t;
}


/* 調教師欄は「栗東・杉山 晴紀」「(栗)杉山晴紀」のように所属が混ざることがあるため、名前だけにする */
function cleanTrainerText(text) {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  t = t
    .replace(/[（(][^）)]{0,6}[）)]/g, " ")
    .replace(/(?:栗東|美浦|地方|外国|招待|ＪＲＡ|JRA)\s*[・･]?/g, " ")
    .replace(/[・･]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t;
}

/* 入れ子の要素（p/div/span等）のclass名から読む */
function pickInner(row, names) {
  const re = new RegExp("<(p|div|span|a|li|dd|dt)\\b[^>]*class=[\"'][^\"']*\\b(?:" + names.join("|") + ")\\b[^\"']*[\"'][^>]*>([\\s\\S]*?)<\\/\\1>", "i");
  const m = String(row || "").match(re);
  return m ? normalizeText(stripHtml(m[2])) : "";
}
/* リンク先のURLで読む（騎手=accessK / 調教師=accessC） */
function pickAnchor(row, hrefPattern) {
  const re = new RegExp("<a\\b[^>]*href=[\"'][^\"']*(?:" + hrefPattern + ")[^\"']*[\"'][^>]*>([\\s\\S]*?)<\\/a>", "i");
  const m = String(row || "").match(re);
  return m ? normalizeText(stripHtml(m[1])) : "";
}
/* 表の見出し（騎手・調教師の列位置）。class名が合わないとき、列の並びから読むために使う */
function entryHeaderMap(headHtml) {
  const ths = [...String(headHtml || "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(m => normalizeText(stripHtml(m[1])));
  if (!ths.length) return null;
  const find = re => ths.findIndex(t => re.test(t));
  return { len: ths.length, jockey: find(/騎手/), trainer: find(/調教師|厩舎/), texts: ths.join("|") };
}
/* JRAの出馬表（馬柱）の「血統」欄は、ラベルなしで「父名／母名／(母の父名)」の3行が並ぶ。
   セルの中身を行ごとに分け、「名前・名前・(名前)」と続く並びを探す */
const PED_NAME = /^[^\s　（()）\d:：]{2,24}$/;
function pedigreeSegments(cellHtml) {
  return String(cellHtml || "")
    .split(/<br\s*\/?>|<\/(?:p|li|div|dd|dt|tr|span)>/i)
    .map(x => normalizeText(stripHtml(x)))
    .filter(Boolean);
}
function pedigreeFromCells(row) {
  for (const cell of getEntryCells(row)) {
    const segs = pedigreeSegments(cell.html);
    for (let i = 0; i + 2 < segs.length; i++) {
      const a = segs[i], b = segs[i + 1], c = segs[i + 2];
      const m = c.match(/^[（(]\s*([^\s　（()）\d:：]{2,24})\s*[）)]$/);
      if (m && PED_NAME.test(a) && PED_NAME.test(b)) return { sire: a, dam: b, damSire: m[1] };
    }
  }
  // 区切りが取れなかったとき：行の文章の中の「カタカナ名 カタカナ名 (カタカナ名)」
  const text = normalizeText(stripHtml(String(row || "")));
  const kana = "[\\u30A0-\\u30FFー・]{2,24}";
  const m = text.match(new RegExp("(" + kana + ")\\s+(" + kana + ")\\s*[（(]\\s*(" + kana + ")\\s*[）)]"));
  return m ? { sire: m[1], dam: m[2], damSire: m[3] } : null;
}
/* 血統：ラベル付き（父：…）→ 3行形式 → クラス名の順に読む。無ければ空文字 */
function extractPedigree(row) {
  const text = normalizeText(stripHtml(String(row || "")));
  const nameRe = "([^\\s　（()）\\d父母・:：]{2,20})";
  let damSire = "", sire = "", dam = "";
  let m = text.match(new RegExp("母の父[：:\\s]*" + nameRe));
  if (m) damSire = m[1];
  const t2 = text.replace(/母の父[：:\s]*[^\s　（()）\d]{0,20}/g, " ");
  m = t2.match(new RegExp("(?:^|[\\s　（(])父[：:\\s]*" + nameRe));
  if (m) sire = m[1];
  m = t2.match(new RegExp("(?:^|[\\s　（(])母[：:\\s]*" + nameRe));
  if (m) dam = m[1];
  if (!sire) { const pc = pedigreeFromCells(row); if (pc) { sire = pc.sire; dam = dam || pc.dam; damSire = damSire || pc.damSire; } }
  if (!sire) sire = pickInner(row, ["sire", "father", "chichi"]);
  if (!damSire) damSire = pickInner(row, ["damsire", "bms", "dam_sire"]);
  const clean = v => String(v || "").replace(/[\\s　]+/g, "").slice(0, 20);
  return { sire: clean(sire), dam: clean(dam), damSire: clean(damSire) };
}
function parseJRAEntryHorseRow(row, hdr) {
  const horseName = extractEntryHorseName(row);
  if (!horseName) return null;
  const cells = getEntryCells(row);
  const horseCellIdx = cells.findIndex(c => /accessU\.html/i.test(c.html) || /\b(?:horse|bamei)\b/i.test(c.attrs));
  // 馬番：class名 → 入れ子class → 馬名セルより前の数字セルのうち最後（枠→馬番→馬名の並び）
  let numberText = getCellTextAny(row, ["num", "umaban", "horse_num", "horseNumber", "HorseNum", "Umaban"]);
  if (!numberText) numberText = pickInner(row, ["umaban", "horse_num", "num"]);
  if (!numberText) {
    const lim = horseCellIdx > 0 ? horseCellIdx : Math.min(cells.length, 4);
    let last = "";
    for (const cell of cells.slice(0, lim)) {
      const value = String(cell.text || "").replace(/[^0-9]/g, "");
      const n = Number(value);
      if (value && Number.isInteger(n) && n >= 1 && n <= 18) last = String(n);
    }
    numberText = last;
  }
  const horseNumber = toNumberOrNull(String(numberText).replace(/[^0-9]/g, ""));
  if (horseNumber == null || horseNumber < 1 || horseNumber > 18) return null;
  const weightText = getCellTextAny(row, ["weight", "futan", "burden_weight"]) || pickInner(row, ["weight", "futan"]);
  // 騎手：class名 → セル属性 → 入れ子class → リンク先
  let jockey = getCellTextAny(row, ["jockey", "kisyu", "rider"]);
  if (!jockey) jockey = cells.find(c => /(?:jockey|kisyu|rider)/i.test(c.attrs))?.text || "";
  if (!jockey) jockey = pickInner(row, ["jockey", "kisyu", "rider"]);
  if (!jockey) jockey = pickAnchor(row, "accessK\\.html");
  if (!jockey && hdr && hdr.jockey >= 0 && cells.length === hdr.len) jockey = cells[hdr.jockey]?.text || "";
  const jockeyRaw = jockey;
  jockey = cleanJockeyText(jockey.replace(/^[☆★▲△\s]+/, "").trim());
  const ageText = getCellTextAny(row, ["age", "sex_age", "sexage"]) || pickInner(row, ["age", "sex_age"]);
  const ageMatch = ageText.match(/([牡牝セ騙])\s*(\d+)/);
  // 調教師：class名 → セル属性 → 入れ子class → リンク先 → 「(栗)名前」の形
  let trainer = getCellTextAny(row, ["trainer", "chokyo", "trainer_name"]);
  if (!trainer) trainer = cells.find(c => /(?:trainer|chokyo|kyusya|stable)/i.test(c.attrs))?.text || "";
  if (!trainer) trainer = pickInner(row, ["trainer", "chokyo", "kyusya"]);
  if (!trainer) trainer = pickAnchor(row, "accessC\\.html");
  if (!trainer) {
    const t = normalizeText(stripHtml(row)).match(/[（(](?:栗|美)[）)]\s*([^\s（()）\d]{1,6}(?:\s[^\s（()）\d]{1,6})?)/);
    trainer = t ? t[1] : "";
  }
  if (!trainer && hdr && hdr.trainer >= 0 && cells.length === hdr.len) trainer = cells[hdr.trainer]?.text || "";
  const trainerRaw = trainer;
  trainer = cleanTrainerText(trainer);
  if (trainer && jockey && trainer === jockey) trainer = "";
  const ped = extractPedigree(row);
  return {
    finishPosition: null,
    frame: extractFrameNumber(row),
    horseNumber,
    horseName,
    sex: ageMatch ? ageMatch[1] : "",
    age: ageMatch ? Number(ageMatch[2]) : null,
    weight: toNumberOrNull(weightText.replace(/[^\d.]/g, "")),
    jockey,
    jockeyRaw,
    trainer,
    trainerRaw,
    sire: ped.sire,
    dam: ped.dam,
    damSire: ped.damSire,
    time: "",
    estimatedLast3F: null,
    horseWeight: null,
    horseWeightChange: null,
    corner: [],
    popularity: null
  };
}

function findOddsCname(html) {
  const t = String(html || "").replace(/%2F/gi, "/");
  const m = t.match(/pw151ou[0-9A-Za-z]*\/[0-9A-Fa-f]{1,4}/i);
  return m ? m[0] : "";
}

/* レースのグレード表記（GI/GII/GIII）は画像のalt属性にあることが多く、stripHtmlで消えるため別に拾う */

function extractJRAGradeText(html) {
  const t = String(html || "");
  const m = t.match(/<img[^>]*alt=["']([^"']*(?:G\s*[1-3IⅠⅡⅢ]|Ｇ\s*[１-３ⅠⅡⅢ])[^"']*)["']/i);
  return m ? normalizeText(m[1]) : "";
}

/* 1着賞金（万円）。グレード判別の予備（G1は1億円以上など） */

function extractJRAPrize1(html) {
  const m = String(html || "").match(/<li><span class="cap">1着<\/span><span class="num">([\d,]+)<\/span>/);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

function extractJRAEntryInfo(html) {
  const result = {
    oddsCname: findOddsCname(html),
    oddsCnames: allOddsCnames(html),
    grade: extractJRAGradeText(html),
    prize1: extractJRAPrize1(html),
    raceName: extractRaceName(html),
    cls: ((String(html || "").match(/<div class="cell class">\s*([^<]*?)\s*<\/div>/) || [])[1] || "").trim(),
    surface: "",
    distance: null,
    weather: "",
    trackCondition: extractTrackCondition(html),
    horses: []
  };

  const course = extractCourseInfo(html);
  result.surface = course.surface;
  result.distance = course.distance;
  result.courseRaw = course.raw;
  const hdr = entryHeaderMap((String(html || "").match(/<thead[\s\S]*?<\/thead>/i) || [""])[0]);
  result.header = hdr ? hdr.texts : "";

  const tbodies = String(html || "").match(/<tbody[\s\S]*?<\/tbody>/gi) || [];
  for (const tbody of tbodies) {
    const rows = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    for (const row of rows) {
      const horse = parseJRAEntryHorseRow(row, hdr);
      if (horse && horse.horseNumber != null) result.horses.push(horse);
    }
  }

  // Some JRA page variants place the entries in a table without tbody.
  if (result.horses.length === 0) {
    const rows = String(html || "").match(/<tr[\s\S]*?<\/tr>/gi) || [];
    for (const row of rows) {
      const horse = parseJRAEntryHorseRow(row, hdr);
      if (horse && horse.horseNumber != null) result.horses.push(horse);
    }
  }

  const seen = new Set();
  let dup = 0;
  result.horses = result.horses.filter(horse => {
    if (seen.has(horse.horseNumber)) { dup++; return false; }
    seen.add(horse.horseNumber);
    return true;
  }).sort((a, b) => a.horseNumber - b.horseNumber);
  result.dupDropped = dup;
  result.nameRows = (String(html || "").match(/<tr[\s\S]*?<\/tr>/gi) || []).filter(r => extractEntryHorseName(r)).length;
  return result;
}

async function discoverJRAEntryVenuesForDate(date) {
  const seedPages = ["https://www.jra.go.jp/keiba/thisweek/", "https://www.jra.go.jp/keiba/"];
  const seeds = new Map();
  const diagnostics = [];
  for (const pageUrl of seedPages) {
    try {
      const html = await fetchJRAHtml(pageUrl);
      for (const link of extractJRAEntryLinks(html, pageUrl)) seeds.set(link.cname, link);
    } catch (error) {
      diagnostics.push({ pageUrl, error: String(error?.message || error) });
    }
  }
  const menuInfo = await discoverJRAEntryLinksViaMenu(date, diagnostics);
  for (const link of menuInfo.links) seeds.set(link.cname, link);
  let same = [...seeds.values()].filter(r => r.date === date);
  if (!same.length) {
    // 入口ページに指定日のリンクがない場合：開催場ごとに1ページだけ開いて指定日のリンクを探す
    const picked = [];
    const seen = new Set();
    for (const r of seeds.values()) {
      if (!seen.has(r.venueCode)) { seen.add(r.venueCode); picked.push(r); }
    }
    for (const r of picked.slice(0, 4)) {
      try {
        const html = await fetchJRAHtml(r.url);
        for (const link of extractJRAEntryLinksForDate(html, date)) same.push(link);
      } catch (error) {
        diagnostics.push({ cname: r.cname, error: String(error?.message || error) });
      }
    }
  }
  const venues = new Map();
  for (const r of same) {
    if (!venues.has(r.venueCode)) venues.set(r.venueCode, { venueCode: r.venueCode, venueName: r.venueName, seedCount: 0 });
    venues.get(r.venueCode).seedCount++;
  }
  return { venues: [...venues.values()].sort((a, b) => a.venueCode.localeCompare(b.venueCode)), availableDates: menuInfo.availableDates, diagnostics };
}

async function handleRaceCardsRaw(request) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date");

  if (!isValidDateString(date)) {
    return errorResponse("date=YYYY-MM-DD を指定してください。", 400);
  }

  try {
    if (url.searchParams.get("list") === "1") {
      const v = await discoverJRAEntryVenuesForDate(date);
      return json({ ok: true, source: "JRA", date, venues: v.venues, availableDates: v.availableDates, diagnostics: v.diagnostics });
    }
    const venueParam = url.searchParams.get("venue");
    const races = await discoverJRAEntryRacesForDate(date, venueParam || null);
    const cards = [];

    for (const race of races) {
      try {
        const parsed = race.entryInfo || { raceName: "", surface: "", distance: null, horses: [] };
        cards.push({
          date,
          venue: race.venue,
          venueName: race.venueName || race.venue,
          venueCode: race.venueCode,
          raceNumber: race.raceNumber ?? race.raceNo,
          raceName: parsed.raceName,
          className: parsed.cls || "",
          grade: parsed.grade || "",
          rowStats: { nameRows: parsed.nameRows ?? null, dupDropped: parsed.dupDropped ?? 0 },
          prize: parsed.prize1 ?? null,
          oddsCname: pickOddsForRace(parsed.oddsCnames, race, parsed.oddsCname),
          going: parsed.trackCondition || "",
          meetingDate: (String(race.cname || "").match(/^(?:pw|sw)01dd[de]01\d{2}(\d{8})/i) || [])[1] || "",
          entryKind: isPwEntry(race.cname) ? "pc" : "sp",   // pc=PC版（騎手・調教師・オッズへのリンクあり）／sp=スマホ・アプリ版（これらが無い）
          courseRaw: (!parsed.surface || !parsed.distance) ? (parsed.courseRaw || "") : "",
          surface: parsed.surface,
          distance: parsed.distance,
          horses: parsed.horses,
          horseCount: parsed.horses.length,
          error: race.fetchError || undefined,
          url: race.url
        });
      } catch (error) {
        cards.push({
          date,
          venue: race.venue,
          venueName: race.venueName || race.venue,
          venueCode: race.venueCode,
          raceNumber: race.raceNumber ?? race.raceNo,
          horses: [],
          horseCount: 0,
          error: String(error?.message || error),
          url: race.url
        });
      }
    }

    return json({
      ok: true,
      source: "JRA",
      date,
      raceCount: cards.length,
      races: cards,
      warning: cards.some(card => card.horseCount === 0)
        ? "一部レースの出馬表解析で馬を取得できませんでした。"
        : null
    });
  } catch (error) {
    return errorResponse(error?.message || error, 502);
  }
}



/* 取り込み品質：レースごとに「頭数」「馬番が1..Nで連続」「騎手・調教師を読めた数」を付ける */
function entryQuality(card) {
  const hs = Array.isArray(card.horses) ? card.horses : [];
  const nums = hs.map(h => Number(h.horseNumber)).filter(Number.isFinite).sort((a, b) => a - b);
  const maxNo = nums.length ? nums[nums.length - 1] : 0;
  const issues = [];
  if (hs.length < 5) issues.push("出走馬が" + hs.length + "頭しか読めていません");
  if (nums.length && maxNo > hs.length + 1 && hs.length < maxNo) issues.push("馬番が抜けています（最大" + maxNo + "番に対し" + hs.length + "頭）");
  const jk = hs.filter(h => String(h.jockey || "").trim().length >= 2).length;
  const tr = hs.filter(h => String(h.trainer || "").trim().length >= 2).length;
  if (hs.length && jk < hs.length) issues.push("騎手を読めない馬 " + (hs.length - jk) + "頭");
  if (hs.length && tr < hs.length) issues.push("調教師を読めない馬 " + (hs.length - tr) + "頭");
  if (!card.surface || !card.distance) issues.push("コース（芝ダ・距離）を読めていません");
  if (card.entryKind === "sp") issues.push("スマホ・アプリ版のページを読んでいます（騎手・調教師・オッズのリンクが無い版）");
  if (card.rowStats && card.rowStats.dupDropped) issues.push("馬番が重複して読めた馬 " + card.rowStats.dupDropped + "頭を除外（馬番の読み取りに問題）");
  return { horses: hs.length, jockeyFilled: jk, trainerFilled: tr, ok: issues.length === 0, issues };
}
async function handleRaceCards(request) {
  const res = await handleRaceCardsRaw(request);
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("list") === "1") return res;
    const data = await res.clone().json();
    if (Array.isArray(data.races)) {
      for (const r of data.races) r.quality = entryQuality(r);
      data.quality = {
        races: data.races.length,
        okRaces: data.races.filter(r => r.quality.ok).length,
        jockeyMissing: data.races.reduce((a, r) => a + (r.quality.horses - r.quality.jockeyFilled), 0),
        trainerMissing: data.races.reduce((a, r) => a + (r.quality.horses - r.quality.trainerFilled), 0)
      };
      return json(data);
    }
  } catch (e) { /* 品質情報が付けられなくても本体の結果は返す */ }
  return res;
}

function extractJRARefund(html,url){
  html=String(html||"");
  const i=html.indexOf('class="refund_unit');
  const area=i>=0?html.slice(i):"";
  const toN=s=>Number(String(s).replace(/[^\d.]/g,""));
  const pay={};let m;
  const lre=/<li class="(win|place|wakuren|umaren|umatan|wide|fuku3|tan3|sanrenpuku|sanrentan)">([\s\S]*?)<\/li>/g;
  while((m=lre.exec(area))){
    const lines=[],lr=/<div class="num">([^<]*)<\/div>\s*<div class="yen">([\d,]+)[\s\S]*?<div class="pop">(\d+)/g;let l;
    while((l=lr.exec(m[2])))lines.push({num:l[1].trim(),yen:toN(l[2]),pop:Number(l[3])});
    if(lines.length&&!pay[m[1]])pay[m[1]]=lines;
  }
  const cm=String(url||"").match(/CNAME=pw01sde10(\d{2})(\d{4})(\d{2})(\d{2})(\d{2})(\d{8})/);
  const raceId=cm?`${cm[2]}${cm[1]}${cm[3]}${cm[4]}${cm[5]}`:null;
  const toList=a=>(a||[]).map(x=>({number:Number(x.num),yen:x.yen,pop:x.pop}));
  return{raceId,date:cm?`${cm[6].slice(0,4)}-${cm[6].slice(4,6)}-${cm[6].slice(6,8)}`:null,
   venueCode:cm?cm[1]:null,raceNo:cm?Number(cm[5]):null,win:toList(pay.win),place:toList(pay.place)};
}

function parseMeetingDate(cname) {
  const m = String(cname || "").match(/(\d{8})\/[0-9A-Za-z]{1,4}$/);
  if (!m) return null;
  const d = m[1];
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  return /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(iso) ? iso : null;
}

async function handleJraDays(request) {
  const url = new URL(request.url);
  const month = url.searchParams.get("month") || "";
  const mm = month.match(/^(\d{4})-(\d{2})$/);
  if (!mm) return errorResponse("month=YYYY-MM を指定してください。", 400);
  try {
    const srl = await discoverJRAMeetingPages(Number(mm[1]), Number(mm[2]));
    const days = [...new Set(srl.map(parseMeetingDate).filter(d => d && d.startsWith(month)))].sort();
    return json({
      ok: true, month, days, meetingPages: srl.length,
      unparsed: srl.filter(c => !parseMeetingDate(c)).length,
      sample: srl.slice(0, 3)
    });
  } catch (error) {
    return errorResponse(error?.message || error, 502);
  }
}

async function handleJraDay(request) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date");
  if (!isValidDateString(date)) return errorResponse("date=YYYY-MM-DD を指定してください。", 400);
  try {
    const [y, m] = date.split("-").map(Number);
    const srl = await discoverJRAMeetingPages(y, m);
    let target = srl.filter(c => parseMeetingDate(c) === date);
    // 日付を読めない形式のときだけ、月内の全ページを調べる
    if (!target.length && srl.some(c => !parseMeetingDate(c))) target = srl;
    const found = new Map();
    const failed = [];
    for (const meeting of target) {
      try {
        const html = await fetchJRAHtmlPost("/JRADB/accessS.html", meeting);
        if (!html || html.length < 500) continue;
        for (const cname of extractJRAInternalCnames(html, "pw01sde")) {
          const race = parseJRACname(`${JRA_BASE}/JRADB/accessS.html?CNAME=${encodeURIComponent(cname)}`);
          if (!race || race.date !== date || !HISTORY_VENUES[race.venueCode]) continue;
          if (race.raceNo < 1 || race.raceNo > 12) continue;
          const key = `${race.venueCode}-${race.raceNo}`;
          if (!found.has(key)) {
            found.set(key, { date, venueCode: race.venueCode, venueName: HISTORY_VENUES[race.venueCode], raceNo: race.raceNo, cname });
          }
        }
      } catch (error) {
        failed.push({ meeting, reason: String(error?.message || error) });
      }
    }
    const races = [...found.values()].sort((a, b) => a.venueCode.localeCompare(b.venueCode) || a.raceNo - b.raceNo);
    return json({ ok: true, date, pages: target.length, count: races.length, races, failed });
  } catch (error) {
    return errorResponse(error?.message || error, 502);
  }
}

async function handleJraResults(request) {
  const url = new URL(request.url);
  const list = String(url.searchParams.get("cnames") || "").split(",").map(x => x.trim()).filter(Boolean);
  if (!list.length) return errorResponse("cnames=… を指定してください。", 400);
  if (list.length > 8) return errorResponse("cnames は最大8件までです。", 400);
  const rows = [];
  const payouts = [];
  const failed = [];
  for (const cname of list) {
    try {
      if (!/^pw01sde\d{4}\d{8}\d{2}\d{8}\/[0-9A-Za-z]{1,4}$/.test(cname)) throw new Error("CNAMEの形式が正しくありません");
      const pageUrl = `${JRA_BASE}/JRADB/accessS.html?CNAME=${encodeURIComponent(cname)}`;
      const race = parseJRACname(pageUrl);
      if (!race) throw new Error("CNAMEを解析できません");
      const html = await fetchJRAHtml(pageUrl);
      const parsed = extractJRAResultInfo(html);
      if (!parsed || !Array.isArray(parsed.horses) || !parsed.horses.length) throw new Error("結果が0頭");
      const result = {
        date: race.date, venue: HISTORY_VENUES[race.venueCode], venueCode: race.venueCode,
        raceNumber: race.raceNo, raceName: parsed.raceName, surface: parsed.surface, distance: parsed.distance,
        weather: parsed.weather, trackCondition: parsed.trackCondition, horses: parsed.horses
      };
      for (const r of raceResultToRows(result)) {
        rows.push({
          date: r.date, raceId: r.raceId, venueCode: r.venueCode, raceNumber: r.raceNumber,
          surface: r.surface, distance: r.distance, finish: r.finish, number: r.number,
          horse: r.horse, age: r.age, jockey: r.jockey, pop: r.popularity ?? null,
          trainer: r.trainer || "", sex: r.sex || "", weight: r.weight ?? null,
          horseWeight: r.horseWeight ?? null, last3F: r.estimatedLast3F ?? null,
          going: r.going || "", raceName: r.raceName || "", frame: r.frame ?? null,
          corner: Array.isArray(r.corner) ? r.corner : []
        });
      }
      const clsText = ((String(html).match(/<div class="cell class">\s*([^<]*?)\s*<\/div>/) || [])[1] || "").trim();
      const prizeM = String(html).match(/<li><span class="cap">1着<\/span><span class="num">([\d,]+)<\/span>/);
      const prize1 = prizeM ? Number(prizeM[1].replace(/,/g, "")) : null;
      const gradeText = extractJRAGradeText(html);
      for (const row of rows) { if (row.raceId === makeRaceId(race.date, race.venueCode, race.raceNo)) { row.cls = clsText; row.prize = prize1; row.grade = gradeText; } }
      {
        let lap = extractJRALap(html);
        const dist = Number(parsed.distance) || 0;
        if (lap && dist && Math.abs(lap.length - Math.round(dist / 200)) > 1) lap = null;
        const rid = makeRaceId(race.date, race.venueCode, race.raceNo);
        const win = rows.find(x => x.raceId === rid && x.finish === 1);
        if (win && lap) win.lap = lap;
      }
      const refund = extractJRARefund(html, pageUrl);
      if (refund.place.length) {
        payouts.push({
          raceId: makeRaceId(race.date, race.venueCode, race.raceNo), date: race.date,
          venueCode: race.venueCode, raceNo: race.raceNo, win: refund.win, place: refund.place
        });
      }
    } catch (error) {
      failed.push({ cname, reason: String(error?.message || error) });
    }
  }
  return json({ ok: true, count: rows.length, rows, payouts, failed });
}

/* ---- オッズ（JRAのオッズ画面の構造は実物未確認のため、複数の読み方と診断つき） ---- */

function parseJraOddsHtmlTan(html) {
  const text = String(html || "");
  // 読み方A：class名に num / odds_tan を使う形
  const a = {};
  for (const row of text.split(/<tr[\s>]/i).slice(1)) {
    const num = row.match(/<td[^>]*class="[^"]*\bnum\b[^"]*"[^>]*>\s*(\d{1,2})\s*<\/td>/i);
    if (!num) continue;
    const o = row.match(/class="[^"]*odds_tan[^"]*"[^>]*>\s*(?:<[^>]+>\s*)*([\d,]+\.\d)/i);
    if (o) a[Number(num[1])] = Number(o[1].replace(/,/g, ""));
  }
  // 読み方B：表のセルを順に見て、「馬番の次が馬名、その後ろの最初の小数が単勝」
  const b = {};
  for (const row of text.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
    if (cells.length < 3) continue;
    const ni = cells.findIndex(c => /[\u3040-\u30ff\u4e00-\u9fff]/.test(c) && !/^\d/.test(c));
    const ki = oddsNumIdx(cells, ni);
    if (ki < 0) continue;
    const o = cells.slice(ni + 1).find(c => /^[\d,]+\.\d$/.test(c));
    if (o) b[Number(cells[ki])] = Number(o.replace(/,/g, ""));
  }
  const ca = Object.keys(a).length, cb = Object.keys(b).length;
  return cb > ca ? { odds: b, method: "cells" } : { odds: a, method: "class" };
}


/* 複勝オッズ（下限〜上限）。読み方が複数あるため、2通り試して多く読めた方を採用 */
/* 馬番のセル：馬名セルの直前から最大3つ手前までで、1〜18の数字だけのセルを探す（間に別のセルが挟まる版に対応） */
function oddsNumIdx(cells, ni) {
  if (ni < 1) return -1;
  for (let k = ni - 1; k >= Math.max(0, ni - 3); k--) {
    if (/^\d{1,2}$/.test(cells[k]) && Number(cells[k]) >= 1 && Number(cells[k]) <= 18) return k;
  }
  return -1;
}
/* オッズが読めなかったとき、ページに書かれている「発売前」などの文言を拾って、理由に付ける */
function oddsStatusHint(html) {
  const text = String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const m = text.match(/.{0,18}(?:発売前|発売開始前|発売終了|締切|締め切|データがありません|ありません).{0,22}/);
  return m ? "／" + m[0].trim() : "";
}
/* 出馬表ページにある単勝・複勝オッズへのリンクを全部拾い、このレース（開催場・R番号・日付）のものを選ぶ。
   他のレースのリンクを誤って使わない */
function allOddsCnames(html) {
  return [...new Set(String(html || "").replace(/%2F/gi, "/").match(/pw151ou[0-9A-Za-z]*\/[0-9A-Fa-f]{1,4}/gi) || [])];
}
function pickOddsForRace(list, race, fallback) {
  const cs = Array.isArray(list) ? list : [];
  const date = String(race?.date || "").replace(/-/g, ""), v = String(race?.venueCode || "").padStart(2, "0"), n = Number(race?.raceNo);
  for (const c of cs) {
    const m = c.match(/^pw151ou\d{2}(\d{2})\d{8}(\d{2})(\d{8})\//i);
    if (m && m[1] === v && Number(m[2]) === n && m[3] === date) return c;
  }
  const parsedOther = cs.filter(c => /^pw151ou\d{2}\d{2}\d{8}\d{2}\d{8}\//i.test(c));
  if (parsedOther.length) return "";          // 形式が分かるのに、このレースのものが無い＝別のレースのリンクだけ。使わない
  return cs.length === 1 ? cs[0] : (fallback || "");
}
function parseJraPlaceOdds(html) {
  const text = String(html || "");
  const num = x => Number(String(x).replace(/,/g, ""));
  const a = {};
  for (const row of text.split(/<tr[\s>]/i).slice(1)) {
    const n = row.match(/<td[^>]*class="[^"]*\bnum\b[^"]*"[^>]*>\s*(\d{1,2})\s*<\/td>/i);
    const f = row.match(/class="[^"]*odds_fuku[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    if (!n || !f) continue;
    const v = (f[1].replace(/<[^>]+>/g, " ").match(/[\d,]+\.\d/g) || []).map(num);
    if (v.length >= 2 && v[0] >= 1 && v[1] >= v[0]) a[Number(n[1])] = [v[0], v[1]];
  }
  const b = {};
  for (const row of text.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
    if (cells.length < 4) continue;
    const ni = cells.findIndex(c => /[\u3040-\u30ff\u4e00-\u9fff]/.test(c) && !/^\d/.test(c));
    const ki = oddsNumIdx(cells, ni);
    if (ki < 0) continue;
    const rest = cells.slice(ni + 1);
    const ti = rest.findIndex(c => /^[\d,]+\.\d$/.test(c));
    if (ti < 0) continue;
    const tail = rest.slice(ti + 1).join(" ");
    const v = (tail.match(/[\d,]+\.\d/g) || []).map(num);
    if (v.length >= 2 && v[0] >= 1 && v[1] >= v[0]) b[Number(cells[ki])] = [v[0], v[1]];
  }
  return Object.keys(b).length > Object.keys(a).length ? b : a;
}
function parseJraOddsHtml(html) {
  const r = parseJraOddsHtmlTan(html);
  r.place = parseJraPlaceOdds(html);
  return r;
}

function oddsSnippet(html) {
  const t = String(html || "");
  const i = t.search(/<table/i);
  return t.slice(Math.max(0, i), Math.max(0, i) + 700).replace(/\s+/g, " ");
}

async function fetchOddsPage(cname) {
  let html = "";
  try { html = await fetchJRAHtmlPost("/JRADB/accessO.html", cname); } catch (e) { html = ""; }
  if (!html || html.length < 500) {
    html = await fetchJRAHtml(`${JRA_BASE}/JRADB/accessO.html?CNAME=${encodeURIComponent(cname)}`);
  }
  return html;
}


/* 指定日・開催場の、単勝・複勝オッズ画面へのリンク（レース番号つき）だけを返す軽い処理 */
async function handleJraOddsLinks(request) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date");
  const venue = String(url.searchParams.get("venue") || "").padStart(2, "0");
  if (!isValidDateString(date) || !/^\d{2}$/.test(venue)) return errorResponse("date=YYYY-MM-DD&venue=05 を指定してください。", 400);
  const compact = date.replace(/-/g, "");
  const re = /pw15[0-9a-z]{3}\d{2}[0-9A-Za-z]*\/[0-9A-Fa-f]{1,4}/gi;
  const collect = html => [...new Set(String(html || "").replace(/%2F/gi, "/").match(re) || [])];
  const vOf = c => ((String(c).match(/^pw15[0-9a-z]{3}\d{2}(\d{2})/i) || [])[1] || "");
  const kindsOf = cs => [...new Set(cs.map(c => c.slice(0, 9)))].slice(0, 10);
  const links = new Map();
  const diag = [];
  const take = cs => {
    for (const c of cs) {
      const m = c.match(/^pw151ou\d{2}(\d{2})\d{8}(\d{2})(\d{8})\//i);
      if (m && m[1] === venue && m[3] === compact) links.set(Number(m[2]), c);
    }
  };
  try {
    const top = await fetchJRAHtmlPost("/JRADB/accessO.html", "pw15oli00/6D");
    const topC = collect(top);
    take(topC);
    const isMenu = c => /^pw15o[a-z]{2}/i.test(c) && c.includes(compact) && vOf(c) === venue;
    const menus = topC.filter(isMenu);
    diag.push({ step: "top", htmlLength: top.length, cnames: topC.length, kinds: kindsOf(topC), menus: menus.length, sample: topC.slice(0, 6) });
    const seen = new Set();
    let frontier = menus.slice(0, 3), fetched = 0;
    for (let depth = 0; depth < 2 && frontier.length && fetched < 7; depth++) {
      const next = [];
      for (const c of frontier) {
        if (seen.has(c) || fetched >= 7) continue;
        seen.add(c); fetched++;
        try {
          const html = await fetchJRAHtmlPost("/JRADB/accessO.html", c);
          const cs = collect(html);
          take(cs);
          for (const x of cs) if (isMenu(x) && !seen.has(x)) next.push(x);
          diag.push({ step: "menu" + (depth + 1), cname: c, htmlLength: html.length, cnames: cs.length, kinds: kindsOf(cs), races: [...links.keys()].length, sample: cs.filter(x => !/^pw15o[a-z]{2}/i.test(x)).slice(0, 6) });
        } catch (error) {
          diag.push({ step: "menu" + (depth + 1), cname: c, error: String(error?.message || error) });
        }
      }
      frontier = next.slice(0, 4);
    }
    return json({ ok: true, date, venue, count: links.size, links: [...links.entries()].sort((a, b) => a[0] - b[0]).map(([raceNo, cname]) => ({ raceNo, cname })), diag });
  } catch (error) {
    return errorResponse(error?.message || error, 500);
  }
}

async function handleJraOdds(request) {
  const url = new URL(request.url);
  // 方式1：出馬表から拾ったオッズ画面のCNAMEを直接読む（最も確実）
  const direct = String(url.searchParams.get("cnames") || "").split(",").map(x => x.trim()).filter(Boolean);
  if (direct.length) {
    if (direct.length > 8) return errorResponse("cnames は最大8件までです。", 400);
    const items = [], failed = [];
    let sample = "";
    for (const c of direct) {
      try {
        if (!/^pw151ou[0-9A-Za-z]*\/[0-9A-Fa-f]{1,4}$/i.test(c)) throw new Error("CNAMEの形式が正しくありません");
        const html = await fetchOddsPage(c);
        const p = parseJraOddsHtml(html);
        const n = Object.keys(p.odds).length;
        if (n < 4) { if (!sample) sample = oddsSnippet(html); throw new Error(`オッズを読み取れません（${n}頭／${html.length}字${oddsStatusHint(html)}）`); }
        items.push({ cname: c, odds: p.odds, place: p.place || {}, count: n, method: p.method, placeCount: Object.keys(p.place || {}).length });
      } catch (error) {
        failed.push({ cname: c, reason: String(error?.message || error) });
      }
    }
    return json({ ok: true, count: items.length, items, failed, sample });
  }
  // 方式2：オッズ画面のメニューからたどる（出馬表にリンクがないとき）
  const date = url.searchParams.get("date");
  const venueFilter = url.searchParams.get("venue");
  if (!isValidDateString(date)) return errorResponse("date=YYYY-MM-DD または cnames=… を指定してください。", 400);
  const compact = date.replace(/-/g, "");
  const diag = [];
  const cnameRe = /pw15[0-9a-z]{3}\d{2}[0-9A-Za-z]*\/[0-9A-Fa-f]{1,4}/gi;
  const collect = html => [...new Set(String(html || "").replace(/%2F/gi, "/").match(cnameRe) || [])];
  try {
    const top = await fetchJRAHtmlPost("/JRADB/accessO.html", "pw15oli00/6D");
    const topC = collect(top);
    diag.push({ step: "odds-top", htmlLength: top.length, cnames: topC.length, kinds: [...new Set(topC.map(c => c.slice(0, 9)))].slice(0, 8), sample: topC.slice(0, 5) });
    const raceLevel = new Map();
    const seen = new Set();
    const addRace = c => { if (/^pw151ou/i.test(c)) raceLevel.set(c, true); };
    topC.forEach(addRace);
    // 最大3階層まで、指定日を含むページをたどる
    const vOf = c => ((String(c).match(/^pw15[0-9a-z]{3}\d{2}(\d{2})/i) || [])[1] || "");
    const vf0 = venueFilter ? String(venueFilter).padStart(2, "0") : "";
    const isMenu = c => /^pw15o[a-z]{2}/i.test(c) && c.includes(compact) && (!vf0 || vOf(c) === vf0);
    let frontier = topC.filter(isMenu);
    let fetched = 0;
    for (let depth = 0; depth < 3 && frontier.length && fetched < 16; depth++) {
      const next = [];
      for (const c of frontier) {
        if (seen.has(c) || fetched >= 16) continue;
        seen.add(c); fetched++;
        try {
          const html = await fetchJRAHtmlPost("/JRADB/accessO.html", c);
          const cs = collect(html);
          cs.forEach(addRace);
          for (const x of cs) if (isMenu(x) && !seen.has(x)) next.push(x);
          diag.push({ step: "odds-level" + (depth + 1), cname: c, htmlLength: html.length, found: cs.length, raceLevel: cs.filter(x => /^pw151ou/i.test(x)).length });
        } catch (error) {
          diag.push({ step: "odds-level" + (depth + 1), cname: c, error: String(error?.message || error) });
        }
      }
      frontier = next;
    }
    const targetsAll = [...raceLevel.keys()].filter(c => c.includes(compact));
    const vf = venueFilter ? String(venueFilter).padStart(2, "0") : "";
    const targets = vf ? targetsAll.filter(c => { const mm = c.match(/^pw151ou\d{2}(\d{2})/i); return mm && mm[1] === vf; }) : targetsAll;
    const races = [];
    for (const c of targets.slice(0, 18)) {
      try {
        const html = await fetchOddsPage(c);
        const p = parseJraOddsHtml(html);
        const m = c.match(/^pw151ou\d{2}(\d{2})\d{8}(\d{2})\d{8}/i);
        const venueCode = m ? m[1] : null, raceNo = m ? Number(m[2]) : null;
        const n = Object.keys(p.odds).length;
        diag.push({ step: "odds-race", cname: c, venueCode, raceNo, horses: n, method: p.method, htmlLength: html.length });
        if (n >= 4 && venueCode && raceNo && (!venueFilter || venueCode === String(venueFilter))) races.push({ venueCode, raceNo, odds: p.odds, place: p.place || {} });
      } catch (error) {
        diag.push({ step: "odds-race", cname: c, error: String(error?.message || error) });
      }
    }
    return json({ ok: true, date, count: races.length, targets: targets.length, targetsAll: targetsAll.length, races, diagnostics: diag.slice(0, 60), foundRaceNos: targets.map(c => { const m = c.match(/^pw151ou\d{2}\d{2}\d{8}(\d{2})/i); return m ? Number(m[1]) : null; }).filter(Boolean).sort((a, b) => a - b), noParse: diag.filter(x => x.step === "odds-race" && (x.error || x.horses < 4)).map(x => x.raceNo || x.cname) });
  } catch (error) {
    return json({ ok: false, error: String(error?.message || error), diagnostics: diag }, 502);
  }
}


/* =========================================================
 * 自動バックアップ（Cloudflare KV）
 *   GET/PUT  /backup/manifest        バックアップの一覧（どのチャンクがいつ保存されたか）
 *   GET/PUT/DELETE /backup/chunk?name=…   データ本体（gzip済み、グループごと）
 * パスフレーズのSHA-256（64桁）を x-backup-id ヘッダで受け取り、その値ごとに保存先を分ける。
 * KV の binding 名は BACKUP（wrangler.jsonc の kv_namespaces）。
 * ======================================================= */

const BACKUP_NAME_RE = /^(csv-(?:0|20\d\d)|live-20\d\d-(?:0[1-9]|1[0-2])|pay-20\d\d-(?:0[1-9]|1[0-2])|meta)$/;

const BACKUP_MAX_BYTES = 20 * 1024 * 1024;

function backupHeaders(extra) {
  return Object.assign({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,PUT,DELETE,HEAD,OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-store"
  }, extra || {});
}

async function handleBackup(request, env, pathname) {
  const method = request.method.toUpperCase();
  const jsonHeaders = backupHeaders({ "Content-Type": "application/json; charset=UTF-8" });
  const fail = (message, status) => new Response(JSON.stringify({ ok: false, error: message }), { status, headers: jsonHeaders });
  if (!env || !env.BACKUP) {
    return fail("バックアップ用のKV（BACKUP）が設定されていません。wrangler.jsonc の kv_namespaces を確認してください。", 501);
  }
  const id = request.headers.get("x-backup-id") || "";
  if (!/^[0-9a-f]{64}$/.test(id)) return fail("認証情報が正しくありません。", 401);
  const url = new URL(request.url);

  if (pathname === "/backup/manifest") {
    if (method === "GET") {
      const v = await env.BACKUP.get(`${id}:m`, "text");
      return new Response(v || JSON.stringify({ ok: true, exists: false }), { headers: jsonHeaders });
    }
    if (method === "PUT") {
      const text = await request.text();
      if (text.length > 300000) return fail("manifest が大きすぎます。", 413);
      let obj;
      try { obj = JSON.parse(text); } catch (e) { return fail("JSON が正しくありません。", 400); }
      obj.ok = true; obj.exists = true;
      await env.BACKUP.put(`${id}:m`, JSON.stringify(obj));
      return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
    }
    return fail("未対応のメソッドです。", 405);
  }

  if (pathname === "/backup/chunk") {
    const name = url.searchParams.get("name") || "";
    if (!BACKUP_NAME_RE.test(name)) return fail("チャンク名が正しくありません。", 400);
    const key = `${id}:c:${name}`;
    if (method === "GET") {
      const buf = await env.BACKUP.get(key, "arrayBuffer");
      if (!buf) return fail("チャンクがありません。", 404);
      return new Response(buf, { headers: backupHeaders({ "Content-Type": "application/octet-stream" }) });
    }
    if (method === "PUT") {
      const len = Number(request.headers.get("content-length")) || 0;
      if (len > BACKUP_MAX_BYTES) return fail("データが大きすぎます（1チャンク20MBまで）。", 413);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > BACKUP_MAX_BYTES) return fail("データが大きすぎます（1チャンク20MBまで）。", 413);
      await env.BACKUP.put(key, buf);
      return new Response(JSON.stringify({ ok: true, bytes: buf.byteLength }), { headers: jsonHeaders });
    }
    if (method === "DELETE") {
      await env.BACKUP.delete(key);
      return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
    }
    return fail("未対応のメソッドです。", 405);
  }
  return fail("見つかりません。", 404);
}


/* =========================================================
 * アプリ化（ホーム画面に追加）用：manifest とアイコン
 * ======================================================= */

const APP_ICONS = {
  "180": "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",
  "192": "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",
  "512": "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"
};

function iconResponse(size) {
  const bin = Uint8Array.from(atob(APP_ICONS[size]), c => c.charCodeAt(0));
  return new Response(bin, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
}

function manifestResponse() {
  const manifest = {
    name: "穴馬好走ツール", short_name: "穴馬AI", start_url: "/", scope: "/", display: "standalone",
    background_color: "#101828", theme_color: "#101828", lang: "ja",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" }
    ]
  };
  return new Response(JSON.stringify(manifest), { headers: { "Content-Type": "application/manifest+json; charset=UTF-8", "Cache-Control": "public, max-age=3600" } });
}


/* =========================================================
 * 診断：出馬表ページの中身を確認する（開催場ごとにページの形が違うときの原因調べ用）
 *   /debug-entry?date=YYYY-MM-DD&venue=08&race=1
 * ======================================================= */

async function handleDebugEntry(request) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date");
  const venue = url.searchParams.get("venue");
  const raceNo = Number(url.searchParams.get("race") || 1);
  if (!isValidDateString(date) || !venue) return errorResponse("date=YYYY-MM-DD&venue=08&race=1 を指定してください。", 400);
  try {
    const races = await discoverJRAEntryRacesForDate(date, venue);
    const r = races.find(x => Number(x.raceNo) === raceNo) || races[0];
    if (!r) return json({ ok: true, date, venue, found: 0, note: "この開催場のレースを見つけられませんでした" });
    const html = await fetchJRAHtml(r.url);
    const text = normalizeText(stripHtml(html)).normalize("NFKC");
    const parsed = extractJRAEntryInfo(html);
    const kinds = {};
    for (const m of String(html).replace(/%2F/gi, "/").matchAll(/pw[0-9a-z]{4,}\d*\/[0-9A-Fa-f]{1,4}/gi)) {
      const k = m[0].slice(0, 9).toLowerCase();
      kinds[k] = (kinds[k] || 0) + 1;
    }
    const horseRows = (String(html).match(/<tr[\s\S]*?<\/tr>/gi) || []).filter(t => /accessU\.html/i.test(t) || /horse|馬名|umaban|waku/i.test(t));
    const sampleRows = horseRows.slice(0, 2).map(t => t.replace(/\s+/g, " ").slice(0, 2200));
    const rowSummary = horseRows.slice(0, 24).map(t => { const h = parseJRAEntryHorseRow(t); return h ? h.horseNumber + "|" + h.horseName + "|J:" + (h.jockey || "-") + "|T:" + (h.trainer || "-") + "|S:" + (h.sire || "-") + "|MS:" + (h.damSire || "-") : "×解析不可:" + (extractEntryHorseName(t) || "名前なし") + "|" + t.replace(/\s+/g, " ").slice(0, 160); });
    const firstHorseRow = (String(html).match(/<tr[\s\S]*?<\/tr>/gi) || []).find(t => /horse|馬名|umaban|waku/i.test(t)) || "";
    return json({
      ok: true, date, venueCode: venue, raceNo: r.raceNo, pageUrl: r.url, htmlLength: String(html).length,
      textHead: text.slice(0, 400),
      courseNear: (() => { const i = text.search(/コース/); return i >= 0 ? text.slice(i, i + 100) : "（「コース」の文字がありません）"; })(),
      meterNear: (() => { const m = text.match(/.{0,30}(?:メートル|\d\s*m\b).{0,30}/); return m ? m[0] : "（距離の文字がありません）"; })(),
      parsed: { raceName: parsed.raceName, cls: parsed.cls, surface: parsed.surface, distance: parsed.distance, horses: parsed.horses.length, oddsCname: parsed.oddsCname, firstJockey: parsed.horses[0] ? parsed.horses[0].jockey : "" },
      cnameKinds: kinds,
      hasOddsWord: /オッズ/.test(text),
      tableCount: (String(html).match(/<table/gi) || []).length,
      firstHorseRow: firstHorseRow.replace(/\s+/g, " ").slice(0, 300),
      rowStats: { nameRows: parsed.nameRows, dupDropped: parsed.dupDropped, horses: parsed.horses.length },
      header: parsed.header || "",
      theadText: ((String(html).match(/<thead[\s\S]*?<\/thead>/i) || [""])[0]).replace(/\s+/g, " ").slice(0, 700),
      rowSummary,
      pedigreeCells: horseRows.slice(0, 2).map(t => getEntryCells(t).map(c => pedigreeSegments(c.html).slice(0, 6)).filter(a => a.length >= 2)),
      sampleRows
    });
  } catch (error) {
    return errorResponse(error?.message || error, 502);
  }
}

/* =========================================================
 * メインWorker
 * ======================================================= */

/* ---- 画面（ビルド時に埋め込み） ---- */
const APP_HTML_BASE64 = "PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9ImphIj48aGVhZD48bWV0YSBjaGFyc2V0PSJ1dGYtOCI+CjxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsaW5pdGlhbC1zY2FsZT0xLHZpZXdwb3J0LWZpdD1jb3ZlciI+CjxsaW5rIHJlbD0ibWFuaWZlc3QiIGhyZWY9Ii9tYW5pZmVzdC53ZWJtYW5pZmVzdCI+CjxsaW5rIHJlbD0iYXBwbGUtdG91Y2gtaWNvbiIgaHJlZj0iL2ljb24tMTgwLnBuZyI+CjxtZXRhIG5hbWU9ImFwcGxlLW1vYmlsZS13ZWItYXBwLWNhcGFibGUiIGNvbnRlbnQ9InllcyI+CjxtZXRhIG5hbWU9Im1vYmlsZS13ZWItYXBwLWNhcGFibGUiIGNvbnRlbnQ9InllcyI+CjxtZXRhIG5hbWU9ImFwcGxlLW1vYmlsZS13ZWItYXBwLXRpdGxlIiBjb250ZW50PSLnq7bppqxBSSI+CjxtZXRhIG5hbWU9ImFwcGxlLW1vYmlsZS13ZWItYXBwLXN0YXR1cy1iYXItc3R5bGUiIGNvbnRlbnQ9ImJsYWNrLXRyYW5zbHVjZW50Ij4KPG1ldGEgbmFtZT0idGhlbWUtY29sb3IiIGNvbnRlbnQ9IiMxMDE4MjgiPgo8dGl0bGU+56u26aasQUk8L3RpdGxlPgo8c3R5bGU+Cjpyb290ey0tYmc6I2YzZjVmNzstLWNhcmQ6I2ZmZjstLXR4OiMxNzIwMmE7LS1zdWI6IzVkNjg3NTstLWxuOiNlNWU3ZWI7LS1oZDojMTAxODI4Oy0tcHI6IzE2NjdkOTstLW9rOiMxMzczMzM7LS13bjojYzI2YTAwOy0tbmc6I2I0MjMxOH0KQG1lZGlhKHByZWZlcnMtY29sb3Itc2NoZW1lOmRhcmspezpyb290ey0tYmc6IzBmMTQxYTstLWNhcmQ6IzFhMjEyOTstLXR4OiNlOGVjZjE7LS1zdWI6IzlhYTZiMjstLWxuOiMyYjM0M2U7LS1oZDojMDUwODBjOy0tcHI6IzRiOGVmMDstLW9rOiM1YWMxN2E7LS13bjojZjBhNjRhOy0tbmc6I2ZmOGE4MH19Cip7Ym94LXNpemluZzpib3JkZXItYm94fQpib2R5e21hcmdpbjowO2JhY2tncm91bmQ6dmFyKC0tYmcpO2NvbG9yOnZhcigtLXR4KTtmb250LWZhbWlseTotYXBwbGUtc3lzdGVtLEJsaW5rTWFjU3lzdGVtRm9udCwiU2Vnb2UgVUkiLHNhbnMtc2VyaWY7cGFkZGluZy1ib3R0b206ZW52KHNhZmUtYXJlYS1pbnNldC1ib3R0b20sMCl9CmhlYWRlcntiYWNrZ3JvdW5kOnZhcigtLWhkKTtjb2xvcjojZmZmO3BhZGRpbmc6Y2FsYygxMnB4ICsgZW52KHNhZmUtYXJlYS1pbnNldC10b3AsMCkpIDE2cHggMTJweDtmb250LXdlaWdodDo3MDA7Zm9udC1zaXplOjE4cHh9Cm1haW57bWF4LXdpZHRoOjkyMHB4O21hcmdpbjphdXRvO3BhZGRpbmc6MTBweH0Kc2VjdGlvbiwuY2FyZHtiYWNrZ3JvdW5kOnZhcigtLWNhcmQpO2JvcmRlci1yYWRpdXM6MTJweDtwYWRkaW5nOjE0cHg7bWFyZ2luOjEwcHggMDtib3gtc2hhZG93OjAgMXB4IDRweCAjMDAwMX0KaDJ7Zm9udC1zaXplOjE2cHg7bWFyZ2luOjAgMCA4cHh9aDN7Zm9udC1zaXplOjE0cHg7bWFyZ2luOjEycHggMCA2cHh9CmJ1dHRvbntib3JkZXI6MDtib3JkZXItcmFkaXVzOjlweDtwYWRkaW5nOjExcHggMTRweDtiYWNrZ3JvdW5kOnZhcigtLXByKTtjb2xvcjojZmZmO2ZvbnQtd2VpZ2h0OjcwMDttYXJnaW46NHB4IDRweCA0cHggMDtmb250LXNpemU6MTRweH0KYnV0dG9uOmRpc2FibGVke29wYWNpdHk6LjR9YnV0dG9uLnN1YntiYWNrZ3JvdW5kOiM2NjcwODV9YnV0dG9uLmJpZ3tkaXNwbGF5OmJsb2NrO3dpZHRoOjEwMCU7cGFkZGluZzoxNXB4O2ZvbnQtc2l6ZToxNnB4O21hcmdpbjo4cHggMH0KYnV0dG9uLm1pbml7cGFkZGluZzo1cHggOXB4O2ZvbnQtc2l6ZToxMnB4O21hcmdpbjoycHggNHB4IDJweCAwfQppbnB1dCxzZWxlY3R7cGFkZGluZzo5cHg7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1sbik7Ym9yZGVyLXJhZGl1czo4cHg7YmFja2dyb3VuZDp2YXIoLS1jYXJkKTtjb2xvcjp2YXIoLS10eCk7Zm9udC1zaXplOjE1cHg7bWF4LXdpZHRoOjEwMCV9Ci5zbWFsbHtmb250LXNpemU6MTNweDtjb2xvcjp2YXIoLS1zdWIpfS5zdGF0dXN7cGFkZGluZzo5cHg7YmFja2dyb3VuZDp2YXIoLS1iZyk7Ym9yZGVyLXJhZGl1czo4cHg7bWFyZ2luLXRvcDo4cHg7d2hpdGUtc3BhY2U6cHJlLXdyYXA7Zm9udC1zaXplOjEzcHh9Ci5nb29ke2NvbG9yOnZhcigtLW9rKTtmb250LXdlaWdodDo3MDB9Lndhcm57Y29sb3I6dmFyKC0td24pO2ZvbnQtd2VpZ2h0OjcwMH0uYmFke2NvbG9yOnZhcigtLW5nKTtmb250LXdlaWdodDo3MDB9CnRhYmxle3dpZHRoOjEwMCU7Ym9yZGVyLWNvbGxhcHNlOmNvbGxhcHNlO2ZvbnQtc2l6ZToxM3B4fXRoLHRke3BhZGRpbmc6NnB4IDNweDtib3JkZXItYm90dG9tOjFweCBzb2xpZCB2YXIoLS1sbik7dGV4dC1hbGlnbjpyaWdodDt2ZXJ0aWNhbC1hbGlnbjp0b3B9CnRoOmZpcnN0LWNoaWxkLHRkOmZpcnN0LWNoaWxke3RleHQtYWxpZ246bGVmdH0KLndyYXB7b3ZlcmZsb3cteDphdXRvfQoucm93e2Rpc3BsYXk6ZmxleDtnYXA6OHB4O2ZsZXgtd3JhcDp3cmFwO2FsaWduLWl0ZW1zOmNlbnRlcjttYXJnaW46NnB4IDB9Ci50YWJze2Rpc3BsYXk6ZmxleDtnYXA6NnB4O292ZXJmbG93LXg6YXV0bztwYWRkaW5nOjRweCAwO3Bvc2l0aW9uOnN0aWNreTt0b3A6MDtiYWNrZ3JvdW5kOnZhcigtLWJnKTt6LWluZGV4OjV9Ci50YWJzIGJ1dHRvbnt3aGl0ZS1zcGFjZTpub3dyYXA7YmFja2dyb3VuZDojNjY3MDg1O21hcmdpbjowfS50YWJzIGJ1dHRvbi5vbntiYWNrZ3JvdW5kOnZhcigtLXByKX0KLmNhbmR7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1sbik7Ym9yZGVyLXJhZGl1czoxMHB4O3BhZGRpbmc6OXB4O21hcmdpbjo4cHggMH0KLmNoaXB7ZGlzcGxheTppbmxpbmUtYmxvY2s7Zm9udC1zaXplOjEycHg7Ym9yZGVyLXJhZGl1czo5OTlweDtwYWRkaW5nOjJweCA4cHg7bWFyZ2luOjNweCA0cHggMCAwO2JhY2tncm91bmQ6I2VlZjFmNTtjb2xvcjojMzQ0MDU0fQouY2hpcC5ie2JhY2tncm91bmQ6I2UwZjJlNjtjb2xvcjojMTM3MzMzfS5jaGlwLm97YmFja2dyb3VuZDojZmZlZmNmO2NvbG9yOiM5YTVhMDB9LmNoaXAucntiYWNrZ3JvdW5kOiNmZGU0ZTE7Y29sb3I6I2I0MjMxOH0KLnJ0e2Rpc3BsYXk6aW5saW5lLWJsb2NrO2ZvbnQtd2VpZ2h0OjgwMDtib3JkZXItcmFkaXVzOjZweDtwYWRkaW5nOjAgN3B4O2NvbG9yOiNmZmY7YmFja2dyb3VuZDojOThhMmIzfQoucnQuclN7YmFja2dyb3VuZDojZDkyZDIwfS5ydC5yQXtiYWNrZ3JvdW5kOiNmNzkwMDl9LnJ0LnJCe2JhY2tncm91bmQ6IzE2NjdkOX0KLmJhbm5lcntib3JkZXItcmFkaXVzOjEwcHg7cGFkZGluZzoxMHB4O21hcmdpbjo4cHggMDtmb250LXNpemU6MTNweH0KLmJhbm5lci5uZ3tiYWNrZ3JvdW5kOiNmZGU0ZTE7Y29sb3I6IzdhMjcxYX0uYmFubmVyLm9re2JhY2tncm91bmQ6I2RjZjVlMztjb2xvcjojMGI1YTI1fS5iYW5uZXIud257YmFja2dyb3VuZDojZmZmMWQ2O2NvbG9yOiM3YTRhMDB9CkBtZWRpYShwcmVmZXJzLWNvbG9yLXNjaGVtZTpkYXJrKXsuYmFubmVyLm5ne2JhY2tncm91bmQ6IzNiMTcxNDtjb2xvcjojZmZiNGE4fS5iYW5uZXIub2t7YmFja2dyb3VuZDojMTIzMDFiO2NvbG9yOiM4YmUwYTZ9LmJhbm5lci53bntiYWNrZ3JvdW5kOiMzODI4MGE7Y29sb3I6I2ZmZDI4YX0uY2hpcHtiYWNrZ3JvdW5kOiMyYjM0M2U7Y29sb3I6I2NmZDZkZX19CmRldGFpbHM+c3VtbWFyeXtjdXJzb3I6cG9pbnRlcjtmb250LXdlaWdodDo3MDA7cGFkZGluZzo2cHggMH0KLnZpZXd7ZGlzcGxheTpub25lfS52aWV3Lm9ue2Rpc3BsYXk6YmxvY2t9CiNidXN5e2Rpc3BsYXk6bm9uZTtwb3NpdGlvbjpmaXhlZDtpbnNldDowO2JhY2tncm91bmQ6IzAwMDg7ei1pbmRleDoyMDthbGlnbi1pdGVtczpjZW50ZXI7anVzdGlmeS1jb250ZW50OmNlbnRlcn0KI2J1c3k+ZGl2e2JhY2tncm91bmQ6dmFyKC0taGQpO2NvbG9yOiNmZmY7cGFkZGluZzoxOHB4O2JvcmRlci1yYWRpdXM6MTJweDttYXgtd2lkdGg6ODAlO3RleHQtYWxpZ246Y2VudGVyO3doaXRlLXNwYWNlOnByZS13cmFwfQo8L3N0eWxlPjwvaGVhZD48Ym9keT4KPGhlYWRlcj7nq7bppqxBSSA8c3BhbiBzdHlsZT0iZm9udC13ZWlnaHQ6NDAwO2ZvbnQtc2l6ZToxMnB4Ij7lho3mp4vnr4nniYg8L3NwYW4+PC9oZWFkZXI+CjxtYWluPgoKPGRpdiBjbGFzcz0iY2FyZCI+CiA8aDI+44Ov44Oz44Oc44K/44Oz5pON5L2cPC9oMj4KIDxidXR0b24gaWQ9IndrR28iIGNsYXNzPSJiaWciPuKRoCDku4rpgLHmnKvjga7jg6zjg7zjgrnjgpLlj5blvpfjgZfjgabkuojmg7PjgZnjgos8L2J1dHRvbj4KIDxkaXYgaWQ9IndrU3RhdHVzIiBjbGFzcz0ic3RhdHVzIj7mnKrlrp/ooYzjgILmirzjgZnjgajjgIHlh7rppqzooajjg7vpqI7miYvjg7voqr/mlZnluKvjg7vjgqrjg4PjgrrjgpLlj5blvpfjgZfjgIHlhajjg6zjg7zjgrnjgpLop6PmnpDjgZfjgb7jgZnjgII8L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0id2tPZGRzIiBjbGFzcz0ic3ViIiBkaXNhYmxlZD7jgqrjg4PjgrrjgaDjgZHmm7TmlrA8L2J1dHRvbj48L2Rpdj4KCiA8YnV0dG9uIGlkPSJzeW5jR28iIGNsYXNzPSJiaWciPuKRoSDpgY7ljrvjg6zjg7zjgrnjgpLlj5blvpfjgZnjgos8L2J1dHRvbj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0ic3luY1N0b3AiIGNsYXNzPSJzdWIiIGRpc2FibGVkPuWBnOatojwvYnV0dG9uPjxzcGFuIGNsYXNzPSJzbWFsbCI+5q2i44KB44Gm44KC57aa44GN44GL44KJ5YaN6ZaL44Gn44GN44G+44GZPC9zcGFuPjwvZGl2PgogPGRpdiBpZD0ic3luY1N0YXR1cyIgY2xhc3M9InN0YXR1cyI+5pyq5a6f6KGMPC9kaXY+CiA8ZGV0YWlscz48c3VtbWFyeSBjbGFzcz0ic21hbGwiPuacn+mWk+ODu+aOpee2muWFiOOCkuWkieOBiOOCizwvc3VtbWFyeT4KICA8ZGl2IGNsYXNzPSJyb3ciPuacn+mWkyA8aW5wdXQgaWQ9InNzdGFydCIgdHlwZT0iZGF0ZSIgdmFsdWU9IjIwMjMtMDEtMDEiPiDjgJwgPGlucHV0IGlkPSJzZW5kIiB0eXBlPSJkYXRlIj48L2Rpdj4KICA8ZGl2IGNsYXNzPSJyb3cgc21hbGwiPuaOpee2muWFiCA8aW5wdXQgaWQ9Ind1cmwiIHN0eWxlPSJmbGV4OjE7bWluLXdpZHRoOjIyMHB4IiB2YWx1ZT0iIj48L2Rpdj4KIDwvZGV0YWlscz4KCiA8YnV0dG9uIGlkPSJia09uZSIgY2xhc3M9ImJpZyI+4pGiIOODkOODg+OCr+OCouODg+ODl+OCkuS9nOaIkOOBmeOCizwvYnV0dG9uPgogPGJ1dHRvbiBpZD0iYWxsR28iIGNsYXNzPSJiaWciIHN0eWxlPSJiYWNrZ3JvdW5kOiMxMzczMzMiPuKRoyDjgZzjgpPjgbbjgYrjgb7jgYvjgZvvvIjikaHihpLikaDihpLikaLjgpLpoIbnlarjgavlrp/ooYzvvIk8L2J1dHRvbj4KIDxkaXYgaWQ9ImFsbFN0YXR1cyIgY2xhc3M9InN0YXR1cyI+5q+O6YCx44Gu5pu05paw44KSMeWbnuOBp+ihjOOBhOOBvuOBme+8mumBjuWOu+ODrOODvOOCueOBruabtOaWsCDihpIg5LuK6YCx5pyr44Gu5Y+W5b6X44Go5LqI5oOzIOKGkiDjg5Djg4Pjgq/jgqLjg4Pjg5fvvIjjg5Hjgrnjg5Xjg6zjg7zjgrroqK3lrprmuIjjgb/jga7loLTlkIjvvInjgII8L2Rpdj4KIDxkaXYgaWQ9ImJrU3RhdHVzIiBjbGFzcz0ic3RhdHVzIj7norroqo3kuK3igKY8L2Rpdj4KIDxkaXYgaWQ9ImRhdGFTdGF0dXMiIGNsYXNzPSJzdGF0dXMiPueiuuiqjeS4reKApjwvZGl2Pgo8L2Rpdj4KCjxkaXYgY2xhc3M9InRhYnMiIGlkPSJ0YWJzIj4KIDxidXR0b24gZGF0YS10YWI9InZBeGlzIiBjbGFzcz0ib24iPui2hemJhOadvzwvYnV0dG9uPgogPGJ1dHRvbiBkYXRhLXRhYj0idkV2Ij7mnJ/lvoXlgKQ8L2J1dHRvbj4KIDxidXR0b24gZGF0YS10YWI9InZVcHNldCI+5rOi5Lmx5bqmPC9idXR0b24+CiA8YnV0dG9uIGRhdGEtdGFiPSJ2SG9sZSI+56m06aasPC9idXR0b24+CiA8YnV0dG9uIGRhdGEtdGFiPSJ2UmFjZXMiPuWFqOODrOODvOOCuTwvYnV0dG9uPgogPGJ1dHRvbiBkYXRhLXRhYj0idkJhYmEiPummrOWgtOmBqeaApzwvYnV0dG9uPgogPGJ1dHRvbiBkYXRhLXRhYj0idlN1bSI+5Y+W44KK6L6844G/54q25rOBPC9idXR0b24+CiA8YnV0dG9uIGRhdGEtdGFiPSJ2VGVzdCI+5qSc6Ki8PC9idXR0b24+CiA8YnV0dG9uIGRhdGEtdGFiPSJ2U2V0Ij7oqK3lrpo8L2J1dHRvbj4KPC9kaXY+Cgo8ZGl2IGlkPSJnYXRlIj48L2Rpdj4KCjxkaXYgaWQ9InZBeGlzIiBjbGFzcz0idmlldyBvbiBjYXJkIj48ZGl2IGNsYXNzPSJzbWFsbCI+44CM5LuK6YCx5pyr44Gu44Os44O844K544KS5Y+W5b6X44GX44Gm5LqI5oOz44GZ44KL44CN44KS5oq844GZ44Go6KGo56S644GV44KM44G+44GZ44CCPC9kaXY+PC9kaXY+CjxkaXYgaWQ9InZFdiIgY2xhc3M9InZpZXcgY2FyZCI+PC9kaXY+CjxkaXYgaWQ9InZVcHNldCIgY2xhc3M9InZpZXcgY2FyZCI+PC9kaXY+CjxkaXYgaWQ9InZIb2xlIiBjbGFzcz0idmlldyBjYXJkIj48L2Rpdj4KPGRpdiBpZD0idlJhY2VzIiBjbGFzcz0idmlldyBjYXJkIj48L2Rpdj4KPGRpdiBpZD0idkJhYmEiIGNsYXNzPSJ2aWV3IGNhcmQiPjwvZGl2Pgo8ZGl2IGlkPSJ2U3VtIiBjbGFzcz0idmlldyBjYXJkIj48L2Rpdj4KCjxkaXYgaWQ9InZUZXN0IiBjbGFzcz0idmlldyBjYXJkIj4KIDxoMj7jg6Ljg4fjg6vjga7nirbmhYs8L2gyPgogPGRpdiBpZD0ibXN0YXQiIGNsYXNzPSJ3cmFwIj48L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0iYWxsRml0IiBjbGFzcz0ic3ViIj7mpJzoqLzjgpLjgb7jgajjgoHjgablrp/ooYzvvIjlpb3otbDnjofihpLms6LkubHluqbihpLlm57lj47njofvvIk8L2J1dHRvbj48L2Rpdj4KIDxkaXYgaWQ9ImFsbEZpdFN0YXR1cyIgY2xhc3M9InNtYWxsIj48L2Rpdj4KIDxoMiBzdHlsZT0ibWFyZ2luLXRvcDoxNHB4Ij7lm57lj47njofjga7mpJzoqLzvvIjmiZXmiLvjgaTjgY3jg7vmmYLns7vliJfvvIk8L2gyPgogPGRpdiBjbGFzcz0ic21hbGwiPuWPluW+l+a4iOOBv+OBruaIkOe4vuOBqOaJleaIu+OBp+OAgeOAjOOBneOBruaXpeOCiOOCiuWJjeOBruaIkOe4vuOBoOOBkeOAjeOCkuS9v+OBhuODkOODg+OCr+ODhuOCueODiOOCkuOBl+OBvuOBme+8iOWQhOODrOODvOOCuTEwMOWGhu+8ieOAguOBk+OBk+OBpzxiPuWtpue/kuOBq+S9v+OBo+OBpuOBhOOBquOBhOacn+mWk+OBruWbnuWPjueOh+OBjDEwMCXjgpLotoXjgYjjgIHoqqTlt67jga7luYXjgpLlvJXjgYTjgabjgoIxMDAl5Lul5LiKPC9iPuOBqOeiuuiqjeOBp+OBjeOBn+iyt+OBhOaWueOBoOOBkeOBjOOAgeeUu+mdouS4iuOBp+OAjOaknOiovOa4iOOBv+OAjeOBq+OBquOCiuOBvuOBmeOAgjwvZGl2PgogPGRpdiBjbGFzcz0icm93Ij7plovlp4vml6UgPGlucHV0IGlkPSJidFN0YXJ0IiB0eXBlPSJkYXRlIiB2YWx1ZT0iMjAyMy0wMS0wMSI+PGJ1dHRvbiBpZD0iYnRSdW4iPuaknOiovOOCkuWun+ihjDwvYnV0dG9uPjwvZGl2PgogPGRpdiBjbGFzcz0icm93Ij48YnV0dG9uIGlkPSJidEdyYWRlIiBjbGFzcz0ic3ViIj7ph43os57jgaDjgZHvvJrjgrDjg6zjg7zjg4noo5zmraPjgYLjgoov44Gq44GX44KS5q+U6LyDPC9idXR0b24+PC9kaXY+CiA8aDIgc3R5bGU9Im1hcmdpbi10b3A6MTRweCI+5rOi5Lmx5bqm44Gu5L+h6aC85bqm44KS5LiK44GS44KL77yI5YaN5qCh5q2j77yJPC9oMj4KIDxkaXYgY2xhc3M9InNtYWxsIj7pgY7ljrvjga7jg6zjg7zjgrnjgpLmmYLns7vliJfjgavlho3nj77jgZfjgIHms6LkubHluqbjga7kuojmuKzjgajlrp/pmpvjga7ms6LkubHnjofjgpLnqoHjgY3lkIjjgo/jgZvjgb7jgZnjgILjgrPjg7zjgrnliKXvvIjplovlgqzloLTDl+iKneODgMOX6Led6Zuiw5fjgq/jg6njgrnvvInjga7pgY7ljrvms6LkubHnjofjgpLotrPjgZfjgZ/mlrDjg6Ljg4fjg6vjgpLkvZzjgorjgIE8Yj7nj77ooYzjg6Ljg4fjg6vjgYzlrabnv5Ljgavkvb/jgaPjgabjgYTjgarjgYTmnJ/plpM8L2I+44Gn5q+U44G544Gm44CB5piO56K644Gr6Imv44GE44Go44GN44Gg44GR5o6h55So44GX44G+44GZ44CC6Imv44GP44Gq44KJ44Gq44GR44KM44Gw54++6KGM44Gu44G+44G+44Gn44CB562J57Sa44GU44Go44Gu5a6f57i+546H44Gg44GR44KS5qSc6Ki844GX44Gf5pWw5a2X44Gr5beu44GX5pu/44GI44G+44GZ44CCPC9kaXY+CiA8ZGl2IGNsYXNzPSJyb3ciPuaknOiovOOBrumWi+Wni+aXpSA8aW5wdXQgaWQ9InVwU3RhcnQiIHR5cGU9ImRhdGUiIHZhbHVlPSIyMDIxLTAxLTAxIj48YnV0dG9uIGlkPSJ1cFJ1biI+5rOi5Lmx5bqm44KS5qSc6Ki844O75YaN5qCh5q2jPC9idXR0b24+PGJ1dHRvbiBpZD0idXBDbGVhciIgY2xhc3M9InN1YiI+5qiZ5rqW44Gr5oi744GZPC9idXR0b24+PC9kaXY+CiA8ZGl2IGlkPSJ1cE91dCIgY2xhc3M9InN0YXR1cyI+5pyq5a6f6KGM77yI6YGO5Y6744Os44O844K544Gu5Y+W5b6X5b6M44Gr5a6f6KGM44CC5pWw5YiG44GL44GL44KK44G+44GZ77yJPC9kaXY+CiA8aDIgc3R5bGU9Im1hcmdpbi10b3A6MTRweCI+5aW96LWw546H77yI6KSH5Yud5ZyP5YaF546H77yJ44KS5q2j56K644Gr44GZ44KL77yI5YaN5qCh5q2j77yJPC9oMj4KIDxkaXYgY2xhc3M9InNtYWxsIj7lkITppqzjga7jgIwz552A5Lul5YaF44Gr5YWl44KL56K6546HKCUp44CN44KS44CB5a6f6Zqb44Gu55qE5Lit546H44Gr5ZCI44KP44Gb44G+44GZ44CC6YGO5Y675oiQ57i+44GL44KJ5L2c44KL56K6546H44Go44CB5Lq65rCX6aCG5L2Nw5fpoK3mlbDjgZTjgajjga7pgY7ljrvjga7lrp/pmpvjga4z552A5YaF546H44KS57WE44G/5ZCI44KP44Gb44Gf5paw44Oi44OH44Or44KS5L2c44KK44CBPGI+54++6KGM44Oi44OH44Or44GM5a2m57+S44Gr5L2/44Gj44Gm44GE44Gq44GE5pyf6ZaTPC9iPuOBp+OAgeWun+mam+OBrueahOS4reeOh+OBqOeqgeOBjeWQiOOCj+OBm+OBvuOBmeOAguaYjueiuuOBq+iJr+OBhOOBqOOBjeOBoOOBkeaOoeeUqOOBl+OAgei2hemJhOadv++8iDk1JeS7peS4iu+8ieOBruWfuua6luOCguOBk+OBruacn+mWk+OBruWun+e4vuOBi+OCieaxuuOCgeOBvuOBmeOAgjwvZGl2PgogPGRpdiBjbGFzcz0icm93Ij7mpJzoqLzjga7plovlp4vml6UgPGlucHV0IGlkPSJwbFN0YXJ0IiB0eXBlPSJkYXRlIiB2YWx1ZT0iMjAxOS0wMS0wMSI+PGJ1dHRvbiBpZD0icGxSdW4iPuWlvei1sOeOh+OCkuaknOiovOODu+WGjeagoeatozwvYnV0dG9uPjxidXR0b24gaWQ9InBsQ2xlYXIiIGNsYXNzPSJzdWIiPuaomea6luOBq+aIu+OBmTwvYnV0dG9uPjwvZGl2PgogPGRpdiBpZD0icGxPdXQiIGNsYXNzPSJzdGF0dXMiPuacquWun+ihjO+8iOmBjuWOu+ODrOODvOOCueOBruWPluW+l+W+jOOBq+Wun+ihjOOAguaVsOWIhuOBi+OBi+OCiuOBvuOBme+8iTwvZGl2PgogPGRpdiBjbGFzcz0icm93Ij48YnV0dG9uIGlkPSJwYXlFeHAiIGNsYXNzPSJzdWIiPuaJleaIu+OCkuabuOOBjeWHuuOBlzwvYnV0dG9uPjxsYWJlbCBjbGFzcz0ic21hbGwiPuiqreOBv+i+vOOBvyA8aW5wdXQgaWQ9InBheUltcCIgdHlwZT0iZmlsZSIgYWNjZXB0PSIuanNvbiI+PC9sYWJlbD48L2Rpdj4KIDxkaXYgaWQ9ImJ0T3V0IiBjbGFzcz0ic3RhdHVzIj7jg4fjg7zjgr/lj5blvpfjga7jgYLjgajjgaflrp/ooYzjgZfjgabjgY/jgaDjgZXjgYTjgII8L2Rpdj4KPC9kaXY+Cgo8ZGl2IGlkPSJ2U2V0IiBjbGFzcz0idmlldyBjYXJkIj4KIDxoMj7jg5Djg4Pjgq/jgqLjg4Pjg5foqK3lrprvvIhDbG91ZGZsYXJl44Gr5L+d5a2Y77yJPC9oMj4KIDxkaXYgY2xhc3M9InNtYWxsIj7jg5Hjgrnjg5Xjg6zjg7zjgrrjga5TSEEtMjU244Gg44GR44KS5L2/44Gj44Gm5L+d5a2Y5YWI44KS5YiG44GR44G+44GZ77yI44OR44K544OV44Os44O844K66Ieq5L2T44Gv6YCB44KK44G+44Gb44KT77yJ44CC5ZCM44GY44OR44K544OV44Os44O844K644Gn5b6p5YWD44Gn44GN44G+44GZ44CCPC9kaXY+CiA8ZGl2IGNsYXNzPSJyb3ciPjxpbnB1dCBpZD0iYmtQYXNzIiB0eXBlPSJwYXNzd29yZCIgcGxhY2Vob2xkZXI9IuODkeOCueODleODrOODvOOCuu+8iDjmloflrZfku6XkuIrvvIkiIGF1dG9jb21wbGV0ZT0ib2ZmIiBzdHlsZT0iZmxleDoxO21pbi13aWR0aDoyMDBweCI+PGJ1dHRvbiBpZD0iYmtTaG93IiBjbGFzcz0ic3ViIj7ooajnpLo8L2J1dHRvbj48L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyBzbWFsbCI+PGxhYmVsPjxpbnB1dCBpZD0iYmtBdXRvIiB0eXBlPSJjaGVja2JveCIgY2hlY2tlZD4g5aSJ5pu044GM44GC44KM44Gw6Ieq5YuV44Gn44OQ44OD44Kv44Ki44OD44OX44GZ44KLPC9sYWJlbD48L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0iYmtOb3ciPuS7iuOBmeOBkOW3ruWIhuODkOODg+OCr+OCouODg+ODlzwvYnV0dG9uPjxidXR0b24gaWQ9ImJrUmVzdG9yZSIgY2xhc3M9InN1YiI+44OQ44OD44Kv44Ki44OD44OX44GL44KJ5b6p5YWDPC9idXR0b24+PGJ1dHRvbiBpZD0iYmtGdWxsIiBjbGFzcz0ic3ViIj7jgZnjgbnjgabkv53lrZjjgZfnm7TjgZk8L2J1dHRvbj48L2Rpdj4KIDxoMiBzdHlsZT0ibWFyZ2luLXRvcDoxNHB4Ij7pgY7ljrvjg4fjg7zjgr/jga7oqq3jgb/ovrzjgb/vvIjku7vmhI/vvIk8L2gyPgogPGRpdiBjbGFzcz0ic21hbGwiPuS7peWJjeOBruODkOODg+OCr+OCouODg+ODl0pTT07vvI/miJDnuL5DU1bjgYzjgYLjgozjgbDoqq3jgb/ovrzjgoHjgb7jgZnvvIjlkIzjgZjml6Xjga/ph43opIfjgZfjgb7jgZvjgpPvvInjgII8L2Rpdj4KIDxpbnB1dCBpZD0iZmlsZSIgdHlwZT0iZmlsZSIgYWNjZXB0PSIuanNvbiwuY3N2LGFwcGxpY2F0aW9uL2pzb24sdGV4dC9jc3YiPgogPGgyIHN0eWxlPSJtYXJnaW4tdG9wOjE0cHgiPuiouuaWrTwvaDI+CiA8ZGl2IGNsYXNzPSJzbWFsbCI+5Ye66aas6KGo44Gu6Kqt44G/5Y+W44KK44Gr5ZWP6aGM44GM44GC44KL44Go44GN44CB6ZaL5YKs5aC044GU44Go44GrMVLjga7jg5rjg7zjgrjjga7kuK3ouqvjgpLoqr/jgbnjgabkuIvjgavlh7rjgZfjgb7jgZnjgILjgrPjg5Tjg7zjgZfjgabpgIHjgaPjgabjgY/jgaDjgZXjgYTjgII8L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0iZGJnR28iIGNsYXNzPSJzdWIiPuiouuaWreaDheWgseOCkuS9nOOCizwvYnV0dG9uPjxidXR0b24gaWQ9ImRiZ0NvcHkiIGNsYXNzPSJzdWIiPuOCs+ODlOODvDwvYnV0dG9uPjwvZGl2PgogPHRleHRhcmVhIGlkPSJkYmdPdXQiIHJlYWRvbmx5IHN0eWxlPSJ3aWR0aDoxMDAlO2hlaWdodDoxNDBweDtmb250LXNpemU6MTJweCI+PC90ZXh0YXJlYT4KIDxoMiBzdHlsZT0ibWFyZ2luLXRvcDoxNHB4Ij7jgqrjg4Pjgrrjga7oqLrmlq08L2gyPgogPGRpdiBjbGFzcz0ic21hbGwiPuOCquODg+OCuuOBjOWPluOCjOOBquOBhOODrOODvOOCueOBjOOBguOCi+OBqOOBjeOAgeOAjEpSQeOBjOOBvuOBoOeZuuWjsuOBl+OBpuOBhOOBquOBhOOAjeOBruOBi+OAjOWPluW+l+OBruWVj+mhjOOAjeOBquOBruOBi+OCkuiqv+OBueOBvuOBmeOAguWFiOOBq+OAjOKRoCDku4rpgLHmnKvjga7jg6zjg7zjgrnjgpLlj5blvpfjgZfjgabkuojmg7PjgZnjgovjgI3jgpLmirzjgZfjgabjgYvjgonjgIHmirzjgZfjgabjgY/jgaDjgZXjgYTjgII8L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBpZD0ib2Rkc0RiZyIgY2xhc3M9InN1YiI+44Kq44OD44K644Gu6Ki65pat44KS5L2c44KLPC9idXR0b24+PGJ1dHRvbiBpZD0ib2Rkc0NvcHkiIGNsYXNzPSJzdWIiPuOCs+ODlOODvDwvYnV0dG9uPjwvZGl2PgogPHRleHRhcmVhIGlkPSJvZGRzT3V0IiByZWFkb25seSBzdHlsZT0id2lkdGg6MTAwJTtoZWlnaHQ6MTYwcHg7Zm9udC1zaXplOjEycHgiPjwvdGV4dGFyZWE+CiA8aDIgc3R5bGU9Im1hcmdpbi10b3A6MTRweCI+44Op44OD44OX44O76YCa6YGO6aCG5L2N44Gu5Y+W44KK55u044GXPC9oMj4KIDxkaXYgY2xhc3M9InNtYWxsIj7lj5blvpfmuIjjgb/jga7jg6zjg7zjgrnjgpLjgIHjg6zjg7zjgrnlhajkvZPjga7jg6njg4Pjg5fvvIjjg4/jg63jg7Pjgr/jgqTjg6DvvInjgajlkITppqzjga7jgrPjg7zjg4rjg7zpgJrpgY7poIbkvY3jgaTjgY3jgaflj5bjgornm7TjgZfjgb7jgZnvvIjjg5rjg7zjgrnjg7vohJros6rjgpLkuojmg7Pjgavkvb/jgYbjgZ/jgoHjga7mupblgpnvvInjgILmlrDjgZfjgYTml6XjgYvjgonpoIbjgavlj5bjgornm7TjgZfjgb7jgZnjgILmraLjgoHjgabjgoLntprjgY3jgYvjgonlho3plovjgafjgY3jgb7jgZnjgILjgIzikaMg44Gc44KT44G244GK44G+44GL44Gb44CN44Gn44KC44CB5q+O5ZueMTLml6XjgbbjgpPjgZrjgaToh6rli5XjgafpgLLjgb/jgb7jgZnvvIjlhajpg6jjgpLkuIDluqbjgavlj5bjgornm7TjgZnlv4XopoHjga/jgYLjgorjgb7jgZvjgpPvvInjgII8L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyI+6ZaL5aeL5pelIDxpbnB1dCBpZD0ibGFwU3RhcnQiIHR5cGU9ImRhdGUiIHZhbHVlPSIyMDIzLTAxLTAxIj48YnV0dG9uIGlkPSJsYXBHbyI+5Y+W44KK55u044GZPC9idXR0b24+PGJ1dHRvbiBpZD0ibGFwRGJnIiBjbGFzcz0ic3ViIj7oqq3jgb/lj5bjgorjga7oqLrmlq08L2J1dHRvbj48L2Rpdj4KIDxkaXYgaWQ9ImxhcFN0YXR1cyIgY2xhc3M9InN0YXR1cyI+5pyq5a6f6KGMPC9kaXY+CiA8dGV4dGFyZWEgaWQ9ImxhcE91dCIgcmVhZG9ubHkgc3R5bGU9IndpZHRoOjEwMCU7aGVpZ2h0OjEyMHB4O2ZvbnQtc2l6ZToxMnB4Ij48L3RleHRhcmVhPgo8L2Rpdj4KCjwvbWFpbj4KPGRpdiBpZD0iYnVzeSI+PGRpdj48ZGl2IGlkPSJidXN5VGV4dCI+5Yem55CG5Lit4oCmPC9kaXY+PC9kaXY+PC9kaXY+CjxzY3JpcHQ+CmNvbnN0IFVFPSgoKT0+ewogLyog5a6f44OH44O844K/5qSc6Ki844Gn6YCG5Yq55p6c44Gg44Gj44Gf5oiQ5YiG77yI6aiO5omL44O76ZaT6ZqU77yJ44Gv5pei5a6a44GnT0ZGICovCiBjb25zdCBERUZBVUxUPXtqb2NrZXk6ZmFsc2UsbGF5b2ZmOmZhbHNlfTsKIGNvbnN0IGNsYW1wPSh4LGEsYik9Pk1hdGgubWF4KGEsTWF0aC5taW4oYix4KSk7CiBjb25zdCBzaWdtb2lkPXg9PjEvKDErTWF0aC5leHAoLXgpKTsKIGNvbnN0IGxvZ2l0PXA9PntwPWNsYW1wKHAsLjAwMSwuOTk5KTtyZXR1cm4gTWF0aC5sb2cocC8oMS1wKSl9OwogY29uc3Qgbm49cz0+U3RyaW5nKHM/PyIiKS5ub3JtYWxpemUoIk5GS0MiKS50b0xvd2VyQ2FzZSgpLnJlcGxhY2UoL1tcc1x1MzAwMF0rL2csIiIpLnJlcGxhY2UoL1vjg7vvvaUu77yOXC3igJDigJHigJLigJPigJTigJUn4oCZYF0vZywiIikucmVwbGFjZSgvW+KYhuKYheKWs+KWsuKXh+KXhl0vZywiIik7CiAvKiDpqI7miYvlkI3vvJrlhYjpoK3jga7mrKflrZfjgqTjg4vjgrfjg6Pjg6vjgpLpmaTjgY3jgIHjg4fjg6Djg7zjg63ihpLjg4fjg6Ag44Gr5o+D44GI44KL77yISlJB44GuIEMu44OH44Og44O844OtIOOBqOmBjuWOu+ODh+ODvOOCv+OBriDvvKPvvI7jg4fjg6Ag44KS5LiA6Ie044GV44Gb44KL77yJICovCiBjb25zdCBqbm49cz0+e2xldCB2PW5uKFN0cmluZyhzPz8iIikucmVwbGFjZSgvXGR7Mn0oPzpcLlxkKT9ccyooPzprZ3zvvYvvvYcpL2dpLCIgIikucmVwbGFjZSgvW++8iChdW17vvIkpXXswLDh9W++8iSldL2csIiAiKS5yZXBsYWNlKC8o5qCX5p2xfOe+jua1pikvZywiICIpKTt2PXYucmVwbGFjZSgvXlthLXpdKD89W+OCoS3jg7bjg7xdKS8sIiIpO3Y9di5yZXBsYWNlKC9e44OH44Og44O844OtLywi44OH44OgIik7cmV0dXJuIHZ9OwogLyog44Kv44Op44K544Gu5q616ZqO77yaMD3kuI3mmI4gLyAtMT3lnLDmlrkgLyAxPeaWsOmmrOODu+acquWLneWIqSAvIDI9MeWLnSAvIDM9MuWLnSAvIDQ9M+WLnSAvIDU944Kq44O844OX44Oz44O76YeN6LOeICovCiBjb25zdCBsZXZlbE9mTGFiZWw9dD0+e2NvbnN0IHM9U3RyaW5nKHR8fCIiKTtpZigv5Zyw5pa5fE5BUi8udGVzdChzKSlyZXR1cm4gLTE7aWYoL+aWsOmmrHzmnKrli53liKkvLnRlc3QocykpcmV0dXJuIDE7aWYoLzHli518NTAw5LiHLy50ZXN0KHMpKXJldHVybiAyO2lmKC8y5YudfDEwMDDkuIcvLnRlc3QocykpcmV0dXJuIDM7aWYoLzPli518MTYwMOS4hy8udGVzdChzKSlyZXR1cm4gNDtpZigv44Kq44O844OX44OzfO+8r++8sHxPUHzjg6rjgrnjg4bjg4Pjg4l86YeN6LOefO+8p3xHWzEyM0ldL2kudGVzdChzKSlyZXR1cm4gNTtyZXR1cm4gMH07CiBjb25zdCBsZXZlbE9mUHJpemU9cD0+e3A9TnVtYmVyKHApO3JldHVybiAhKHA+MCk/MDpwPD03MDA/MTpwPD05MDA/MjpwPD0xMzAwPzM6cDw9MTgwMD80OjV9OwogLyog4piF44Kw44Os44O844OJ77yI5qC877yJ77yaMD3kuI3mmI4v5LiL57SaIDE9T1Djg7vjg6rjgrnjg4bjg4Pjg4kgMj1HMyAzPUcyIDQ9RzHjgIIKICAgIOW+k+adpeOBryBHMS9HMi9HMy9PUCDjgpLjgZnjgbnjgabjgIw144CN44Gr5r2w44GX44Gm44GE44Gf44Gf44KB44CBRzPli53jgaHjgYwgRzEg44Gn44KC5Ymy5byV44GV44KM44Gq44GL44Gj44Gf44CCCiAgICDliKTlrprpoIbvvJrjg6njg5njg6vvvIhORktD5b6MIEdJL0dJSS9HSUlJL0cx44CcRzPvvInihpIgMeedgOiznumHke+8iOS4h+WGhu+8ieKGku+8iOWvvuixoeODrOODvOOCueOBruOBv++8iUcx44Os44O844K55ZCNICovCiBjb25zdCBHMV9OQU1FUz0v5aSp55qH6LOefOaciemmrOiomOW/tXzjgrjjg6Pjg5Hjg7Pjgqvjg4Pjg5d844K444Oj44OR44Oz77yjfOWuneWhmuiomOW/tXzlronnlLDoqJjlv7V844O044Kj44Kv44OI44Oq44Ki44Oe44Kk44OrfOWkp+mYquadr3zpq5jmnb7lrq7oqJjlv7V844OV44Kn44OW44Op44Oq44O8fOODgeODo+ODs+ODlOOCquODs+OCunzjgrnjg5fjg6rjg7Pjgr/jg7zjgrp844Oe44Kk44Or44OB44Oj44Oz44OU44Kq44Oz44K344OD44OXfOOCqOODquOCtuODmeOCueWls+eOi+adr3znp4voj6/os5586I+K6Iqx6LOefOahnOiKseiznnzjgqrjg7zjgq/jgrl85YSq6ae/54md6aasfOaXpeacrOODgOODvOODk+ODvHzmnbHkuqzlhKrpp79855qQ5pyI6LOefE5IS+ODnuOCpOODq3zpmKrnpZ7jgrjjg6Xjg5njg4rjgqTjg6t85pyd5pel5p2vfOODm+ODvOODl+ODleODqy87CiBjb25zdCBncmFkZVRpZXI9KHRleHQscHJpemUsYnlOYW1lKT0+e2NvbnN0IHM9U3RyaW5nKHRleHR8fCIiKS5ub3JtYWxpemUoIk5GS0MiKTsKICBpZigv6Zqc5a6zfOOCuOODo+ODs+ODl3xKXC4/XHM/Ry9pLnRlc3QocykpcmV0dXJuIDA7CiAgaWYoLyg/Ol58W15BLVphLXpdKUcoPzpJSUl8MykoPyFbQS1aYS16MC05XSkvLnRlc3QocykpcmV0dXJuIDI7CiAgaWYoLyg/Ol58W15BLVphLXpdKUcoPzpJSXwyKSg/IVtBLVphLXowLTldKS8udGVzdChzKSlyZXR1cm4gMzsKICBpZigvKD86XnxbXkEtWmEtel0pRyg/Okl8MSkoPyFbQS1aYS16MC05XSkvLnRlc3QocykpcmV0dXJuIDQ7CiAgY29uc3QgcD1OdW1iZXIocHJpemUpO2lmKHA+MClyZXR1cm4gcD49MTAwMDA/NDpwPj01MDAwPzM6cD49MzUwMD8yOnA+PTE4MDA/MTowOwogIGlmKGJ5TmFtZSYmRzFfTkFNRVMudGVzdChzKSlyZXR1cm4gNDsKICBpZigv44Oq44K544OG44OD44OJfOOCquODvOODl+ODs3zvvK/vvLB8XGJPUFxiLy50ZXN0KHMpKXJldHVybiAxOwogIHJldHVybiAwfTsKIGNvbnN0IGlzSnJhVmVudWU9Yz0+L14oMFsxLTldfDEwKSQvLnRlc3QoU3RyaW5nKGN8fCIiKSk7CiBjb25zdCBzdXJmQ29kZT1zPT57cz1TdHJpbmcoc3x8IiIpO3JldHVybiAv6IqdfHR1cmYvaS50ZXN0KHMpPzE6L+ODgHxkaXJ0L2kudGVzdChzKT8yOi/pmpx8anVtcC9pLnRlc3Qocyk/MzowfTsKIGNvbnN0IGRudW09ZD0+TnVtYmVyKFN0cmluZyhkfHwiIikucmVwbGFjZSgvXEQvZywiIikuc2xpY2UoMCw4KSl8fDA7CiBmdW5jdGlvbiBwYXJzZURhdGUocyl7CiAgcz1TdHJpbmcoc3x8IiIpO2xldCBtPXMubWF0Y2goLyhcZHs0fSlcRHswLDR9KFxkezEsMn0pXER7MCw0fShcZHsxLDJ9KS8pOwogIGlmKCFtKXJldHVybiIiO3JldHVybiBgJHttWzFdfS0ke21bMl0ucGFkU3RhcnQoMiwiMCIpfS0ke21bM10ucGFkU3RhcnQoMiwiMCIpfWA7CiB9CiBmdW5jdGlvbiBjc3ZSb3dzKHRleHQpewogIGNvbnN0IGxpbmVzPVN0cmluZyh0ZXh0fHwiIikucmVwbGFjZSgvXlx1RkVGRi8sIiIpLnNwbGl0KC9ccj9cbi8pLmZpbHRlcih4PT54LnRyaW0oKSk7CiAgaWYoIWxpbmVzLmxlbmd0aClyZXR1cm5bXTsKICBjb25zdCBzcGxpdD1sPT57Y29uc3QgYT1bXTtsZXQgYz0iIixxPWZhbHNlO2ZvcihsZXQgaT0wO2k8bC5sZW5ndGg7aSsrKXtjb25zdCBjaD1sW2ldOwogICBpZihjaD09PSciJyl7aWYocSYmbFtpKzFdPT09JyInKXtjKz0nIic7aSsrfWVsc2UgcT0hcX1lbHNlIGlmKGNoPT09IiwiJiYhcSl7YS5wdXNoKGMpO2M9IiJ9ZWxzZSBjKz1jaH1hLnB1c2goYyk7cmV0dXJuIGF9OwogIGNvbnN0IGhlYWQ9c3BsaXQobGluZXNbMF0pLm1hcCh4PT54LnRyaW0oKSk7Y29uc3Qgb3V0PVtdOwogIGZvcihsZXQgaT0xO2k8bGluZXMubGVuZ3RoO2krKyl7Y29uc3QgYT1zcGxpdChsaW5lc1tpXSksbz17fTtmb3IobGV0IGo9MDtqPGhlYWQubGVuZ3RoO2orKylvW2hlYWRbal1dPWFbal0/PyIiO291dC5wdXNoKG8pfQogIHJldHVybiBvdXQ7CiB9CiBjb25zdCBmPXY9Pntjb25zdCBuPXBhcnNlRmxvYXQoU3RyaW5nKHY/PyIiKS5yZXBsYWNlKC8sL2csIiIpKTtyZXR1cm4gTnVtYmVyLmlzRmluaXRlKG4pP246bnVsbH07CiAvKiDjg5Djg4Pjgq/jgqLjg4Pjg5cvQ1NW44GuMeihjOKGkui7vemHj+ihjCAqLwogY29uc3QgY2xlYW5Ucj10PT5TdHJpbmcodHx8IiIpLnJlcGxhY2UoL1xzKy9nLCIgIikudHJpbSgpLnJlcGxhY2UoL1vvvIgoXVte77yJKV17MCw2fVvvvIkpXS9nLCIgIikucmVwbGFjZSgvKD865qCX5p2xfOe+jua1pnzlnLDmlrl85aSW5Zu9fOaLm+W+hSlccypb44O7772lXT8vZywiICIpLnJlcGxhY2UoL1vjg7vvvaVdL2csIiAiKS5yZXBsYWNlKC9ccysvZywiICIpLnRyaW0oKTsKIGZ1bmN0aW9uIHRvUm93KG8pe2NvbnN0IF9yPXRvUm93MChvKTtfci50cmFpbmVyPWNsZWFuVHIob1si6Kq/5pWZ5birIl18fG8udHJhaW5lcnx8IiIpO2NvbnN0IF9ndD1TdHJpbmcob1si6aas5aC0Il18fG9bIummrOWgtOeKtuaFiyJdfHxvLmdvaW5nfHxvLnRyYWNrX2NvbmRpdGlvbnx8IiIpO19yLmdjPS/kuI3oia9856iNfOmHjS8udGVzdChfZ3QpPzI6L+iJry8udGVzdChfZ3QpPzE6MDtfci5ncmQ9Z3JhZGVUaWVyKFN0cmluZyhvWyJjbGFzcyJdfHxvLmNsc3x8IiIpKyIgIitTdHJpbmcob1si44Os44O844K55ZCNIl18fG8ucmFjZV9uYW1lfHxvLnJhY2VuYW1lfHwiIiksbnVsbCxmYWxzZSk7cmV0dXJuIF9yfQogZnVuY3Rpb24gdG9Sb3cwKG8pewogIGNvbnN0IHNhPVN0cmluZyhvWyLmgKfpvaIiXXx8IiIpO2NvbnN0IGFtPXNhLm1hdGNoKC8oXGQrKS8pOwogIHJldHVybntyYWNlSWQ6U3RyaW5nKG9bIiJdPz9vLnJhY2VfaWQ/P29bIlVubmFtZWQ6IDAiXT8/IiIpLGRhdGU6cGFyc2VEYXRlKG8uZGF0ZXx8b1si5pel5LuYIl0pLAogICBuYW1lOlN0cmluZyhvWyLppqzlkI0iXXx8by5ob3JzZXx8IiIpLnRyaW0oKSxob3JzZTpubihvWyLppqzlkI0iXXx8by5ob3JzZSksam9ja2V5OmpubihvWyLpqI7miYsiXXx8by5qb2NrZXkpLGpuYW1lOlN0cmluZyhvWyLpqI7miYsiXXx8by5qb2NrZXl8fCIiKS50cmltKCksZmluaXNoOmYob1si552A6aCGIl0/P28uZmluaXNoKSwKICAgZGlzdDpmKG8uY291cnNlX2xlbj8/b1si6Led6ZuiIl0/P28uZGlzdGFuY2UpfHwwLHN1cmY6c3VyZkNvZGUoby5yYWNlX3R5cGV8fG9bIuiKneODgCJdfHxvLnN1cmZhY2UpLAogICBhZ2U6YW0/TnVtYmVyKGFtWzFdKTpudWxsLG51bTpmKG9bIummrOeVqiJdKSxwb3A6ZihvWyLkurrmsJciXSksb2RkczpmKG9bIuWNmOWLnSJdKSwKICAgbHZsOigoKT0+e2NvbnN0IGlkPVN0cmluZyhvWyIiXT8/by5yYWNlX2lkPz8iIik7aWYoL15cZHsxMn0kLy50ZXN0KGlkKSYmIWlzSnJhVmVudWUoaWQuc2xpY2UoNCw2KSkpcmV0dXJuIC0xO3JldHVybiBsZXZlbE9mTGFiZWwob1siY2xhc3MiXXx8by5jbHMpfSkoKX07CiB9CiAvKiDmiJDnuL7jgrnjg4jjgqLvvIjml6Xku5jmmIfpoIbjgasgYWRkIOOBmeOCi++8iSAqLwogZnVuY3Rpb24gU3RvcmUoKXt0aGlzLmg9bmV3IE1hcCgpO3RoaXMuaj1uZXcgTWFwKCl9CiBTdG9yZS5wcm90b3R5cGUuYWRkPWZ1bmN0aW9uKHIpewogIGlmKHIuZmluaXNoPT1udWxsfHwhci5ob3JzZSlyZXR1cm47CiAgY29uc3QgdDM9ci5maW5pc2g+PTEmJnIuZmluaXNoPD0zPzE6MDsKICBsZXQgaD10aGlzLmguZ2V0KHIuaG9yc2UpO2lmKCFoKXRoaXMuaC5zZXQoci5ob3JzZSxoPXtuOjAsdG9wMzowLHdpbjowLHN1bTowLGxhc3Q6IiIscnVuczpbXSxsdjp7fX0pOwogIHtjb25zdCBkbj1kbnVtKHIuZGF0ZSksZHM9aC5kc3x8KGguZHM9bmV3IFNldCgpKTtpZihkcy5oYXMoZG4pKXJldHVybjtkcy5hZGQoZG4pfSAgIC8vIOWQjOOBmOmmrOOBr+OAgeWQjOOBmOaXpeOBqzHlm57jgZfjgYvotbDjgozjgarjgYTvvIhDU1bjgajlj5blvpfjg4fjg7zjgr/jga7kuozph43nmbvpjLLjgpLpmLLjgZDvvIkKICBoLm4rKztoLnRvcDMrPXQzO2lmKHIuZmluaXNoPT09MSloLndpbisrO2guc3VtKz1yLmZpbmlzaDtpZihyLmRhdGU+aC5sYXN0KWgubGFzdD1yLmRhdGU7CiAgY29uc3QgTD1yLmx2bHx8MDsoaC5sdltMXT1oLmx2W0xdfHxbMCwwXSk7aC5sdltMXVswXSsrO2gubHZbTF1bMV0rPXQzOwogIGlmKHIuZ2M+MCl7Y29uc3QgZ3E9KGguZ249aC5nbnx8e30pO2NvbnN0IGdnPShncVtyLmdjXT1ncVtyLmdjXXx8WzAsMF0pO2dnWzBdKys7Z2dbMV0rPXQzfQogIGgucnVucy5wdXNoKFtkbnVtKHIuZGF0ZSksci5maW5pc2gsci5kaXN0LHIuc3VyZixMLHIuZ3JkfHwwLHIuY2Y9PW51bGw/LTE6ci5jZl0pO2lmKGgucnVucy5sZW5ndGg+Nil7aC5ydW5zLnNvcnQoKGEsYik9PmFbMF0tYlswXSk7aC5ydW5zLnNoaWZ0KCl9CiAgaWYoci5qb2NrZXkpe2xldCBqPXRoaXMuai5nZXQoci5qb2NrZXkpO2lmKCFqKXRoaXMuai5zZXQoci5qb2NrZXksaj17bjowLHRvcDM6MH0pO2oubisrO2oudG9wMys9dDN9CiB9OwogLyog6aiO5omL77ya5a6M5YWo5LiA6Ie04oaS77yI55+t44GE6KGo6KiY44Gq44KJ77yJ5YmN5pa55LiA6Ie044GnMeS6uuOBq+e1nuOCjOOCi+OBqOOBjeOBoOOBkeaOoeeUqCAqLwogU3RvcmUucHJvdG90eXBlLmpvY2tleT1mdW5jdGlvbihuYW1lKXsKICBpZighbmFtZSlyZXR1cm4gbnVsbDsKICBjb25zdCBqPXRoaXMuai5nZXQobmFtZSk7aWYoailyZXR1cm4gajsKICBpZihuYW1lLmxlbmd0aDwyfHxuYW1lLmxlbmd0aD40KXJldHVybiBudWxsOwogIGlmKCF0aGlzLl9qa3x8dGhpcy5famtTaXplIT09dGhpcy5qLnNpemUpe3RoaXMuX2prPVsuLi50aGlzLmoua2V5cygpXTt0aGlzLl9qa1NpemU9dGhpcy5qLnNpemV9CiAgY29uc3QgYz10aGlzLl9qay5maWx0ZXIoaz0+ay5zdGFydHNXaXRoKG5hbWUpfHwobmFtZS5sZW5ndGg+PTMmJmsuc3RhcnRzV2l0aChuYW1lLnNsaWNlKDAsLTEpKSYmbmFtZS5sZW5ndGg8PWsubGVuZ3RoKSk7CiAgcmV0dXJuIGMubGVuZ3RoPT09MT90aGlzLmouZ2V0KGNbMF0pOm51bGw7CiB9OwogY29uc3QgbGF5b2ZmPShsYXN0LHRhcmdldCk9PntpZighbGFzdClyZXR1cm4gLjU7Y29uc3QgYT0obmV3IERhdGUodGFyZ2V0KS1uZXcgRGF0ZShsYXN0KSkvODY0ZTU7CiAgcmV0dXJuIGE8MjE/LjcyOmE8NjA/LjYyOmE8MTIwPy41NTphPDI0MD8uNDg6LjQyfTsKIC8qID09PT09IOWun+e4vuOBi+OCieWtpue/kuOBl+OBn+ODouODh+ODq++8iOeJueW+tOmHj+KGkjPnnYDlhoXnjofvvIkgPT09PT0gKi8KIGNvbnN0IEZOPVsiYmlhcyIsIm9mZnNldCIsIm5sb2ciLCJub0hpc3QiLCJmUyIsImZDIiwiYXZnRiIsInIzc2hhcmUiLCJyM2F2ZyIsImxhc3QxIiwibGFzdEJpZyIsImNvbmREaWZmIiwiZmlyc3RTdXJmIiwiZ2FwU2hvcnQiLCJnYXBMb25nIiwiZ2FwVkxvbmciLCJhZ2UzIiwiYWdlNCIsImFnZTciLCJzdGVwVXAiLCJzdGVwRG93biIsIndpblJhdGUiXTsKIGNvbnN0IEZKPVsialJlbCIsImpsb2ciLCJqTWlzcyJdOwogLyog5L+C5pWw44GvIHRvb2xzL2ZpdF9tb2RlbC5qcyDjgaflrabnv5LvvIgyMDIw5bm044Cc44Gu5pmC57O75YiX44OH44O844K/77yJ44CCe30g44KS572u5o+bICovCiBjb25zdCBNT0RFTD17ImNvcmUiOlswLjA1Mjk5LDAuOTk2OTcsMC4wNDk1MSwtMC4yNDU0MywtMC41MjgxMiwwLjkxOTQ2LC0wLjUxNDc2LC0wLjM0Nzg2LC0wLjU3OTA0LC0wLjU1MTE4LDAuMTY3NzMsMS4xMTgyLC0wLjM1MzA1LC0wLjExMTI4LC0wLjIyNzI4LC0wLjQwMTI5LDAuMTM3NzEsMC4yMTY2MiwtMC4zOTY3MywtMC4zNTMwNSwwLjAwNjE3LC0wLjU5NTY0XSwiZnVsbCI6WzAuNDA0MzMsMS4zNzAwNywwLjA2MjUxLC0wLjEyMjc5LC0wLjUwMjMyLDAuODI5NzgsLTAuMzk4OTUsLTAuMzAwNzIsLTAuNTE1NTksLTAuNTI1MzIsMC4xNTgzMiwxLjA2Njk1LC0wLjM4Mzc3LC0wLjA3MjgyLC0wLjIyNTY4LC0wLjM1MSwwLjE1MDI1LDAuMjEyNTMsLTAuNDEzMzQsLTAuMzIzMTksMC4wMDcyNiwtMC45Mzc5MiwwLjUzNTU3LDAuMDAzNjUsLTAuMjA2MDVdfTsKIGZ1bmN0aW9uIGZlYXRzKHIsc3RvcmUscmFjZSxOLHdpdGhKKXsKICBjb25zdCBiPWNsYW1wKDMvTiwuMDgsLjUpLGxiPWxvZ2l0KGIpLGg9c3RvcmUuaC5nZXQoci5ob3JzZSksbj1oP2gubjowLEx0PXJhY2UubHZsfHwwOwogIGNvbnN0IHBTPSgoaD9oLnRvcDM6MCkrMypiKS8obiszKSxmUz1sb2dpdChwUyktbGI7CiAgLy8g44Kv44Op44K56KOc5q2j77ya5L2O44GE44Kv44Op44K577yI5Zyw5pa544KS5ZCr44KA77yJ44Gn44Gu5aW96LWw44Gv5Ymy44KK5byV44GN44CB6auY44GE44Kv44Op44K544Gn44Gu5Yeh6LWw44Gv5Ymy44KK5byV44GPCiAgbGV0IGZDPWZTOwogIGlmKGgmJkx0PjApe2xldCBIPTAsTT0wOwogICBmb3IoY29uc3QgayBvZiBPYmplY3Qua2V5cyhoLmx2KSl7Y29uc3QgTD1OdW1iZXIoayksW2NuLGN0XT1oLmx2W2tdO2NvbnN0IGc9TD09PTA/MDooTDwwPy0yOkwtTHQpOwogICAgSCs9Y3QqY2xhbXAoMSsuMypnLC40LDEuOCk7TSs9KGNuLWN0KSpjbGFtcCgxLS4zKmcsLjQsMS44KX0KICAgZkM9bG9naXQoKEgrMypiKS8oSCtNKzMpKS1sYn0KICBjb25zdCBydW5zPWg/aC5ydW5zOltdLHJjPXJ1bnMuc2xpY2UoLTMpLGxhc3RSPXJ1bnMubGVuZ3RoP3J1bnNbcnVucy5sZW5ndGgtMV06bnVsbDsKICBjb25zdCByM3NoYXJlPXJjLmxlbmd0aD9yYy5maWx0ZXIoeD0+eFsxXTw9MykubGVuZ3RoL3JjLmxlbmd0aDowOwogIGNvbnN0IHIzYXZnPXJjLmxlbmd0aD9jbGFtcCgocmMucmVkdWNlKChhLHgpPT5hK3hbMV0sMCkvcmMubGVuZ3RoLTYpLzYsLTEsMik6MDsKICBjb25zdCBsYXN0MT1sYXN0Uj9jbGFtcCgobGFzdFJbMV0tNikvNiwtMSwyKTowLGxhc3RCaWc9bGFzdFImJmxhc3RSWzFdPj0xMD8xOjA7CiAgY29uc3Qgc2M9cmFjZS5zdXJmLGRpc3Q9cmFjZS5kaXN0fHwwO2xldCBjb25kRGlmZj0wLGZpcnN0U3VyZj0wOwogIGlmKHNjJiZydW5zLmxlbmd0aCl7CiAgIGNvbnN0IGNyPXJ1bnMuZmlsdGVyKHg9PnhbM109PT1zYyYmKCFkaXN0fHxNYXRoLmFicyh4WzJdLWRpc3QpPD0yMDApKTsKICAgaWYoY3IubGVuZ3RoKWNvbmREaWZmPShjci5maWx0ZXIoeD0+eFsxXTw9MykubGVuZ3RoKzIqcFMpLyhjci5sZW5ndGgrMiktcFM7CiAgIGlmKHJ1bnMubGVuZ3RoPj0zJiYhcnVucy5zb21lKHg9PnhbM109PT1zYykmJnJ1bnMuc29tZSh4PT54WzNdJiZ4WzNdIT09c2MpKWZpcnN0U3VyZj0xfQogIGxldCBnYXA9bnVsbDtpZihoJiZoLmxhc3QmJnJhY2UuZGF0ZSlnYXA9TWF0aC5yb3VuZCgobmV3IERhdGUocmFjZS5kYXRlKS1uZXcgRGF0ZShoLmxhc3QpKS84NjRlNSk7CiAgY29uc3QgYT1yLmFnZXx8MDsKICBjb25zdCBzdGVwRD1sYXN0UiYmbGFzdFJbNF0+MCYmTHQ+MD9jbGFtcChMdC1sYXN0Uls0XSwtMywzKTowOwogIGNvbnN0IHg9WzEsbGIsTWF0aC5sb2coMStuKSxuPT09MD8xOjAsZlMsZkMsbj9jbGFtcCgoaC5zdW0vbi02KS82LC0xLDIpOjAscjNzaGFyZSxyM2F2ZyxsYXN0MSxsYXN0QmlnLGNvbmREaWZmLGZpcnN0U3VyZiwKICAgZ2FwIT1udWxsJiZnYXA8MjE/MTowLGdhcCE9bnVsbCYmZ2FwPjEyMD8xOjAsZ2FwIT1udWxsJiZnYXA+MjQwPzE6MCxhPT09Mz8xOjAsYT09PTQ/MTowLGE+PTc/MTowLHN0ZXBEPjA/c3RlcEQ6MCxzdGVwRDwwPy1zdGVwRDowLAogICBuPygoaC53aW4rLjMqYikvKG4rMS41KS1iKTowXTsKICBpZih3aXRoSil7Y29uc3Qgaj1zdG9yZS5qb2NrZXkoci5qb2NrZXkpOwogICBpZihqJiZqLm4+PTUpe2NvbnN0IHBKPShqLnRvcDMrMTUqYikvKGoubisxNSk7eC5wdXNoKGxvZ2l0KHBKKS1sYixNYXRoLmxvZygxK2oubiksMCl9ZWxzZSB4LnB1c2goMCwwLDEpfQogIHJldHVybiB4OwogfQogY29uc3QgZG90PSh3LHgpPT57bGV0IHo9MDtmb3IobGV0IGk9MDtpPHgubGVuZ3RoO2krKyl6Kz0od1tpXXx8MCkqeFtpXTtyZXR1cm4gen07CiBjb25zdCBtb2RlbFo9KGtpbmQseCk9PmRvdChNT0RFTFtraW5kXSx4KTsKIC8qIDHpoK3jga7ntKDngrkobG9naXQp44Go44K/44Kw44CCY29tcCDjgafmiJDliIbjgpJPTi9PRkbjgafjgY3jgovvvIjmpJzoqLznlKjvvIkgKi8KIGZ1bmN0aW9uIGhvcnNlU2NvcmUocixzdG9yZSxyYWNlLE4sY29tcD17fSl7CiAgY29tcD1PYmplY3QuYXNzaWduKHt9LERFRkFVTFQsY29tcCk7Y29uc3QgdXNlPWs9PmNvbXBba10hPT1mYWxzZSYmY29tcFtrXSE9PTA7CiAgY29uc3QgYj1jbGFtcCgzL04sLjEsLjUpLGg9c3RvcmUuaC5nZXQoci5ob3JzZSksaj1zdG9yZS5qLmdldChyLmpvY2tleSk7CiAgY29uc3QgcnVucz1oP2gucnVuczpbXSxuPWg/aC5uOjAsdGFncz1bXTtsZXQgej0wLGNvbmY9IuS9jiI7CiAgY29uc3QgcEg9KChoP2gudG9wMzowKSs0KmIpLyhuKzQpO3orPWxvZ2l0KHBIKTsKICBpZihuPj0yKWNvbmY9bj49NT8i6auYIjoi5LitIjtlbHNlIHRhZ3MucHVzaCh7dDoi5bGl5q205LiN6LazIixjOiJnIn0pOwogIGlmKG4+PTMpe2NvbnN0IHQzPWgudG9wMy9uLHc9aC53aW4vbjsKICAgaWYodDM+PS40MCYmdzw9LjIwKXRhZ3MucHVzaCh7dDpg5ZaE5oim5Z6LIDPnnYDlhoUke01hdGgucm91bmQodDMqMTAwKX0lLyR7bn3otbBgLGM6ImIifSk7CiAgIGVsc2UgaWYodDM+PS40NSl0YWdzLnB1c2goe3Q6YOWuieWumiAz552A5YaFJHtNYXRoLnJvdW5kKHQzKjEwMCl9JS8ke2596LWwYCxjOiJiIn0pOwogICBpZih1c2UoImF2ZyIpJiZoLnN1bS9uPD01KXorPS4xMn0KICBjb25zdCByYz1ydW5zLnNsaWNlKC0zKTsKICBpZih1c2UoInJlY2VudCIpJiZyYy5sZW5ndGg+PTIpe2NvbnN0IGMzPXJjLmZpbHRlcih4PT54WzFdPD0zKS5sZW5ndGgsYXZnPXJjLnJlZHVjZSgocyx4KT0+cyt4WzFdLDApL3JjLmxlbmd0aDsKICAgeis9LjIyKihjMy9yYy5sZW5ndGgtcEgpKjM7aWYoYzM+PTIpdGFncy5wdXNoKHt0OmDov5Eke3JjLmxlbmd0aH3otbDjgacke2MzfeWbnjPnnYDlhoVgLGM6ImIifSk7CiAgIGNvbnN0IGxhc3Q9cnVuc1tydW5zLmxlbmd0aC0xXTsKICAgaWYobGFzdCYmbGFzdFsxXT49OCYmbj49NCYmaC50b3AzL24+PS4zNSl7eis9LjE1O3RhZ3MucHVzaCh7dDpg5YmN6LWwJHtsYXN0WzFdfeedgOOBi+OCieW3u+OBjei/lOOBl+S9meWcsGAsYzoibyJ9KX0KICAgaWYoYXZnPD00JiZyYy5sZW5ndGg+PTMpeis9LjA4fQogIGNvbnN0IHNjPXJhY2Uuc3VyZixkaXN0PXJhY2UuZGlzdHx8MDsKICBpZih1c2UoImNvbmQiKSYmc2MmJmRpc3QmJnJ1bnMubGVuZ3RoKXsKICAgY29uc3QgY3I9cnVucy5maWx0ZXIoeD0+eFszXT09PXNjJiZNYXRoLmFicyh4WzJdLWRpc3QpPD0yMDApOwogICBpZihydW5zLmxlbmd0aD49MyYmIXJ1bnMuc29tZSh4PT54WzNdPT09c2MpJiZydW5zLnNvbWUoeD0+eFszXSYmeFszXSE9PXNjKSl7ei09LjM1O3RhZ3MucHVzaCh7dDpgJHtzYz09PTE/IuWIneOBruiKnSI6IuWIneOBruODgOODvOODiCJ977yI6YGO5Y676LWw44Gv5Yil6aas5aC077yJYCxjOiJvIn0pfQogICBpZihjci5sZW5ndGg+PTIpe2NvbnN0IHQzPWNyLmZpbHRlcih4PT54WzFdPD0zKS5sZW5ndGgscGM9KHQzKzIqcEgpLyhjci5sZW5ndGgrMik7CiAgICB6Kz1jbGFtcCgyKihwYy1wSCksLS41LC41KTtpZih0Mz49Mil0YWdzLnB1c2goe3Q6YOWQjOadoeS7tuOBpyR7dDN9LyR7Y3IubGVuZ3RofeWbnjPnnYDlhoVgLGM6ImIifSl9fQogIGlmKHVzZSgiam9ja2V5IikmJmomJmoubj49NSl7Y29uc3QgcEo9KGoudG9wMysxNSpiKS8oai5uKzE1KSxkaj1jbGFtcCguNioobG9naXQocEopLWxvZ2l0KGIpKSwtLjQsLjUpOwogICB6Kz1kajtpZihkaj49LjI1KXRhZ3MucHVzaCh7dDpg6aiO5omL5aW96Kq/IDPnnYDlhoUke01hdGgucm91bmQoai50b3AzL2oubioxMDApfSVgLGM6ImIifSl9CiAgaWYodXNlKCJsYXlvZmYiKSYmaCYmaC5sYXN0KXtjb25zdCBnYXA9TWF0aC5yb3VuZCgobmV3IERhdGUocmFjZS5kYXRlKS1uZXcgRGF0ZShoLmxhc3QpKS84NjRlNSk7CiAgIHorPS42KihsYXlvZmYoaC5sYXN0LHJhY2UuZGF0ZSktLjUpO2lmKGdhcD49MTgwKXRhZ3MucHVzaCh7dDpgJHtnYXB95pel44G244KKYCxjOiJvIn0pfQogIGlmKHVzZSgiYWdlIikpe2NvbnN0IGE9ci5hZ2V8fDU7aWYoYT09PTMpeis9LjEwO2Vsc2UgaWYoYT09PTQpeis9LjA1O2Vsc2UgaWYoYT49OCl7ei09LjE1O3RhZ3MucHVzaCh7dDpgJHthfeats2AsYzoibyJ9KX19CiAgcmV0dXJue3osdGFncyxjb25mLG59OwogfQogLyogMjAyM+W5tOS7pemZjeOBruaZguezu+WIl+aknOiovOOBp+OBriDntKDjga7lpb3otbDnjofihpLnqbTjgr7jg7zjg7Plrp/nuL7vvIjlubPlnYdwLCDlrp/nuL7vvIkgKi8KIGNvbnN0IENBTD1bWzAsMC4wMV0sWzAuMDIyLDAuMDE3XSxbMC4wNDYsMC4wMjJdLFswLjA3NSwwLjA0Nl0sWzAuMTA1LDAuMDY4XSxbMC4xMzUsMC4wODJdLFswLjE2NSwwLjA5OF0sWzAuMTkzLDAuMTAzXSxbMC4yMjQsMC4xMzhdLFswLjI1OSwwLjE2MV0sWzAuMzAyLDAuMTg3XSxbMC4zNTgsMC4yMTFdLFswLjQ1NCwwLjIyOV1dOwogLyog44Kq44OD44K644Gq44GX44Oi44O844OJ77yI5Lq65rCX44Gu5Luj55CG77yd6aiO5omL6L6844G/44Gu5a2m57+S44Oi44OH44Or44Gu6aCG5L2N44Gn56m044K+44O844Oz44KS5Yik5a6a77yJ44Gu6KOc5q2j6KGo44CCMjAyNOW5tOS7pemZjeOBruacquWtpue/kuacn+mWk+OBp+S9nOaIkCAqLwogY29uc3QgQ0FMX1BST1hZPVtbMCwwLjAxM10sWzAuMDIyLDAuMDIxXSxbMC4wNDYsMC4wMjhdLFswLjA3NSwwLjA1Nl0sWzAuMTA1LDAuMDg2XSxbMC4xMzUsMC4xMTFdLFswLjE2NSwwLjEzNF0sWzAuMTkzLDAuMTQ2XSxbMC4yMjQsMC4yMDFdLFswLjI1OSwwLjIxOV0sWzAuMzAxLDAuMjYxXSxbMC4zNTUsMC4yOTZdLFswLjQzOSwwLjM2N11dOwogZnVuY3Rpb24gaW50ZXJwKFQscCl7Zm9yKGxldCBpPTE7aTxULmxlbmd0aDtpKyspaWYocDw9VFtpXVswXSl7Y29uc3RbYSxiXT1UW2ktMV0sW2MsZF09VFtpXTtyZXR1cm4gYisoZC1iKSoocC1hKS8oYy1hKX1yZXR1cm4gVFtULmxlbmd0aC0xXVsxXX0KIGZ1bmN0aW9uIGNhbGliRm9yKHAsbW9kZSl7cmV0dXJuIG1vZGU9PT0ib2RkcyI/aW50ZXJwKENBTCxwKTppbnRlcnAoQ0FMX1BST1hZLHApfQogZnVuY3Rpb24gY2FsaWIocCl7Zm9yKGxldCBpPTE7aTxDQUwubGVuZ3RoO2krKylpZihwPD1DQUxbaV1bMF0pe2NvbnN0W2EsYl09Q0FMW2ktMV0sW2MsZF09Q0FMW2ldO3JldHVybiBiKyhkLWIpKihwLWEpLyhjLWEpfXJldHVybiBDQUxbQ0FMLmxlbmd0aC0xXVsxXX0KIGZ1bmN0aW9uIG5vcm1hbGl6ZVRvcDMoenMsdG90YWwpe2xldCBsbz0tOCxoaT04OwogIGZvcihsZXQgaT0wO2k8NjA7aSsrKXtjb25zdCBjPShsbytoaSkvMixzPXpzLnJlZHVjZSgoYSx6KT0+YStzaWdtb2lkKHorYyksMCk7aWYocz50b3RhbCloaT1jO2Vsc2UgbG89Y30KICBjb25zdCBjPShsbytoaSkvMjtyZXR1cm4genMubWFwKHo9PnNpZ21vaWQoeitjKSl9CiAvKiBIYXJ2aWxsZeazleOBp+WLneeOh+KGkjPnnYDlhoXnjocgKi8KIGZ1bmN0aW9uIHRvcDNGcm9tV2luKHB3KXtjb25zdCBUPXB3LnJlZHVjZSgoYSxiKT0+YStiLDApLHA9cHcubWFwKHg9PngvVCksbj1wLmxlbmd0aCxvdXQ9bmV3IEFycmF5KG4pLmZpbGwoMCk7CiAgZm9yKGxldCBpPTA7aTxuO2krKyl7bGV0IHM9cFtpXTsKICAgZm9yKGxldCBqPTA7ajxuO2orKylpZihqIT09aSl7cys9cFtqXSpwW2ldLygxLXBbal0pOwogICAgZm9yKGxldCBrPTA7azxuO2srKylpZihrIT09aSYmayE9PWopcys9cFtqXSpwW2tdLygxLXBbal0pKnBbaV0vKDEtcFtqXS1wW2tdKX0KICAgb3V0W2ldPXN9cmV0dXJuIG91dH0KIC8qIOKYheagvOS4iuOBkuijnOato++8muWtpue/kua4iOOBv+ODouODh+ODq+OBr+edgOmghuOCkuOBneOBruOBvuOBvuimi+OCi+OBruOBp+OAgeS4i+S9jeOCsOODrOODvOODieOBp+OBruWlvei1sOOBjOmHjeiznuODu0cx44Gn44KC5ZCM5L6h5YCk44Gr44Gq44Gj44Gm44GE44Gf44CCCiAgICDnm7Tov5Ez6LWw44Gu44GG44GhIE9QL+mHjeiznijjgq/jg6njgrk1KeOBrui1sOOBq+OBpOOBhOOBpuOAgeS7iuWbnuOBruOCsOODrOODvOODieOBqOOBruW3ruOBoOOBkeijnOato+OBmeOCi++8iOOCr+ODqeOCuTTku6XkuIvjga/jg6Ljg4fjg6vlgbTjga7oo5zmraPjgYzjgYLjgovjga7jgafkuozph43mjpvjgZHjgZfjgarjgYTvvInjgIIKICAgICAg5qC85LiK44GS77yI5L6LIEcz4oaSRzHvvInvvJrlpb3otbDjga7kvqHlgKTjgpLlibLjgorlvJXjgY/vvIjnnYDpoIbjgYzoia/jgYTjgbvjganlpKfjgY3jgY/vvIkKICAgICAg5qC85LiL44GS77yI5L6LIEcx4oaSRzLvvInvvJrlh6HotbDjga7kvqHlgKTjgpLlsJHjgZfmiLvjgZkKICAgIOS/guaVsOOBr+aaq+WumuWApOOAguKRoC0y44Gu44CM44Kw44Os44O844OJ6KOc5q2j44Gu5Yq55p6c5q+U6LyD44CN44Gn44CB6KOc5q2j44GC44KKL+OBquOBl+OCkuWQjOOBmOmBjuWOu+ODh+ODvOOCv+OBp+avlOOBueOBpueiuuiqjeOBmeOCi+OBk+OBqOOAgiAqLwogY29uc3QgR1JBREU9e29uOnRydWUsS1VQOi4zMCxLRE46LjEyLE1JTjotLjksTUFYOi41fTsKIGZ1bmN0aW9uIGdyYWRlQWRqKHIsc3RvcmUscmFjZSxjb21wKXsKICBpZighR1JBREUub258fChjb21wJiZjb21wLmdyYWRlPT09ZmFsc2UpKXJldHVybiAwOwogIGNvbnN0IEd0PXJhY2UuZ3JkfHwwO2lmKEd0PDIpcmV0dXJuIDA7CiAgY29uc3QgaD1zdG9yZS5oLmdldChyLmhvcnNlKTtpZighaHx8IWgucnVucy5sZW5ndGgpcmV0dXJuIDA7CiAgY29uc3QgcmM9aC5ydW5zLnNsaWNlKC0zKSxXPVtbMV0sWy40LC42XSxbLjIsLjMsLjVdXVtyYy5sZW5ndGgtMV07bGV0IGQ9MDsKICByYy5mb3JFYWNoKCh4LGspPT57Y29uc3QgZmluPXhbMV0sTD14WzRdfHwwLEdyPXhbNV18fDA7aWYoTCE9PTV8fCEoZmluPjApKXJldHVybjsKICAgY29uc3QgZ3I9TWF0aC5tYXgoR3IsMik7ICAgICAgICAgIC8vIE9Q44O744Kw44Os44O844OJ5LiN5piO44Gu44Kv44Op44K5Nei1sOOBryBHMyDnm7jlvZPjgajjgZfjgabmr5TovIMKICAgaWYoR3Q+Z3ImJmZpbjw9NSlkLT1XW2tdKkdSQURFLktVUCooR3QtZ3IpKig2LWZpbikvNjsKICAgZWxzZSBpZihHdDxnciYmZmluPj00KWQrPVdba10qR1JBREUuS0ROKihnci1HdCkqTWF0aC5taW4oMSwoZmluLTMpLzgpfSk7CiAgcmV0dXJuIGNsYW1wKGQsR1JBREUuTUlOLEdSQURFLk1BWCl9CiBjb25zdCBHTj1bIuS4jeaYji/kuIvntJoiLCJPUOODu0wiLCJHMyIsIkcyIiwiRzEiXTsKIGZ1bmN0aW9uIGdyYWRlVGFncyh0YWdzLGR6LHJhY2Upe2NvbnN0IHQ9dGFncy5zbGljZSgpOwogIGlmKGR6PD0tLjIpdC51bnNoaWZ0KHt0OmDmoLzkuIrjgZLmiKbvvIgke0dOW3JhY2UuZ3JkfHwwXX3vvInvvJrkuIvkvY3jgrDjg6zjg7zjg4njga7lpb3otbDjga/libLlvJUgJHtkei50b0ZpeGVkKDIpfWAsYzoibyJ9KTsKICBlbHNlIGlmKGR6Pj0uMSl0LnVuc2hpZnQoe3Q6YOmrmOOCsOODrOODvOODieOBi+OCieOBruagvOS4i+OBkiAke2R6Pj0wPyIrIjoiIn0ke2R6LnRvRml4ZWQoMil9YCxjOiJiIn0pOwogIHJldHVybiB0fQogLyog44Os44O844K56Kej5p6Q44CCb2RkcyDjga/ku7vmhI/vvIjlhajpoK3liIbvvInjgIIgKi8KIGNvbnN0IExWTj1bIuS4jeaYjiIsIuacquWLneWIqSIsIjHli50iLCIy5YudIiwiM+WLnSIsIk9QIl07CiBmdW5jdGlvbiBleHRyYVRhZ3ModGFncyxyLHN0b3JlLHJhY2UpewogIGNvbnN0IHQ9dGFncy5zbGljZSgpLGg9c3RvcmUuaC5nZXQoci5ob3JzZSksTHQ9cmFjZS5sdmx8fDA7CiAgaWYoaCl7Y29uc3QgbGFzdD1oLnJ1bnMubGVuZ3RoP2gucnVuc1toLnJ1bnMubGVuZ3RoLTFdOm51bGw7CiAgIGlmKGxhc3QmJmxhc3RbNF0+MCYmTHQ+MCYmbGFzdFs0XSE9PUx0KXQudW5zaGlmdChsYXN0WzRdPEx0P3t0OmDmmIfntJrvvIgke0xWTltsYXN0WzRdXX3ihpIke0xWTltMdF1977yJYCxjOiJvIn06e3Q6YOmZjee0mu+8iCR7TFZOW2xhc3RbNF1dfeKGkiR7TFZOW0x0XX3vvIlgLGM6ImIifSk7CiAgIGlmKGgubHYmJmgubHZbLTFdKXQucHVzaCh7dDoi5Zyw5pa544Gn44Gu5Ye66LWw44GC44KK77yI5Ymy5byV6KmV5L6h77yJIixjOiJnIn0pfQogIHJldHVybiB0fQogLyog44Op44Oz44Kv77ya56m044K+44O844Oz44Gu5bmz5Z2H44Gr5a++44GZ44KL5YCN546H44GnIFMvQS9CL0PvvIjlsaXmrbTjgYwx6LWw5Lul5LiL44GvQuOBvuOBp++8iSAqLwogY29uc3QgQVZHX0hPTEU9e29kZHM6LjA5MSxwcm94eTouMTE1fTsKIGZ1bmN0aW9uIHJhdGluZyhwYyxtb2RlLG4pe2NvbnN0IHI9cGMvQVZHX0hPTEVbbW9kZT09PSJvZGRzIj8ib2RkcyI6InByb3h5Il07bGV0IGs9cj49Mi4yPyJTIjpyPj0xLjc/IkEiOnI+PTEuMz8iQiI6IkMiO2lmKG48MiYmKGs9PT0iUyJ8fGs9PT0iQSIpKWs9IkIiO3JldHVybiBrfQogLyog55qE5Lit546H6YeN6KaW77ya5a6f57i+M+i1sOS7peS4iuODu+ODqeODs+OCr1MvQeODu++8iOOCquODg+OCuuOBjOWIhuOBi+OCi+OBqOOBjeOBr++8ieWNmOWLnTMw5YCN5pyq5rqA44Gu5aSn56m044KS6Zmk44GP44CC6YGO5Y6744Gu5qSc6Ki844Gn44CB55qE5Lit546H44GM5LiK44GM44KK44CB5Zue5Y+O546H44GM5pyA5oKq44Gu5aSn56m044KS6YG/44GR44KJ44KM44GfICovCiBjb25zdCBGT0NVU19NQVhfT0REUz0zMDsKIGNvbnN0IEZPQ1VTPXsib2RkcyI6eyJuIjozNjI1LCJoaXQiOjAuMjMyLCJiYXNlSGl0IjowLjE3MiwicGVyRGF5IjoxMy42fSwicHJveHkiOnsibiI6NDAyNSwiaGl0IjowLjI3MiwiYmFzZUhpdCI6MC4yMTcsInBlckRheSI6MTUuMX19OyAgIC8vIDIwMjTlubTku6XpmY3jga7mpJzoqLzvvJrnmoTkuK3njofvvIhiYXNlSGl0PeW+k+adpeOBrjHkvY3lgJnoo5zvvInjg7vplovlgqzml6XjgYLjgZ/jgorjga7poK3mlbAKIGZ1bmN0aW9uIHBpY2tGb2N1cyhyZXMsayl7cmV0dXJuIHJlcy5maWx0ZXIoeD0+eC5ob2xlJiZ4Lm4+PTMmJihyYXRpbmcoeC5wYyx4Lm1vZGUseC5uKT09PSJTInx8cmF0aW5nKHgucGMseC5tb2RlLHgubik9PT0iQSIpJiYoeC5vZGQ9PW51bGx8fHgub2RkPEZPQ1VTX01BWF9PRERTKSkuc29ydCgoYSxiKT0+Yi5wLWEucCkuc2xpY2UoMCxrKX0KIC8qIOeptOmmrOWAmeijnO+8muWun+e4vuOBruOBguOCi+mmrO+8iDPotbDku6XkuIrvvInjgaDjgZHjgpLjgIHlpb3otbDnjofjga7pq5jjgYTpoIbjgasgayDpoK3jgILlsaXmrbTjga7kuY/jgZfjgYTppqzjga/lkIzngrnjgavjgarjgorjgoTjgZnjgY/jgIHpoIbkvY3jgavmhI/lkbPjgYzjgarjgYTjgZ/jgoHlr77osaHlpJYgKi8KIGZ1bmN0aW9uIHBpY2socmVzLGspe3JldHVybiByZXMuZmlsdGVyKHg9PnguaG9sZSYmeC5uPj0zKS5zb3J0KChhLGIpPT5iLnAtYS5wKS5zbGljZSgwLGspfQogZnVuY3Rpb24gYW5hbHl6ZShyYWNlLHN0b3JlLG9kZHMsY29tcCxwb3BBcnIpewogIGNvbnN0IFI9cmFjZS5ydW5uZXJzLE49Ui5sZW5ndGg7CiAgY29uc3Qgc2M9Ui5tYXAocj0+aG9yc2VTY29yZShyLHN0b3JlLHJhY2UsTixjb21wKSk7CiAgY29uc3QgZHo9Ui5tYXAocj0+Z3JhZGVBZGoocixzdG9yZSxyYWNlLGNvbXApKTsKICBjb25zdCB6YzA9TU9ERUwuY29yZT9SLm1hcChyPT5tb2RlbFooImNvcmUiLGZlYXRzKHIsc3RvcmUscmFjZSxOLGZhbHNlKSkpOnNjLm1hcCh4PT54LnopO2NvbnN0IHpjPXpjMC5tYXAoKHosaSk9PnorZHpbaV0pOwogIGNvbnN0IHA9bm9ybWFsaXplVG9wMyh6YyxNYXRoLm1pbigzLE4pKTsKICBsZXQgbWt0PW51bGwscG9wPW51bGwsbW9kZT0icHJveHkiOwogIGlmKG9kZHMmJm9kZHMubGVuZ3RoPT09TiYmb2Rkcy5ldmVyeShvPT5vPjEpKXtta3Q9dG9wM0Zyb21XaW4ob2Rkcy5tYXAobz0+MS9vKSk7cG9wPW9kZHMubWFwKG89PjErb2Rkcy5maWx0ZXIoeD0+eDxvKS5sZW5ndGgpO21vZGU9Im9kZHMifQogIGVsc2UgaWYocG9wQXJyJiZwb3BBcnIubGVuZ3RoPT09TiYmcG9wQXJyLmV2ZXJ5KHg9Png+MCkpe3BvcD1wb3BBcnIuc2xpY2UoKTttb2RlPSJvZGRzIn0gLy8g5a6f6Zqb44Gu5Lq65rCX6aCG5L2N44Gg44GR5YiG44GL44KL44Go44GN77yI57WQ5p6c44Oa44O844K455Sx5p2l77yJCiAgZWxzZXsgLy8g44Kq44OD44K644KC5Lq65rCX44KC44Gq44GE44Go44GN77ya6aiO5omL5oiQ57i+44G+44Gn5ZCr44KB44Gf44K544Kz44Ki44Gu6aCG5L2N44KS44CM5Lq65rCX44Gu5Luj55CG44CN44Gr44GZ44KL77yI5a6f6Zqb44Gu5Lq65rCX44Go44Gu55u46ZaiIDAuNTXihpIwLjY377yJCiAgIGNvbnN0IHB4PU1PREVMLmZ1bGw/Ui5tYXAocj0+bW9kZWxaKCJmdWxsIixmZWF0cyhyLHN0b3JlLHJhY2UsTix0cnVlKSkpOlIubWFwKHI9PmhvcnNlU2NvcmUocixzdG9yZSxyYWNlLE4se2pvY2tleTp0cnVlLGxheW9mZjpmYWxzZX0pLnopO2NvbnN0IHB4Mj1weC5tYXAoKHYsaSk9PnYrZHpbaV0pO3BvcD1weDIubWFwKHY9PjErcHgyLmZpbHRlcih5PT55PnYpLmxlbmd0aCl9CiAgY29uc3QgcmFuaz1wLm1hcCh2PT4xK3AuZmlsdGVyKHg9Png+dikubGVuZ3RoKTsKICBjb25zdCBjdXQ9TWF0aC5tYXgoNSxNYXRoLmNlaWwoTiouNCkpOwogIHJldHVybiBSLm1hcCgocixpKT0+KHtpLG5vOnIubnVtfHxpKzEsbmFtZTpyLm5hbWV8fHIuaG9yc2UscDpwW2ldLHBjOmNhbGliRm9yKHBbaV0sbW9kZSksbW9kZSwKICAgam46KHN0b3JlLmpvY2tleShyLmpvY2tleSl8fHtuOjB9KS5uLHJhbms6cmFua1tpXSxwb3A6cG9wW2ldLGJhc2U6TWF0aC5taW4oLjUsMy9OKSwKICAgb2RkOihvZGRzJiZvZGRzLmxlbmd0aD09PU4mJm9kZHMuZXZlcnkobz0+bz4xKSk/b2Rkc1tpXTpudWxsLAogICBjYXJlZXI6KCgpPT57Y29uc3QgaD1zdG9yZS5oLmdldChyLmhvcnNlKTtyZXR1cm4gaD97bjpoLm4sdDM6aC50b3AzLHdpbjpoLndpbn06bnVsbH0pKCksCiAgIHJlY2VudDooKCk9Pntjb25zdCBoPXN0b3JlLmguZ2V0KHIuaG9yc2UpO3JldHVybiBoP2gucnVucy5tYXAoeD0+eFsxXSk6W119KSgpLAogICBqbmFtZTpyLmpuYW1lfHwiIixqc3RhdDooKCk9Pntjb25zdCBqPXN0b3JlLmpvY2tleShyLmpvY2tleSk7cmV0dXJuIGomJmoubj49MT97bjpqLm4scmF0ZTpqLnRvcDMvai5ufTpudWxsfSkoKSwKICAgaG9sZTpOPj02JiZwb3BbaV0+PWN1dCxta3Q6bWt0P21rdFtpXTpudWxsLHZhbHVlOm1rdD9jYWxpYkZvcihwW2ldLCJvZGRzIikvbWt0W2ldOm51bGwsCiAgIGR6OmR6W2ldLHRhZ3M6Z3JhZGVUYWdzKGV4dHJhVGFncyhzY1tpXS50YWdzLHIsc3RvcmUscmFjZSksZHpbaV0scmFjZSksY29uZjpzY1tpXS5jb25mLG46c2NbaV0ubixjdXR9KSk7CiB9CgogLyogPT09PT0g6YmE5p2/6Lu46aas44O75rOi5Lmx5bqm77yI56m06aas5LqI5oOz44Go44Gv5Yil44Gu6KiI566X44CC5L+C5pWw44GvIHRvb2xzL2F4aXNfdXBzZXRfc3R1ZHkuanMg44Gn5a2m57+S44CBMjAyNOW5tOS7pemZjeOBruacquWtpue/kuacn+mWk+OBp+aknOiovO+8iSA9PT09PSAqLwogY29uc3QgQVhJUz17IndQIjpbMC4wNTE5MywxLjAxNDgzLDAuMDUxNDgsLTAuMjA2NzYsLTAuNTMyMTYsMC45MTQzNywtMC40ODQ2NCwtMC4zMjExNSwtMC41NjgwMiwtMC41NTEzNSwwLjE3MzQ1LDEuMDk3NCwtMC4yODQwNywtMC4xMDM5NywtMC4yMTYxNywtMC4zNDY2OCwwLjE1OTEzLDAuMjIxOTYsLTAuMzg3MzIsLTAuMzQ2NTgsMC4wMDM3LC0wLjU2NjQ2XSwid08iOlswLjU0MjU5LDAuMTU2NjEsMC4wNTQxNCwtMC4wNDM3MSwtMC4xNDUyNCwwLjEzMTcxLC0wLjE0MTc4LC0wLjE2MjYzLDAuMDUzMTYsLTAuMDIwOTcsMC4wMDM5LC0wLjI5ODY1LC0wLjMyMzIxLC0wLjAxMzY1LC0wLjA5NTE5LC0wLjA3ODE4LDAuMDAwNiwtMC4wMjI5MSwtMC4xMTIxMywwLjAxNzgxLC0wLjA0NzQ1LC0wLjEwODUyLDAuMjU3MjEsMC42MzA3MV0sInVwc2V0Ijp7InRociI6MTUsIm1vZGVscyI6eyJwcm94eSI6WzIuMjQ1NTksMC42Mzg0MSwtMC4wNzA4LC0wLjA4MTYxLC0wLjA3NzQzLDAuMDkxMzcsMC4xMzg0NywwLjAwMjc5LC0wLjM4OTE5LC0wLjY0MjE3LC0wLjU1MzgxLC0wLjAxODM3LC0wLjQ0MzE3LC0wLjc2ODI1LC0wLjUyMzkzLC0yLjczNTYxLC0wLjE0OTA5LDAuMTE0NzddLCJvZGRzIjpbLTAuNzIzOTYsMC40MjgwOCwtMC4wNzQ5OSwtMC4wNjE1NCwtMC4wMDY3NSwwLjA3MjQzLDAuMDcwODUsLTAuMDQ5NzQsLTAuMTU1MjgsLTAuMzI1MTYsLTAuNDE4MjYsLTAuMzEzNTEsMC4yMDc1NywtMC4yMzksLTAuMjc5MDEsLTEuODIxMDgsLTAuMDA4NTIsMC4wODM5OSwwLjE1MDI0LDAuMzUyNDIsLTIuMDM4MzksMi44NTY2OCwwLjIyOTI5LDAuNzIwODQsLTEuOTc3OTddfSwiZ3JhZGVzIjp7InByb3h5Ijp7ImN1dHMiOltbIlNTUyIsMC41NTAzN10sWyJTUyIsMC40ODU1XSxbIlMiLDAuNDA0MjRdLFsiQSIsMC4yOTg4XSxbIkIiLDAuMTg5NTddLFsiQyIsMC4wMDYyOV1dLCJyYXRlcyI6eyJTU1MiOjAuNTc0LCJTUyI6MC41MDksIlMiOjAuNDMzLCJBIjowLjM0NywiQiI6MC4yNDQsIkMiOjAuMDg5fSwiYXZnUyI6eyJTU1MiOjE3LjIsIlNTIjoxNS4zLCJTIjoxNC4yLCJBIjoxMy4xLCJCIjoxMS44LCJDIjo5Ljh9fSwib2RkcyI6eyJjdXRzIjpbWyJTU1MiLDAuNjA5NjhdLFsiU1MiLDAuNTE1OTVdLFsiUyIsMC40MDg1NF0sWyJBIiwwLjI4NzY3XSxbIkIiLDAuMTczNTldLFsiQyIsMC4wMDc2OF1dLCJyYXRlcyI6eyJTU1MiOjAuNjc5LCJTUyI6MC41OTgsIlMiOjAuNDU1LCJBIjowLjM1MiwiQiI6MC4yNDYsIkMiOjAuMDc5fSwiYXZnUyI6eyJTU1MiOjE4LjUsIlNTIjoxNi40LCJTIjoxNC41LCJBIjoxMy4zLCJCIjoxMS44LCJDIjo5LjZ9fX19LCJiYW5kcyI6eyLpiYTmnb8iOnsibG8iOjAuOTIsImhpIjoxLCJuIjoxNjYsInJhdGUiOjAuOTYzOSwibG85NSI6MC45MzU1LCJuMiI6ODcsInJhdGUyIjowLjk3NywicGVyRGF5IjowLjYyfSwi5rqW6YmE5p2/Ijp7ImxvIjowLjg4LCJoaSI6MC45MiwibiI6Mjc5LCJyYXRlIjowLjg4NTMsImxvOTUiOjAuODQ3OSwibjIiOjEzOSwicmF0ZTIiOjAuODk5MywicGVyRGF5IjoxLjA0fSwi5aCF6Lu4Ijp7ImxvIjowLjg0LCJoaSI6MC44OCwibiI6NDc0LCJyYXRlIjowLjg0MTgsImxvOTUiOjAuODA4OSwibjIiOjIyNiwicmF0ZTIiOjAuODQwNywicGVyRGF5IjoxLjc4fX19OwogZnVuY3Rpb24gYXhpc1Byb2JzKHJhY2Usc3RvcmUsb2Rkcyl7CiAgY29uc3QgUj1yYWNlLnJ1bm5lcnMsTj1SLmxlbmd0aCx4Yz1SLm1hcChyPT5mZWF0cyhyLHN0b3JlLHJhY2UsTixmYWxzZSkpOwogIGNvbnN0IHBQPW5vcm1hbGl6ZVRvcDMoeGMubWFwKHg9PmRvdChBWElTLndQLHgpKSxNYXRoLm1pbigzLE4pKTsKICBsZXQgcE89bnVsbDsKICBpZihvZGRzJiZvZGRzLmxlbmd0aD09PU4mJm9kZHMuZXZlcnkobz0+bz4xKSl7CiAgIGNvbnN0IGludj1vZGRzLm1hcChvPT4xL28pLFQ9aW52LnJlZHVjZSgoYSxiKT0+YStiLDApLHB3PWludi5tYXAodj0+di9UKSxtMz10b3AzRnJvbVdpbihvZGRzLm1hcChvPT4xL28pKTsKICAgcE89bm9ybWFsaXplVG9wMyh4Yy5tYXAoKHgsaSk9PmRvdChBWElTLndPLFsuLi54LE1hdGgubG9nKHB3W2ldKSxsb2dpdChNYXRoLm1pbiguOTgsbTNbaV0pKV0pKSxNYXRoLm1pbigzLE4pKX0KICByZXR1cm57cFAscE8seGN9fQogLyog6YmE5p2/6Lu46aas77ya44Kq44OD44K644GM44GC44KL44Os44O844K544Gg44GR44CC5LqI5ris56K6546H44Gu5Yy65YiG44GU44Go44Gr44CB6YGO5Y6744Gu5a6f6Zqb44GuM+edgOWGheeOh+OCkua3u+OBiOOCiyAqLwogZnVuY3Rpb24gYXhpc1BpY2tzKHJhY2Usc3RvcmUsb2RkcyxhcCl7CiAgYXA9YXB8fGF4aXNQcm9icyhyYWNlLHN0b3JlLG9kZHMpO2lmKCFhcC5wTylyZXR1cm4gbnVsbDsKICBjb25zdCBvdXQ9W107YXAucE8uZm9yRWFjaCgocCxpKT0+ewogICBmb3IoY29uc3QgayBvZiBbIumJhOadvyIsIua6lumJhOadvyIsIuWghei7uCJdKXtjb25zdCBiPUFYSVMuYmFuZHNba107aWYocD49Yi5sbyYmcDwoaz09PSLpiYTmnb8iPzEuMDE6Yi5oaSkpe291dC5wdXNoKHtpLHAsdGllcjprLHJhdGU6Yi5yYXRlLGxvOTU6Yi5sbzk1LG46Yi5ufSk7YnJlYWt9fX0pOwogIHJldHVybiBvdXQuc29ydCgoYSxiKT0+Yi5wLWEucCl9CiAvKiDms6LkubHluqbvvJpTU1PjgJxD44CCM+edgOWGheOBruS6uuawl+OBruWQiOioiOOBjDE15Lul5LiK44Gr44Gq44KL56K6546H44Gn562J57Sa44Gl44GRICovCiBmdW5jdGlvbiB1cHNldEZlYXR1cmVzKHJhY2Usc3RvcmUsb2RkcyxhcCl7CiAgYXA9YXB8fGF4aXNQcm9icyhyYWNlLHN0b3JlLG9kZHMpOwogIGNvbnN0IFI9cmFjZS5ydW5uZXJzLE49Ui5sZW5ndGgscHM9YXAucFAuc2xpY2UoKS5zb3J0KChhLGIpPT5iLWEpOwogIGNvbnN0IG5zPVIubWFwKHI9Pntjb25zdCBoPXN0b3JlLmguZ2V0KHIuaG9yc2UpO3JldHVybiBoP2gubjowfSksbW9udGg9TnVtYmVyKFN0cmluZyhyYWNlLmRhdGUpLnNsaWNlKDUsNykpfHwwLEw9cmFjZS5sdmx8fDA7CiAgY29uc3QgZj1bMSxOLzE2LEw9PT0xPzE6MCxMPT09Mj8xOjAsTD09PTM/MTowLEw9PT00PzE6MCxMPT09NT8xOjAscmFjZS5zdXJmPT09MT8xOjAsKHJhY2UuZGlzdHx8MCkvMjAwMCwKICAgbnMuZmlsdGVyKG49Pm49PT0wKS5sZW5ndGgvTixucy5maWx0ZXIobj0+bjwzKS5sZW5ndGgvTixucy5yZWR1Y2UoKGEsbik9PmErTWF0aC5sb2coMStuKSwwKS9OLzMsCiAgIHBzWzBdLHBzWzFdLHBzWzJdLHBzLnJlZHVjZSgoYSxwKT0+YStwKnAsMCkscHMuZmlsdGVyKHA9PnA+LjUpLmxlbmd0aC8zLG1vbnRoPj02JiZtb250aDw9OT8xOjBdOwogIGxldCBtb2RlPSJwcm94eSI7CiAgaWYob2RkcyYmb2Rkcy5sZW5ndGg9PT1OJiZvZGRzLmV2ZXJ5KG89Pm8+MSkpewogICBjb25zdCBpbnY9b2Rkcy5tYXAobz0+MS9vKSxUPWludi5yZWR1Y2UoKGEsYik9PmErYiwwKSxwdz1pbnYubWFwKHY9PnYvVCkuc29ydCgoYSxiKT0+Yi1hKSxvZD1vZGRzLnNsaWNlKCkuc29ydCgoYSxiKT0+YS1iKTsKICAgY29uc3QgZW50PS1wdy5yZWR1Y2UoKGEscCk9PmErcCpNYXRoLmxvZyhwKSwwKS9NYXRoLmxvZyhOKTsKICAgZi5wdXNoKHB3WzBdLHB3WzFdLHB3WzBdK3B3WzFdK3B3WzJdLGVudCxNYXRoLmxvZyhvZFswXSksTWF0aC5sb2cob2RbMV0pLG9kLmZpbHRlcihvPT5vPDEwKS5sZW5ndGgvTik7bW9kZT0ib2RkcyJ9CiAgcmV0dXJue2YsbW9kZSxwMDpzaWdtb2lkKGRvdChBWElTLnVwc2V0Lm1vZGVsc1ttb2RlXSxmKSl9fQogZnVuY3Rpb24gdXBzZXRHcmFkZShyYWNlLHN0b3JlLG9kZHMsYXApewogIGNvbnN0IHU9dXBzZXRGZWF0dXJlcyhyYWNlLHN0b3JlLG9kZHMsYXApLG1vZGU9dS5tb2RlLHA9dS5wMCxHPUFYSVMudXBzZXQuZ3JhZGVzW21vZGVdOwogIGxldCBncmFkZT0iQyI7Zm9yKGNvbnN0IFtnLGNdIG9mIEcuY3V0cyl7aWYocD49Yyl7Z3JhZGU9ZzticmVha319CiAgcmV0dXJue2dyYWRlLHAsbW9kZSxyYXRlOkcucmF0ZXNbZ3JhZGVdLGF2Z1M6Ry5hdmdTW2dyYWRlXX19CgogLyog5omV5oi744Gk44GN5pmC57O75YiX44OQ44OD44Kv44OG44K544OI44CCcmFjZXMg44Gv5pel5LuY5piH6aCGIFt7aWQsZGF0ZSxyb3dzfV3jgIFwYXlCeUlkIOOBryB7cmFjZUlkOntwbGFjZTpbe251bWJlcix5ZW59XX1944CCCiAgICDnqbTjgr7jg7zjg7Pjga/lrp/jgqrjg4PjgrrpoIbkvY3jgaflrprnvqnvvIjjg4Tjg7zjg6vjga7jgqrjg4PjgrrlhaXlipvjg6Ljg7zjg4njgajlkIzjgZjnirbms4HvvInjgILlkITjg6zjg7zjgrkxMDDlhobjgZrjgaTos7zlhaXjgIIgKi8KIGZ1bmN0aW9uIGJhY2t0ZXN0KHJhY2VzLHBheUJ5SWQsb3B0cyl7CiAgb3B0cz1vcHRzfHx7fTtjb25zdCBTVEFSVD1vcHRzLnN0YXJ0fHwiIixTUExJVD1vcHRzLnNwbGl0fHwiIixPT1M9b3B0cy5vb3N8fCIiLFBST1hZPSEhb3B0cy5wcm94eSxNSU5HPU51bWJlcihvcHRzLm1pbkdyZCl8fDAsX2dPbj1HUkFERS5vbjtHUkFERS5vbj0hb3B0cy5ncmFkZU9mZjsKICBjb25zdCBuYW1lcz1bInRvcDEiLCJ0b3AyIiwidG9wMyIsImFsbEhvbGUiLCJ2YWx1ZSIsImF4aXMiLCJmb2N1cyJdLHBlcj1bImFsbCIsIkEiLCJCIiwiQyJdOwogIGNvbnN0IFM9e307Zm9yKGNvbnN0IG4gb2YgbmFtZXMpe1Nbbl09e307Zm9yKGNvbnN0IHAgb2YgcGVyKVNbbl1bcF09e2JldHM6MCxoaXRzOjAscmV0OjAsc3E6MH19CiAgY29uc3QgU0VHPXt9OyAgIC8vIDHkvY3lgJnoo5zjga7mnaHku7bliKXvvIjlhajmnJ/plpPvvI/liY3ljYrvvI/lvozljYrvvIkKICBjb25zdCBzdG9yZT1uZXcgU3RvcmUoKTtsZXQgdXNlZD0wOwogIGNvbnN0IGFkZD0obixwLGhpdCx5ZW4pPT57Y29uc3QgeD1TW25dW3BdO3guYmV0cysrO2lmKGhpdCl4LmhpdHMrKzt4LnJldCs9eWVuO3guc3ErPXllbip5ZW59OwogIGNvbnN0IGFkZFNlZz0obGFiZWwscCx5ZW4pPT57Y29uc3QgZz1TRUdbbGFiZWxdPVNFR1tsYWJlbF18fHthbGw6e246MCxoOjAscjowLHE6MH0sQTp7bjowLGg6MCxyOjAscTowfSxCOntuOjAsaDowLHI6MCxxOjB9fTtmb3IoY29uc3QgayBvZiBbImFsbCIscF0pe2NvbnN0IHg9Z1trXTt4Lm4rKztpZih5ZW4+MCl4LmgrKzt4LnIrPXllbjt4LnErPXllbip5ZW59fTsKICBjb25zdCBBVj1QUk9YWT8uMTE1Oi4wOTE7CiAgZm9yKGNvbnN0IHJjIG9mIHJhY2VzKXsKICAgLy8g5omV5oi744GuSUTjga/jgIzml6Xku5gt6ZaL5YKs5aC0LVLnlarlj7fjgI3jgILjg5Djg4Pjgq/jgqLjg4Pjg5fjga4xMuahgUlE44Go44KC44CB5ZCM44GY5b2i5byP44GuSUTjgajjgoLntZDjgbPku5jjgZHjgosKICAgY29uc3Qgdk9mPS9eXGR7MTJ9JC8udGVzdChyYy5pZCk/cmMuaWQuc2xpY2UoNCw2KTpTdHJpbmcocmMuaWQpLnNwbGl0KCItIilbM118fCIiLHJPZj1OdW1iZXIoL15cZHsxMn0kLy50ZXN0KHJjLmlkKT9yYy5pZC5zbGljZSgxMCwxMik6U3RyaW5nKHJjLmlkKS5zcGxpdCgiLSIpWzRdfHwwKTsKICAgY29uc3QgcGF5PXBheUJ5SWRbcmMuaWRdfHxwYXlCeUlkW2Ake3JjLmRhdGV9LSR7dk9mfS0ke1N0cmluZyhyT2YpLnBhZFN0YXJ0KDIsIjAiKX1gXTsKICAgaWYocGF5JiZwYXkucGxhY2UmJnBheS5wbGFjZS5sZW5ndGgmJnJjLmRhdGU+PVNUQVJUJiYoIU1JTkd8fCgocmMucm93c1swXSYmcmMucm93c1swXS5ncmQpfHwwKT49TUlORykpewogICAgLy8g5Ye66LWw6KGo44Go5ZCM44GY6aas55Wq6aCG44Gr5Lim44G544KL77yI5ZCM54K544Gu44Go44GN44Gu5Lim44Gz44Gn552A6aCG44GM5ryP44KM44Gq44GE44KI44GG44Gr77yJCiAgICBjb25zdCBSPXJjLnJvd3MuZmlsdGVyKHI9PnIuaG9yc2UmJnIuZmluaXNoIT1udWxsKS5zb3J0KChhLGIpPT4oYS5udW18fDApLShiLm51bXx8MCkpOwogICAgY29uc3QgaGFzT2Rkcz1SLmxlbmd0aD49NiYmUi5ldmVyeShyPT5yLm9kZHM+MSksaGFzUG9wPVIubGVuZ3RoPj02JiZSLmV2ZXJ5KHI9PnIucG9wPjApOwogICAgaWYoUFJPWFk/Ui5sZW5ndGg+PTY6KGhhc09kZHN8fGhhc1BvcCkpewogICAgIGNvbnN0IHJhY2U9e2RhdGU6cmMuZGF0ZSxzdXJmOlJbMF0uc3VyZixkaXN0OlJbMF0uZGlzdCxsdmw6UlswXS5sdmx8fDAsZ3JkOlJbMF0uZ3JkfHwwLHJ1bm5lcnM6Un07CiAgICAgY29uc3QgcmVzPVBST1hZP2FuYWx5emUocmFjZSxzdG9yZSxudWxsKTooaGFzT2Rkcz9hbmFseXplKHJhY2Usc3RvcmUsUi5tYXAocj0+ci5vZGRzKSk6YW5hbHl6ZShyYWNlLHN0b3JlLG51bGwsbnVsbCxSLm1hcChyPT5yLnBvcCkpKTsKICAgICBjb25zdCB5ZW49bmV3IE1hcChwYXkucGxhY2UubWFwKHg9Plt4Lm51bWJlcix4Lnllbl0pKTsKICAgICBjb25zdCBob2xlPXJlcy5maWx0ZXIoeD0+eC5ob2xlKS5zb3J0KChhLGIpPT5iLnAtYS5wKTsKICAgICBpZihob2xlLmxlbmd0aCl7CiAgICAgIHVzZWQrKztjb25zdCBwcj1TUExJVD8ocmMuZGF0ZTxTUExJVD8iQSI6IkIiKToiQSI7CiAgICAgIGNvbnN0IGJ1eT0obixsaXN0KT0+e2Zvcihjb25zdCB4IG9mIGxpc3Qpe2NvbnN0IHk9eWVuLmdldChSW3guaV0ubnVtKXx8MDthZGQobiwiYWxsIix5PjAseSk7YWRkKG4scHIseT4wLHkpO2lmKE9PUyYmcmMuZGF0ZT49T09TKWFkZChuLCJDIix5PjAseSl9fTsKICAgICAgYnV5KCJmb2N1cyIscGlja0ZvY3VzKHJlcywxKSk7CiAgICAgIGJ1eSgidG9wMSIscGljayhyZXMsMSkpO2J1eSgidG9wMiIscGljayhyZXMsMikpO2J1eSgidG9wMyIscGljayhyZXMsMykpO2J1eSgiYWxsSG9sZSIsaG9sZSk7CiAgICAgIGlmKCFQUk9YWSlidXkoInZhbHVlIixob2xlLmZpbHRlcih4PT54LnZhbHVlPj0xLjMpKTsKICAgICAgaWYoIVBST1hZJiZoYXNPZGRzKXtjb25zdCBhcD1heGlzUHJvYnMocmFjZSxzdG9yZSxSLm1hcChyPT5yLm9kZHMpKTtpZihhcC5wTylidXkoImF4aXMiLGFwLnBPLm1hcCgocCxpKT0+KHtpLHB9KSkuZmlsdGVyKHg9PngucD49QVhJUy5iYW5kc1si6YmE5p2/Il0ubG8pKX0KICAgICAgY29uc3QgdD1waWNrKHJlcywxKVswXTsKICAgICAgaWYodCl7Y29uc3QgeT15ZW4uZ2V0KFJbdC5pXS5udW0pfHwwLHI9dC5wYy9BVixOPVIubGVuZ3RoOwogICAgICAgY29uc3QgcmFuaz0ocj49Mi4yPyJTIjpyPj0xLjc/IkEiOnI+PTEuMz8iQiI6IkMiKTsKICAgICAgIGFkZFNlZygi44Op44Oz44KvIisodC5uPDImJihyYW5rPT09IlMifHxyYW5rPT09IkEiKT8iQiI6cmFuaykscHIseSk7CiAgICAgICBhZGRTZWcoTjw9MTA/IumgreaVsCDjgJwxMCI6Tjw9MTQ/IumgreaVsCAxMeOAnDE0Ijoi6aCt5pWwIDE144CcIixwcix5KTsKICAgICAgIGFkZFNlZyhyYWNlLnN1cmY9PT0xPyLoip0iOnJhY2Uuc3VyZj09PTI/IuODgOODvOODiCI6IuOBneOBruS7liIscHIseSk7CiAgICAgICBhZGRTZWcocmFjZS5sdmw+MD8i44Kv44Op44K5ICIrTFZOW3JhY2UubHZsXToi44Kv44Op44K5IOS4jeaYjiIscHIseSk7CiAgICAgICBhZGRTZWcodC5uPj01PyLlrp/nuL4gNei1sOS7peS4iiI6dC5uPj0zPyLlrp/nuL4gM+OAnDTotbAiOiLlrp/nuL4gM+i1sOacqua6gCIscHIseSk7CiAgICAgICBpZighUFJPWFkmJnQub2RkKXtjb25zdCBvPXQub2RkO2FkZFNlZyhvPDg/IuWNmOWLnSDjgJw45YCNIjpvPDE1PyLljZjli50gOOOAnDE15YCNIjpvPDMwPyLljZjli50gMTXjgJwzMOWAjSI6bzw2MD8i5Y2Y5YudIDMw44CcNjDlgI0iOiLljZjli50gNjDlgI3jgJwiLHByLHkpOwogICAgICAgIGlmKGhhc09kZHMpe2NvbnN0IHVnPXVwc2V0R3JhZGUocmFjZSxzdG9yZSxSLm1hcChyPT5yLm9kZHMpKTthZGRTZWcoIuazouS5seW6piAiK3VnLmdyYWRlLHByLHkpfX19CiAgICAgfQogICAgfQogICB9CiAgIGZvcihjb25zdCByIG9mIHJjLnJvd3Mpc3RvcmUuYWRkKHIpOwogIH0KICBjb25zdCBmaW49e307CiAgZm9yKGNvbnN0IG4gb2YgbmFtZXMpe2ZpbltuXT17fTtmb3IoY29uc3QgcCBvZiBwZXIpe2NvbnN0IHg9U1tuXVtwXTsKICAgaWYoIXguYmV0cyl7ZmluW25dW3BdPXtiZXRzOjB9O2NvbnRpbnVlfQogICBjb25zdCBtZWFuPXgucmV0L3guYmV0cyxzZD1NYXRoLnNxcnQoTWF0aC5tYXgoMCx4LnNxL3guYmV0cy1tZWFuKm1lYW4pKTsKICAgZmluW25dW3BdPXtiZXRzOnguYmV0cyxoaXRSYXRlOnguaGl0cy94LmJldHMscm9pOm1lYW4vMTAwLHNlOnNkL01hdGguc3FydCh4LmJldHMpLzEwMH19fQogIGNvbnN0IHNlZ3M9e307CiAgZm9yKGNvbnN0IFtrLGddIG9mIE9iamVjdC5lbnRyaWVzKFNFRykpe3NlZ3Nba109e307Zm9yKGNvbnN0IHAgb2YgWyJhbGwiLCJBIiwiQiJdKXtjb25zdCB4PWdbcF07CiAgIGlmKCF4Lm4pe3NlZ3Nba11bcF09e2JldHM6MH07Y29udGludWV9Y29uc3QgbWVhbj14LnIveC5uLHNkPU1hdGguc3FydChNYXRoLm1heCgwLHgucS94Lm4tbWVhbiptZWFuKSk7CiAgIHNlZ3Nba11bcF09e2JldHM6eC5uLGhpdFJhdGU6eC5oL3gubixyb2k6bWVhbi8xMDAsc2U6c2QvTWF0aC5zcXJ0KHgubikvMTAwfX19CiAgR1JBREUub249X2dPbjtyZXR1cm57cmFjZXM6dXNlZCxzdGF0czpmaW4sc2Vnc307CiB9CiByZXR1cm57dXBzZXRGZWF0dXJlcyxjbGVhblRyLEdSQURFLGdyYWRlVGllcixncmFkZUFkaixGT0NVUyxyYXRpbmcscGlja0ZvY3VzLEFYSVMsYXhpc1Byb2JzLGF4aXNQaWNrcyx1cHNldEdyYWRlLHBpY2ssZmVhdHMsTU9ERUwsRk4sRkosbGV2ZWxPZkxhYmVsLGxldmVsT2ZQcml6ZSxiYWNrdGVzdCxjYWxpYixjYWxpYkZvcixqbm4sbm4sdG9Sb3csY3N2Um93cyxTdG9yZSxhbmFseXplLGhvcnNlU2NvcmUsbm9ybWFsaXplVG9wMyx0b3AzRnJvbVdpbixzdXJmQ29kZSxwYXJzZURhdGV9Owp9KSgpOwoKCgovKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0KICog44Ki44OX44Oq5bGk77yI5YaN5qeL56+J77yJCiAqICDjg7vkv53lrZgv5YaN6ZaL44Gk44GN44Gu6YGO5Y6744OH44O844K/5Y+W5b6X44CB44OQ44OD44Kv44Ki44OD44OX44CB5qSc6Ki844Gv44CB5YuV5L2c56K66KqN5riI44G/44Gu5Yem55CG44KS44Gd44Gu44G+44G+5YaN5Yip55SoCiAqICDjg7vku4rpgLHmnKvjga7lj5blvpfjgIHpqI7miYvjg7voqr/mlZnluKvjga7nhaflkIjjgIHmnJ/lvoXlgKTjgIHotoXpiYTmnb/jgIHms6LkubHluqbjgIHlj5bjgorovrzjgb/lk4Hos6rjga7ooajnpLrjga/mlrDopo8KICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpjb25zdCAkPWlkPT5kb2N1bWVudC5nZXRFbGVtZW50QnlJZChpZCk7CmNvbnN0IGVzYz1zPT5TdHJpbmcocz8/IiIpLnJlcGxhY2UoL1smPD4iJ10vZyxtPT4oeyImIjoiJmFtcDsiLCI8IjoiJmx0OyIsIj4iOiImZ3Q7IiwnIic6IiZxdW90OyIsIiciOiImIzM5OyJ9W21dKSk7CmNvbnN0IHNsZWVwPShtcz0wKT0+bmV3IFByb21pc2Uocj0+c2V0VGltZW91dChyLG1zKSk7CmZ1bmN0aW9uIGJ1c3kob24sbXNnPSLlh6bnkIbkuK3igKYiKXskKCJidXN5Iikuc3R5bGUuZGlzcGxheT1vbj8iZmxleCI6Im5vbmUiOyQoImJ1c3lUZXh0IikudGV4dENvbnRlbnQ9bXNnfQpsZXQgREI9bnVsbCxTVE9SRT1udWxsLFNUT1JFX0tFWT0iIjsKY29uc3QgVkVOVUU9eyIwMSI6IuacreW5jCIsIjAyIjoi5Ye96aSoIiwiMDMiOiLnpo/ls7YiLCIwNCI6IuaWsOa9nyIsIjA1Ijoi5p2x5LqsIiwiMDYiOiLkuK3lsbEiLCIwNyI6IuS4reS6rCIsIjA4Ijoi5Lqs6YO9IiwiMDkiOiLpmKrnpZ4iLCIxMCI6IuWwj+WAiSJ9Owpjb25zdCBqc3RUb2RheT0oKT0+bmV3IERhdGUoRGF0ZS5ub3coKSs5KjM2MDBlMykudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKTsKY29uc3QgcGN0PSh4LGs9MCk9Png9PW51bGx8fCFOdW1iZXIuaXNGaW5pdGUoeCk/Ii0iOih4KjEwMCkudG9GaXhlZChrKSsiJSI7CgpmdW5jdGlvbiBvcGVuREIoKXtyZXR1cm4gbmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHI9aW5kZXhlZERCLm9wZW4oInVwc2V0X3Rvb2xfZGIiLDIpOwogci5vbnVwZ3JhZGVuZWVkZWQ9ZT0+e2NvbnN0IGQ9ZS50YXJnZXQucmVzdWx0O2lmKCFkLm9iamVjdFN0b3JlTmFtZXMuY29udGFpbnMoImZpbGVzIikpZC5jcmVhdGVPYmplY3RTdG9yZSgiZmlsZXMiKTtpZighZC5vYmplY3RTdG9yZU5hbWVzLmNvbnRhaW5zKCJtZXRhIikpZC5jcmVhdGVPYmplY3RTdG9yZSgibWV0YSIpO2lmKCFkLm9iamVjdFN0b3JlTmFtZXMuY29udGFpbnMoInBheSIpKWQuY3JlYXRlT2JqZWN0U3RvcmUoInBheSIpfTsKIHIub25zdWNjZXNzPSgpPT57REI9ci5yZXN1bHQ7b2soKX07ci5vbmVycm9yPSgpPT5uZyhyLmVycm9yKTtyLm9uYmxvY2tlZD0oKT0+bmcobmV3IEVycm9yKCLku5bjga7jgr/jg5bjgafkvb/nlKjkuK3jgafjgZkiKSl9KX0KY29uc3QgaWRiQWxsPSgpPT5uZXcgUHJvbWlzZSgob2ssbmcpPT57Y29uc3QgcT1EQi50cmFuc2FjdGlvbigiZmlsZXMiKS5vYmplY3RTdG9yZSgiZmlsZXMiKS5nZXRBbGwoKTtxLm9uc3VjY2Vzcz0oKT0+b2socS5yZXN1bHR8fFtdKTtxLm9uZXJyb3I9KCk9Pm5nKHEuZXJyb3IpfSk7CmNvbnN0IGlkYlB1dD0oayx2KT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHQ9REIudHJhbnNhY3Rpb24oImZpbGVzIiwicmVhZHdyaXRlIik7dC5vYmplY3RTdG9yZSgiZmlsZXMiKS5wdXQodixrKTt0Lm9uY29tcGxldGU9KCk9PnttYXJrRGlydHkoImZpbGVzIixrKTtvaygpfTt0Lm9uZXJyb3I9KCk9Pm5nKHQuZXJyb3IpfSk7CmNvbnN0IGlkYkNsZWFyPSgpPT5uZXcgUHJvbWlzZSgob2ssbmcpPT57Y29uc3QgdD1EQi50cmFuc2FjdGlvbigiZmlsZXMiLCJyZWFkd3JpdGUiKSxzdD10Lm9iamVjdFN0b3JlKCJmaWxlcyIpO3N0Lm9wZW5DdXJzb3IoKS5vbnN1Y2Nlc3M9ZT0+e2NvbnN0IGM9ZS50YXJnZXQucmVzdWx0O2lmKGMpe2lmKCFTdHJpbmcoYy5rZXkpLnN0YXJ0c1dpdGgoImxpdmU6Iikpe21hcmtEaXJ0eSgiZmlsZXMiLGMua2V5KTtjLmRlbGV0ZSgpfWMuY29udGludWUoKX19O3Qub25jb21wbGV0ZT1vazt0Lm9uZXJyb3I9KCk9Pm5nKHQuZXJyb3IpfSk7CgovKiDlj5bjgorovrzjgb/muIjjgb/jga7lhajooYzvvIjjg5Djg4Pjgq/jgqLjg4Pjg5dDU1bvvIvlj5blvpfmuIjjgb/jga7miJDnuL7vvInjgpLpoIbjgavmuKHjgZkgKi8KLyog5ZCM44GY44Os44O844K544GM44CBQ1NWKDEy5qGBSUQp44Go5Y+W5b6X44OH44O844K/KOaXpeS7mC3plovlgqzloLQtUinjga7kuKHmlrnjgavjgYLjgovjgajjgIHppqzjga7lh7rotbDlm57mlbDjgoTnm7Tov5Hjga7miJDnuL7jgYzkuozph43jgavjgarjgovjgIIKICAg5pel5LuY44O76ZaL5YKs5aC044O7UueVquWPt+OBp+WQjOOBmOODrOODvOOCueOCkuimi+WIhuOBkeOAgeacgOWIneOBq+iqreOCk+OBoOaWueOBoOOBkeOCkuS9v+OBhu+8iOWPluW+l+ODh+ODvOOCv+OCkuWFiOOBq+iqreOCgO+8neiqv+aVmeW4q+ODu+mmrOWgtOeKtuaFi+OBquOBqeOBjOixiuWvjOOBquaWueOCkuWEquWFiO+8iSAqLwpjb25zdCByYWNlS2V5PXI9PnIuZGF0ZSsifCIrdmVudWVPZklkKHIucmFjZUlkKSsifCIrcmFjZU5vT2ZJZChyLnJhY2VJZCk7CmNvbnN0IGZpbGVPcmRlcj1mcz0+ZnMuc2xpY2UoKS5zb3J0KChhLGIpPT4oYi5saXZlPzE6MCktKGEubGl2ZT8xOjApKTsKY2xhc3MgUmFjZURlZHVwZXsKIGNvbnN0cnVjdG9yKCl7dGhpcy5tPW5ldyBNYXAoKTt0aGlzLmR1cHM9bmV3IFNldCgpfQogc2tpcChyKXtjb25zdCBrPXJhY2VLZXkociksZj10aGlzLm0uZ2V0KGspO2lmKGY9PT11bmRlZmluZWQpe3RoaXMubS5zZXQoayxyLnJhY2VJZCk7cmV0dXJuIGZhbHNlfWlmKGYhPT1yLnJhY2VJZCl7dGhpcy5kdXBzLmFkZChrKTtyZXR1cm4gdHJ1ZX1yZXR1cm4gZmFsc2V9Cn0KYXN5bmMgZnVuY3Rpb24gZm9yRWFjaFJvdyhjYil7CiBjb25zdCBmcz1maWxlT3JkZXIoYXdhaXQgaWRiQWxsKCkpLGRkPW5ldyBSYWNlRGVkdXBlKCk7CiBmb3IobGV0IGk9MDtpPGZzLmxlbmd0aDtpKyspe2NvbnN0IGY9ZnNbaV07CiAgaWYoZi5saXZlKXtmb3IoY29uc3QgeCBvZiBmLnJvd3N8fFtdKXtjb25zdCByPWxpdmVSb3coeCk7aWYoIWRkLnNraXAocikpY2Iocil9fQogIGVsc2UgZm9yKGNvbnN0IG8gb2YgVUUuY3N2Um93cyhmLmNzdikpe2NvbnN0IHI9VUUudG9Sb3cobyk7aWYoIWRkLnNraXAocikpY2Iocil9CiAgaWYoaSUzPT09Milhd2FpdCBzbGVlcCgwKX0KIEZFX0RVUFM9ZGQuZHVwcy5zaXplOwp9CmxldCBGRV9EVVBTPTA7Ci8qIOODrOODvOOCuUlE44GL44KJ6ZaL5YKs5aC044O7UueVquWPt++8iDEy5qGB44GuSlJB5b2i5byP77yP5pel5LuYLemWi+WCrOWgtC1S5b2i5byP44Gu5Lih5a++5b+c77yJICovCmZ1bmN0aW9uIHZlbnVlT2ZJZChpZCl7cmV0dXJuIC9eXGR7MTJ9JC8udGVzdChpZCk/aWQuc2xpY2UoNCw2KTpTdHJpbmcoaWQpLnNwbGl0KCItIilbM118fCIifQpmdW5jdGlvbiByYWNlTm9PZklkKGlkKXtyZXR1cm4gTnVtYmVyKC9eXGR7MTJ9JC8udGVzdChpZCk/aWQuc2xpY2UoMTAsMTIpOlN0cmluZyhpZCkuc3BsaXQoIi0iKVs0XXx8MCl9CgovKiAtLS0g5Y+W44KK6L6844G/IC0tLSAqLwphc3luYyBmdW5jdGlvbiBpbXBvcnRGaWxlKGZpbGUpewogYnVzeSh0cnVlLCLjg5XjgqHjgqTjg6vjgpLoqq3jgb/ovrzjgb/kuK3igKZcbuWkp+OBjeOBhOODleOCoeOCpOODq+OBr+aVsOWNgeenkuOBi+OBi+OCiuOBvuOBmeOAgiIpO2F3YWl0IHNsZWVwKDMwKTsKIHRyeXsKICBjb25zdCB0ZXh0PWF3YWl0IGZpbGUudGV4dCgpO2xldCBpdGVtczsKICBpZigvXC5jc3YkL2kudGVzdChmaWxlLm5hbWUpKXtpdGVtcz1be3R5cGU6InJhY2UtcmVzdWx0cyIseWVhcjowLHBsYWNlOmZpbGUubmFtZSxjc3Y6dGV4dH1dfQogIGVsc2V7Y29uc3Qgaj1KU09OLnBhcnNlKHRleHQpO2l0ZW1zPUFycmF5LmlzQXJyYXkoaik/ajooai5maWxlc3x8W2pdKX0KICBpdGVtcz1pdGVtcy5maWx0ZXIoeD0+eCYmdHlwZW9mIHguY3N2PT09InN0cmluZyIpOwogIGlmKCFpdGVtcy5sZW5ndGgpdGhyb3cgbmV3IEVycm9yKCJjc3bjgpLlkKvjgoDjg4fjg7zjgr/jgYzopovjgaTjgYvjgorjgb7jgZvjgpPjgILjg5Djg4Pjgq/jgqLjg4Pjg5dKU09O44GL44CBQ1NW44KS6YG444KT44Gn44GP44Gg44GV44GE44CCIik7CiAgYXdhaXQgaWRiQ2xlYXIoKTtsZXQgbj0wOwogIGZvcihsZXQgaT0wO2k8aXRlbXMubGVuZ3RoO2krKyl7Y29uc3QgaXQ9aXRlbXNbaV07YXdhaXQgaWRiUHV0KGAke2l0LnllYXJ8fDB9OiR7aXQucGxhY2V9OiR7aX1gLHt5ZWFyOml0LnllYXIscGxhY2U6aXQucGxhY2UscGxhY2VOYW1lOml0LnBsYWNlTmFtZSxjc3Y6aXQuY3N2fSk7CiAgIG4rPU1hdGgubWF4KDAsaXQuY3N2LnNwbGl0KCJcbiIpLmxlbmd0aC0xKTskKCJidXN5VGV4dCIpLnRleHRDb250ZW50PWDkv53lrZjkuK3igKYgJHtpKzF9LyR7aXRlbXMubGVuZ3RofWA7YXdhaXQgc2xlZXAoMCl9CiAgU1RPUkU9bnVsbDtTVE9SRV9LRVk9IiI7CiAgJCgiZGF0YVN0YXR1cyIpLmlubmVySFRNTD1gPHNwYW4gY2xhc3M9Imdvb2QiPuWPluOCiui+vOOBv+WujOS6hu+8miR7aXRlbXMubGVuZ3RofeODleOCoeOCpOODq++8j+e0hCR7bi50b0xvY2FsZVN0cmluZygpfeihjDwvc3Bhbj5gOwogIGJrU2NoZWR1bGUoKTsKIH1jYXRjaChlKXskKCJkYXRhU3RhdHVzIikuaW5uZXJIVE1MPWA8c3BhbiBjbGFzcz0id2FybiI+5Y+W44KK6L6844G/44Ko44Op44O877yaJHtlc2MoZS5tZXNzYWdlfHxlKX08L3NwYW4+YH0KIGZpbmFsbHl7YnVzeShmYWxzZSl9Cn0KCmNvbnN0IHBheUFsbD0oKT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHE9REIudHJhbnNhY3Rpb24oInBheSIpLm9iamVjdFN0b3JlKCJwYXkiKS5nZXRBbGwoKTtxLm9uc3VjY2Vzcz0oKT0+b2socS5yZXN1bHR8fFtdKTtxLm9uZXJyb3I9KCk9Pm5nKHEuZXJyb3IpfSk7CmNvbnN0IHBheVB1dD0oayx2KT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHQ9REIudHJhbnNhY3Rpb24oInBheSIsInJlYWR3cml0ZSIpO3Qub2JqZWN0U3RvcmUoInBheSIpLnB1dCh2LGspO3Qub25jb21wbGV0ZT0oKT0+e21hcmtEaXJ0eSgicGF5IixrKTtvaygpfTt0Lm9uZXJyb3I9KCk9Pm5nKHQuZXJyb3IpfSk7CmNvbnN0IG1ldGFHZXQ9az0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHE9REIudHJhbnNhY3Rpb24oIm1ldGEiKS5vYmplY3RTdG9yZSgibWV0YSIpLmdldChrKTtxLm9uc3VjY2Vzcz0oKT0+b2socS5yZXN1bHQpO3Eub25lcnJvcj0oKT0+bmcocS5lcnJvcil9KTsKY29uc3QgbWV0YVB1dD0oayx2KT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHQ9REIudHJhbnNhY3Rpb24oIm1ldGEiLCJyZWFkd3JpdGUiKTt0Lm9iamVjdFN0b3JlKCJtZXRhIikucHV0KHYsayk7dC5vbmNvbXBsZXRlPSgpPT57bWFya0RpcnR5KCJtZXRhIixrKTtvaygpfTt0Lm9uZXJyb3I9KCk9Pm5nKHQuZXJyb3IpfSk7CmFzeW5jIGZ1bmN0aW9uIHBheVN0YXRlKCl7YXdhaXQgc2hvd1N0YXRlKCl9CgovKiAtLS0g5YWx6YCa44Gu5Y+W5b6X77yI5YaN6Kmm6KGM44Gk44GN77yJIC0tLSAqLwpsZXQgU1lOQ0lORz1mYWxzZTsKYXN5bmMgZnVuY3Rpb24gZmV0Y2hKU09OKHVybCx3YWl0c0FyZyl7CiBsZXQgZXJyPSIiO2NvbnN0IHdhaXRzPXdhaXRzQXJnfHx3aW5kb3cuX19XQUlUU3x8WzQwMDAsMTIwMDAsMzAwMDAsNjAwMDBdOwogZm9yKGxldCB0PTA7dDw9d2FpdHMubGVuZ3RoO3QrKyl7CiAgdHJ5ewogICBjb25zdCByPWF3YWl0IGZldGNoKHVybCk7Y29uc3QgdHh0PWF3YWl0IHIudGV4dCgpO2xldCB4PXt9O3RyeXt4PUpTT04ucGFyc2UodHh0KX1jYXRjaChlKXt9CiAgIGlmKCFyLm9rfHx4Lm9rPT09ZmFsc2Upe2NvbnN0IGU9bmV3IEVycm9yKHguZXJyb3J8fGBIVFRQICR7ci5zdGF0dXN9YCsodHh0JiYheC5lcnJvcj9g77yIJHt0eHQucmVwbGFjZSgvXHMrL2csIiAiKS5zbGljZSgwLDUwKX3vvIlgOiIiKSk7ZS5zdGF0dXM9ci5zdGF0dXM7dGhyb3cgZX0KICAgcmV0dXJuIHg7CiAgfWNhdGNoKGUpewogICBlcnI9ZS5tZXNzYWdlO2NvbnN0IHJldHJ5PSFlLnN0YXR1c3x8ZS5zdGF0dXM+PTUwMHx8ZS5zdGF0dXM9PT00Mjk7CiAgIGlmKCFyZXRyeXx8dD09PXdhaXRzLmxlbmd0aClicmVhazsKICAgaWYoU1lOQ0lORykkKCJzeW5jU3RhdHVzIikudGV4dENvbnRlbnQ9YOa3t+mbkeOBruOBn+OCgSR7TWF0aC5yb3VuZCh3YWl0c1t0XS8xMDAwKX3np5LlvoXjgaPjgablho3oqabooYzjgZfjgb7jgZnigKbvvIgke2Vycn3vvIlgOwogICBhd2FpdCBzbGVlcCh3YWl0c1t0XSk7CiAgfQogfQogdGhyb3cgbmV3IEVycm9yKGVycik7Cn0KY29uc3QgTU9ERUxfVFJBSU5fRU5EPSIyMDI2LTA2LTIyIjsgICAvLyDnj77lnKjjga7jg6Ljg4fjg6vjga/jgIHjgZPjga7ml6XjgojjgorliY3jga7miJDnuL7jgaflrabnv5IKY29uc3QganN0WWVzdGVyZGF5PSgpPT5uZXcgRGF0ZShEYXRlLm5vdygpKzkqMzYwMGUzLTg2NGU1KS50b0lTT1N0cmluZygpLnNsaWNlKDAsMTApOwpjb25zdCBhZGREYXlzPShkLG4pPT5uZXcgRGF0ZShuZXcgRGF0ZShkKyJUMDA6MDA6MDBaIikuZ2V0VGltZSgpK24qODY0ZTUpLnRvSVNPU3RyaW5nKCkuc2xpY2UoMCwxMCk7CmZ1bmN0aW9uIG1vbnRoc0JldHdlZW4oYSxiKXtjb25zdCBvdXQ9W107bGV0W3ksbV09YS5zbGljZSgwLDcpLnNwbGl0KCItIikubWFwKE51bWJlcik7Y29uc3RbeTIsbTJdPWIuc2xpY2UoMCw3KS5zcGxpdCgiLSIpLm1hcChOdW1iZXIpOwogd2hpbGUoeTx5Mnx8KHk9PT15MiYmbTw9bTIpKXtvdXQucHVzaChgJHt5fS0ke1N0cmluZyhtKS5wYWRTdGFydCgyLCIwIil9YCk7bSsrO2lmKG0+MTIpe209MTt5Kyt9fXJldHVybiBvdXR9CgoKLyogLS0tIOKRoCDjg4fjg7zjgr/lj5blvpfvvJrpgY7ljrvmiJDnuL7vvIjkurrmsJfjgaTjgY3vvInvvIvmiZXmiLvjgpLjgIHplovlgqzml6XjgZTjgajjgavlj5blvpfjgZfjgabkv53lrZggLS0tICovCmNvbnN0IFNZTkNfQkFUQ0g9NCxTWU5DX1BBUkFMTEVMPTI7CmxldCBTU1RPUD1mYWxzZSxCQUNLVVBfREFURVM9bnVsbDsKJCgic3luY1N0b3AiKS5vbmNsaWNrPSgpPT57U1NUT1A9dHJ1ZTskKCJzeW5jU3RvcCIpLmRpc2FibGVkPXRydWV9OwokKCJzZW5kIikudmFsdWU9anN0WWVzdGVyZGF5KCk7CmFzeW5jIGZ1bmN0aW9uIGJhY2t1cERhdGVzKCl7CiBpZihCQUNLVVBfREFURVMpcmV0dXJuIEJBQ0tVUF9EQVRFUzsKIGNvbnN0IHM9bmV3IFNldCgpLGZzPWF3YWl0IGlkYkFsbCgpOwogZm9yKGNvbnN0IGYgb2YgZnMpe2lmKGYubGl2ZSljb250aW51ZTtmb3IoY29uc3QgbyBvZiBVRS5jc3ZSb3dzKGYuY3N2KSl7Y29uc3QgZD1VRS5wYXJzZURhdGUoby5kYXRlfHxvWyLml6Xku5giXSk7aWYoZClzLmFkZChkKX1hd2FpdCBzbGVlcCgwKX0KIHJldHVybiBCQUNLVVBfREFURVM9czsKfQphc3luYyBmdW5jdGlvbiBmZXRjaERheShiYXNlLGQpewogY29uc3QgZGF5PWF3YWl0IGZldGNoSlNPTihgJHtiYXNlfS9qcmEtZGF5P2RhdGU9JHtkfWApOwogY29uc3QgcmFjZXM9ZGF5LnJhY2VzfHxbXTtpZighcmFjZXMubGVuZ3RoKXRocm93IG5ldyBFcnJvcigi44Os44O844K544GM6KaL44Gk44GL44KK44G+44Gb44KTIik7CiBjb25zdCBjaHVua3M9W107Zm9yKGxldCBpPTA7aTxyYWNlcy5sZW5ndGg7aSs9U1lOQ19CQVRDSCljaHVua3MucHVzaChyYWNlcy5zbGljZShpLGkrU1lOQ19CQVRDSCkubWFwKHg9PnguY25hbWUpKTsKIGNvbnN0IHJvd3M9W10scGF5b3V0cz1bXTtsZXQgaWR4PTAsZmFpbGVkTj0wOwogY29uc3Qgd29ya2VyPWFzeW5jKCk9Pnt3aGlsZShpZHg8Y2h1bmtzLmxlbmd0aCl7Y29uc3Qgaz1pZHgrKzsKICBjb25zdCByZXM9YXdhaXQgZmV0Y2hKU09OKGAke2Jhc2V9L2pyYS1yZXN1bHRzP2NuYW1lcz0ke2NodW5rc1trXS5tYXAoZW5jb2RlVVJJQ29tcG9uZW50KS5qb2luKCIsIil9YCk7CiAgcm93cy5wdXNoKC4uLihyZXMucm93c3x8W10pKTtwYXlvdXRzLnB1c2goLi4uKHJlcy5wYXlvdXRzfHxbXSkpO2ZhaWxlZE4rPShyZXMuZmFpbGVkfHxbXSkubGVuZ3RofX07CiBhd2FpdCBQcm9taXNlLmFsbChBcnJheS5mcm9tKHtsZW5ndGg6TWF0aC5taW4oU1lOQ19QQVJBTExFTCxjaHVua3MubGVuZ3RoKX0sd29ya2VyKSk7CiBjb25zdCBnb3Q9bmV3IFNldChyb3dzLm1hcChyPT5yLnJhY2VJZCkpLnNpemU7CiBmYWlsZWROPU1hdGgubWF4KGZhaWxlZE4scmFjZXMubGVuZ3RoLWdvdCk7CiByZXR1cm57cm93cyxwYXlvdXRzLGZhaWxlZE4scmFjZXM6cmFjZXMubGVuZ3RofTsKfQokKCJzeW5jR28iKS5vbmNsaWNrPWFzeW5jKCk9PnsKIGNvbnN0IGJhc2U9JCgid3VybCIpLnZhbHVlLnJlcGxhY2UoL1wvJC8sIiIpOwogY29uc3QgYT0kKCJzc3RhcnQiKS52YWx1ZXx8IjIwMjMtMDEtMDEiLHlkPWpzdFllc3RlcmRheSgpO2xldCBiPSQoInNlbmQiKS52YWx1ZXx8eWQ7aWYoYj55ZCliPXlkOwogaWYoYT5iKXskKCJzeW5jU3RhdHVzIikudGV4dENvbnRlbnQ9IumWi+Wni+aXpeOBjOe1guS6huaXpeOCiOOCiuW+jOOBp+OBmeOAgiI7cmV0dXJufQogU1NUT1A9ZmFsc2U7U1lOQ0lORz10cnVlOyQoInN5bmNHbyIpLmRpc2FibGVkPXRydWU7JCgic3luY1N0b3AiKS5kaXNhYmxlZD1mYWxzZTsKIGNvbnN0IHN0PXtkYXlzOjAscmFjZXM6MCxza2lwcGVkOjAsZmFpbDpbXSx0MDpEYXRlLm5vdygpfTtsZXQgY29uc2VjPTA7CiB0cnl7CiAgJCgic3luY1N0YXR1cyIpLnRleHRDb250ZW50PSLkv53lrZjmuIjjgb/jg4fjg7zjgr/jgpLnorroqo3kuK3igKYiOwogIGNvbnN0IGZpbGVzPWF3YWl0IGlkYkFsbCgpLGhhdmVMaXZlPW5ldyBTZXQoZmlsZXMuZmlsdGVyKGY9PmYubGl2ZSYmKGYucm93c3x8W10pLmxlbmd0aCkubWFwKGY9PmYuZGF0ZSkpOwogIGNvbnN0IGhhdmVQYXk9bmV3IFNldCgoYXdhaXQgcGF5QWxsKCkpLmZpbHRlcihwPT4hcC5mYWlsZWQpLm1hcChwPT5wLmRhdGUpKTsKICBjb25zdCBiaz1hd2FpdCBiYWNrdXBEYXRlcygpOwogIGNvbnN0IG1vbnRocz1tb250aHNCZXR3ZWVuKGEsYiksY3VyTW9udGg9eWQuc2xpY2UoMCw3KTsKICBmb3IobGV0IG1pPTA7bWk8bW9udGhzLmxlbmd0aDttaSsrKXsKICAgaWYoU1NUT1ApYnJlYWs7Y29uc3QgbW9udGg9bW9udGhzW21pXTsKICAgaWYobW9udGg8Y3VyTW9udGgmJmF3YWl0IG1ldGFHZXQoIm1vbnRoOiIrbW9udGgpKXtjb250aW51ZX0KICAgJCgic3luY1N0YXR1cyIpLnRleHRDb250ZW50PWAke21vbnRofe+8iCR7bWkrMX0vJHttb250aHMubGVuZ3RofeaciO+8iemWi+WCrOaXpeOCkueiuuiqjeS4reKApiDlj5blvpfmuIjjgb8ke3N0LmRheXN95pelYDsKICAgbGV0IGRheXM7dHJ5e2RheXM9KGF3YWl0IGZldGNoSlNPTihgJHtiYXNlfS9qcmEtZGF5cz9tb250aD0ke21vbnRofWApKS5kYXlzfHxbXTtjb25zZWM9MH1jYXRjaChlKXtzdC5mYWlsLnB1c2goYCR7bW9udGh977yaJHtlLm1lc3NhZ2V9YCk7aWYoKytjb25zZWM+PTMpe3N0LnN0b3BwZWQ9dHJ1ZTtTU1RPUD10cnVlfWNvbnRpbnVlfQogICBkYXlzPWRheXMuZmlsdGVyKGQ9PmQ+PWEmJmQ8PWIpO2xldCBtb250aE9rPXRydWU7CiAgIGZvcihjb25zdCBkIG9mIGRheXMpewogICAgaWYoU1NUT1Ape21vbnRoT2s9ZmFsc2U7YnJlYWt9CiAgICBjb25zdCBuZWVkUm93cz0haGF2ZUxpdmUuaGFzKGQpJiYhYmsuaGFzKGQpLG5lZWRQYXk9IWhhdmVQYXkuaGFzKGQpOwogICAgaWYoIW5lZWRSb3dzJiYhbmVlZFBheSl7c3Quc2tpcHBlZCsrO2NvbnRpbnVlfQogICAgY29uc3QgZWw9TWF0aC5yb3VuZCgoRGF0ZS5ub3coKS1zdC50MCkvMTAwMCk7CiAgICAkKCJzeW5jU3RhdHVzIikudGV4dENvbnRlbnQ9YCR7ZH0g44KS5Y+W5b6X5Lit77yIJHttaSsxfS8ke21vbnRocy5sZW5ndGh95pyI77yJXG7lj5blvpcke3N0LmRheXN95pel77yPJHtzdC5yYWNlcy50b0xvY2FsZVN0cmluZygpfeODrOODvOOCue+8j+WkseaVlyR7c3QuZmFpbC5sZW5ndGh977yP57WM6YGOJHtNYXRoLmZsb29yKGVsLzYwKX3liIYke2VsJTYwfeenkmA7CiAgICB0cnl7CiAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaERheShiYXNlLGQpOwogICAgIGlmKHIuZmFpbGVkTil7bW9udGhPaz1mYWxzZTtzdC5mYWlsLnB1c2goYCR7ZH3vvIgke3IuZmFpbGVkTn1S5aSx5pWX77yJYCk7aWYoKytjb25zZWM+PTMpe3N0LnN0b3BwZWQ9dHJ1ZTtTU1RPUD10cnVlfWNvbnRpbnVlfQogICAgIGlmKG5lZWRSb3dzKXthd2FpdCBpZGJQdXQoYGxpdmU6JHtkfWAse2xpdmU6dHJ1ZSxkYXRlOmQscm93czpyLnJvd3N9KTtoYXZlTGl2ZS5hZGQoZCl9CiAgICAgYXdhaXQgcGF5UHV0KGQse2RhdGU6ZCxyYWNlczpyLnBheW91dHMsZmFpbGVkOjB9KTtoYXZlUGF5LmFkZChkKTsKICAgICBzdC5kYXlzKys7c3QucmFjZXMrPXIucmFjZXM7Y29uc2VjPTA7CiAgICB9Y2F0Y2goZSl7bW9udGhPaz1mYWxzZTtzdC5mYWlsLnB1c2goYCR7ZH3vvJoke2UubWVzc2FnZX1gKTtpZigrK2NvbnNlYz49Myl7c3Quc3RvcHBlZD10cnVlO1NTVE9QPXRydWV9fQogICAgYXdhaXQgc2xlZXAoNDAwKTsKICAgfQogICBpZihtb250aE9rJiZtb250aDxjdXJNb250aClhd2FpdCBtZXRhUHV0KCJtb250aDoiK21vbnRoLHRydWUpOwogIH0KIH1jYXRjaChlKXtzdC5mYWlsLnB1c2goU3RyaW5nKGUubWVzc2FnZXx8ZSkpfQogZmluYWxseXsKICBTWU5DSU5HPWZhbHNlO1NUT1JFPW51bGw7U1RPUkVfS0VZPSIiOyQoInN5bmNHbyIpLmRpc2FibGVkPWZhbHNlOyQoInN5bmNTdG9wIikuZGlzYWJsZWQ9dHJ1ZTsKICAkKCJzeW5jU3RhdHVzIikuaW5uZXJIVE1MPWAke3N0LnN0b3BwZWQ/IumAo+e2muOBl+OBpuWkseaVl+OBl+OBn+OBn+OCgeS4reaWreOBl+OBvuOBl+OBn++8iENsb3VkZmxhcmXlgbTjga7mt7fpm5Hjg7vliLbpmZDjga7lj6/og73mgKfvvInjgILlsJHjgZfmmYLplpPjgpLjgYrjgYTjgabjgoLjgYbkuIDluqbmirzjgZfjgabjgY/jgaDjgZXjgYTjgIJcbiI6IiJ9JHtTU1RPUCYmIXN0LnN0b3BwZWQ/IuWBnOatouOBl+OBvuOBl+OBn+OAgiI6KHN0LnN0b3BwZWQ/IiI6IuWujOS6huOAgiIpfeS7iuWbnuOBruWPluW+l++8miR7c3QuZGF5c33ml6XvvI8ke3N0LnJhY2VzLnRvTG9jYWxlU3RyaW5nKCl944Os44O844K577yI5L+d5a2Y5riI44G/44Gn44K544Kt44OD44OXICR7c3Quc2tpcHBlZH3ml6XvvIlgKyhzdC5mYWlsLmxlbmd0aD9gXG48c3BhbiBjbGFzcz0id2FybiI+5aSx5pWXICR7c3QuZmFpbC5sZW5ndGh95Lu277yaJHtlc2Moc3QuZmFpbC5zbGljZSgwLDQpLmpvaW4oIuOAgSIpKX0ke3N0LmZhaWwubGVuZ3RoPjQ/IiDigKYiOiIifVxu77yI44KC44GG5LiA5bqm5oq844GZ44Go44CB5aSx5pWX44GX44Gf5pel44Gg44GR44KE44KK55u044GX44G+44GZ77yJPC9zcGFuPmA6IiIpOwogIGF3YWl0IHNob3dTdGF0ZSgpO2JrU2NoZWR1bGUoKTsKIH0KfTsKCgovKiAtLS0g5omV5oi744Gu5pu444GN5Ye644GX44O76Kqt44G/6L6844G/IC0tLSAqLwokKCJwYXlFeHAiKS5vbmNsaWNrPWFzeW5jKCk9PnsKIGNvbnN0IHBzPWF3YWl0IHBheUFsbCgpO2lmKCFwcy5sZW5ndGgpcmV0dXJuIGFsZXJ0KCLmiZXmiLvjg4fjg7zjgr/jgYzjgYLjgorjgb7jgZvjgpPjgIIiKTsKIGNvbnN0IGE9ZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgiYSIpO2EuaHJlZj1VUkwuY3JlYXRlT2JqZWN0VVJMKG5ldyBCbG9iKFtKU09OLnN0cmluZ2lmeShwcyldLHt0eXBlOiJhcHBsaWNhdGlvbi9qc29uIn0pKTsKIGEuZG93bmxvYWQ9YGtlaWJhX3BheW91dHNfJHtuZXcgRGF0ZSgpLnRvSVNPU3RyaW5nKCkuc2xpY2UoMCwxMCl9Lmpzb25gO2EuY2xpY2soKTtzZXRUaW1lb3V0KCgpPT5VUkwucmV2b2tlT2JqZWN0VVJMKGEuaHJlZiksMTAwMCl9OwokKCJwYXlJbXAiKS5vbmNoYW5nZT1hc3luYyBlPT57CiBjb25zdCBmPWUudGFyZ2V0LmZpbGVzWzBdO2lmKCFmKXJldHVybjsKIHRyeXtjb25zdCBqPUpTT04ucGFyc2UoYXdhaXQgZi50ZXh0KCkpO2NvbnN0IGFycj1BcnJheS5pc0FycmF5KGopP2o6KGoucmFjZXM/W2pdOltdKTsKICBjb25zdCBieURhdGU9bmV3IE1hcCgpOwogIGZvcihjb25zdCB4IG9mIGFycil7aWYoeCYmQXJyYXkuaXNBcnJheSh4LnJhY2VzKSYmeC5kYXRlKWJ5RGF0ZS5zZXQoeC5kYXRlLHtkYXRlOnguZGF0ZSxyYWNlczp4LnJhY2VzLGZhaWxlZDp4LmZhaWxlZHx8MH0pfQogIGZvcihjb25zdFtkLHJdb2YgYnlEYXRlKWF3YWl0IHBheVB1dChkLHIpOwogIGF3YWl0IHNob3dTdGF0ZSgpO2JrU2NoZWR1bGUoKTsKIH1jYXRjaChlcnIpeyQoImJ0T3V0IikuaW5uZXJIVE1MPWA8c3BhbiBjbGFzcz0id2FybiI+6Kqt44G/6L6844G/44Ko44Op44O877yaJHtlc2MoZXJyLm1lc3NhZ2UpfTwvc3Bhbj5gfQogZS50YXJnZXQudmFsdWU9IiI7Cn07CgoKLyogLS0tIOKRoC0yIOikh+WLneWbnuWPjueOh+OBruaknOiovCAtLS0gKi8KJCgiYnRSdW4iKS5vbmNsaWNrPWFzeW5jKCk9PnsKIHRyeXsKICBjb25zdCBwcz1hd2FpdCBwYXlBbGwoKTtpZighcHMubGVuZ3RoKXskKCJidE91dCIpLmlubmVySFRNTD0nPHNwYW4gY2xhc3M9Indhcm4iPuaJleaIu+ODh+ODvOOCv+OBjOOBguOCiuOBvuOBm+OCk+OAguWFiOOBq+KRoOOBp+WPluW+l+OBl+OBpuOBj+OBoOOBleOBhOOAgjwvc3Bhbj4nO3JldHVybn0KICBjb25zdCBwYXlCeUlkPXt9O3BzLmZvckVhY2gocD0+KHAucmFjZXN8fFtdKS5mb3JFYWNoKHg9PntwYXlCeUlkW3gucmFjZUlkXT14fSkpOwogIGNvbnN0IHN0YXJ0PSQoImJ0U3RhcnQiKS52YWx1ZXx8IjIwMTktMDEtMDEiOwogIGNvbnN0IHBkYXRlcz1wcy5tYXAocD0+cC5kYXRlKS5maWx0ZXIoZD0+ZD49c3RhcnQpLnNvcnQoKTsKICBpZighcGRhdGVzLmxlbmd0aCl7JCgiYnRPdXQiKS5pbm5lckhUTUw9JzxzcGFuIGNsYXNzPSJ3YXJuIj7plovlp4vml6Xku6XpmY3jga7miZXmiLvjgYzjgYLjgorjgb7jgZvjgpPjgII8L3NwYW4+JztyZXR1cm59CiAgY29uc3Qgc3BsaXQ9cGRhdGVzW01hdGguZmxvb3IocGRhdGVzLmxlbmd0aC8yKV07CiAgYnVzeSh0cnVlLCLmiJDnuL7jgpLoqq3jgb/ovrzjgb/kuK3igKYiKTthd2FpdCBzbGVlcCgzMCk7CiAgY29uc3QgbWFwPW5ldyBNYXAoKTsKICBhd2FpdCBmb3JFYWNoUm93KHI9PntpZighci5kYXRlfHwhci5yYWNlSWQpcmV0dXJuO2NvbnN0IGs9ci5kYXRlKyJ8IityLnJhY2VJZDtsZXQgeD1tYXAuZ2V0KGspO2lmKCF4KW1hcC5zZXQoayx4PXtpZDpyLnJhY2VJZCxkYXRlOnIuZGF0ZSxyb3dzOltdfSk7eC5yb3dzLnB1c2gocil9KTsKICBjb25zdCByYWNlcz1bLi4ubWFwLnZhbHVlcygpXS5zb3J0KChhLGIpPT5hLmRhdGU8Yi5kYXRlPy0xOmEuZGF0ZT5iLmRhdGU/MTphLmlkPGIuaWQ/LTE6MSk7CiAgYnVzeSh0cnVlLCLjg5Djg4Pjgq/jg4bjgrnjg4jkuK3igKYiKTthd2FpdCBzbGVlcCgzMCk7CiAgY29uc3Qgb3V0PVVFLmJhY2t0ZXN0KHJhY2VzLHBheUJ5SWQse3N0YXJ0LHNwbGl0LG9vczpNT0RFTF9UUkFJTl9FTkR9KTsKICBidXN5KHRydWUsIuOCquODg+OCuuacquWFpeWKm+OBruWgtOWQiOOCkuaknOiovOS4reKApiIpO2F3YWl0IHNsZWVwKDMwKTsKICBjb25zdCBvdXRQPVVFLmJhY2t0ZXN0KHJhY2VzLHBheUJ5SWQse3N0YXJ0LHNwbGl0LG9vczpNT0RFTF9UUkFJTl9FTkQscHJveHk6dHJ1ZX0pO2J1c3koZmFsc2UpO3RyeXtzZXRHYXRlKG91dCxvdXRQKX1jYXRjaChlKXtjb25zb2xlLmVycm9yKGUpfQogIGNvbnN0IEw9e3RvcDE6IuODhOODvOODqzHkvY0iLHRvcDI6IuS4iuS9jTLpoK0iLHRvcDM6IuS4iuS9jTPpoK0iLGFsbEhvbGU6IueptOOCvuODvOODs+WFqOmgre+8iOWfuua6lu+8iSIsdmFsdWU6IuWmmeWRszEuM+WAjeS7peS4iiIsYXhpczoi6YmE5p2/6Lu477yIMC45MuS7peS4iuODu+OCquODg+OCuuaZgu+8iSIsZm9jdXM6IuKXjueahOS4reeOh+mHjeimluOBrjHkvY0ifTsKICBjb25zdCBwY3Q9eD0+KHgqMTAwKS50b0ZpeGVkKDApKyIlIixjPXg9PngmJnguYmV0cz9gJHtwY3QoeC5yb2kpfTxzcGFuIGNsYXNzPSJzbWFsbCI+wrEkeyh4LnNlKjE5NikudG9GaXhlZCgwKX08L3NwYW4+YDoiLSI7CiAgY29uc3QgdGJsPShvLHRpdGxlKT0+ewogICBsZXQgdD1gPGI+JHt0aXRsZX08L2I+PGRpdiBjbGFzcz0ic21hbGwiPuWvvuixoSAke28ucmFjZXMudG9Mb2NhbGVTdHJpbmcoKX3jg6zjg7zjgrk8L2Rpdj48dGFibGU+PHRoZWFkPjx0cj48dGg+6LK344GE5pa5PC90aD48dGg+PC90aD48dGg+6LO85YWl5pWwPC90aD48dGg+55qE5Lit546HPC90aD48dGg+5Zue5Y+O546HKDk1JeW5hSk8L3RoPjx0aD7liY3ljYo8L3RoPjx0aD7lvozljYo8L3RoPjx0aD7lrabnv5Llvow8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+YDsKICAgZm9yKGNvbnN0IGsgb2YgT2JqZWN0LmtleXMoTCkpe2NvbnN0IHY9by5zdGF0c1trXTtpZighdi5hbGwuYmV0cyljb250aW51ZTsKICAgIHQrPWA8dHI+PHRkPiR7TFtrXX08L3RkPjx0ZD48L3RkPjx0ZD4ke3YuYWxsLmJldHMudG9Mb2NhbGVTdHJpbmcoKX08L3RkPjx0ZD4keyh2LmFsbC5oaXRSYXRlKjEwMCkudG9GaXhlZCgxKX0lPC90ZD48dGQ+PGI+JHtjKHYuYWxsKX08L2I+PC90ZD48dGQ+JHt2LkEuYmV0cz9wY3Qodi5BLnJvaSk6Ii0ifTwvdGQ+PHRkPiR7di5CLmJldHM/cGN0KHYuQi5yb2kpOiItIn08L3RkPjx0ZD4ke3YuQy5iZXRzP2Ake3BjdCh2LkMucm9pKX08c3BhbiBjbGFzcz0ic21hbGwiPsKxJHsodi5DLnNlKjE5NikudG9GaXhlZCgwKX3vvIgke3YuQy5iZXRzLnRvTG9jYWxlU3RyaW5nKCl977yJPC9zcGFuPmA6Ii0ifTwvdGQ+PC90cj5gfQogICByZXR1cm4gdCsiPC90Ym9keT48L3RhYmxlPiJ9OwogIGxldCBoPWA8ZGl2IGNsYXNzPSJzbWFsbCI+JHtzdGFydH3jgJzvvI/liY3ljYrvvJ0ke3NwbGl0feOCiOOCiuWJjeOAgeW+jOWNiu+8neS7pemZje+8j+WQhDEwMOWGhjwvZGl2Pjxicj5gK3RibChvdXQsIuKRoCDjgqrjg4PjgrrlhaXlipvmmYLvvIjlrp/pmpvjga7kurrmsJfjgafnqbTjgr7jg7zjg7PjgpLliKTlrprvvIkiKSsiPGJyPiIrdGJsKG91dFAsIuKRoSDjgqrjg4PjgrrmnKrlhaXlipvmmYLvvIjjg4Tjg7zjg6vmjqjlrprjga7kurrmsJfjgafliKTlrprvvIkiKTsKICAvLyDmnaHku7bliKXvvIjjg4Tjg7zjg6sx5L2N44Gu5Zue5Y+O546H77yJCiAgY29uc3Qgc2VnUm93cz1PYmplY3QuZW50cmllcyhvdXQuc2VncykuZmlsdGVyKChbLHZdKT0+di5hbGwuYmV0cz49MzAwKS5zb3J0KChhLGIpPT5hWzBdPGJbMF0/LTE6MSk7CiAgaWYoc2VnUm93cy5sZW5ndGgpe2grPWA8YnI+PGI+4pGiIOODhOODvOODqzHkvY3jga7mnaHku7bliKXvvIjikaDjga7loLTlkIjvvIk8L2I+PGRpdiBjbGFzcz0ic21hbGwiPuizvOWFpTMwMOWbnuS7peS4iuOBruadoeS7tuOBruOBv+OAguWJjeWNiuODu+W+jOWNiuOBruS4oeaWueOBp+WQjOOBmOWQkeOBjeOBi+OCkuimi+OBpuOBj+OBoOOBleOBhOOAgjwvZGl2Pjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7mnaHku7Y8L3RoPjx0aD48L3RoPjx0aD7os7zlhaXmlbA8L3RoPjx0aD7nmoTkuK3njoc8L3RoPjx0aD7lm57lj47njocoOTUl5bmFKTwvdGg+PHRoPuWJjeWNijwvdGg+PHRoPuW+jOWNijwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT5gOwogICBmb3IoY29uc3QgW2ssdl0gb2Ygc2VnUm93cyloKz1gPHRyPjx0ZD4ke2VzYyhrKX08L3RkPjx0ZD48L3RkPjx0ZD4ke3YuYWxsLmJldHMudG9Mb2NhbGVTdHJpbmcoKX08L3RkPjx0ZD4keyh2LmFsbC5oaXRSYXRlKjEwMCkudG9GaXhlZCgxKX0lPC90ZD48dGQ+PGI+JHtjKHYuYWxsKX08L2I+PC90ZD48dGQ+JHt2LkEuYmV0cz9wY3Qodi5BLnJvaSk6Ii0ifTwvdGQ+PHRkPiR7di5CLmJldHM/cGN0KHYuQi5yb2kpOiItIn08L3RkPjwvdHI+YDsKICAgaCs9IjwvdGJvZHk+PC90YWJsZT4ifQogIGgrPWA8ZGl2IGNsYXNzPSJzbWFsbCI+PGJyPuimi+aWue+8muOAjOWtpue/kuW+jOOAjeOBr+OAgeODouODh+ODq+OBruWtpue/kuOBq+S9v+OBo+OBpuOBhOOBquOBhOacn+mWk++8iCR7TU9ERUxfVFJBSU5fRU5EfeS7pemZje+8ieOBp+OAgeacgOOCguS/oemgvOOBp+OBjeOCi+WIl+OBp+OBmeOAguOBneOCjOS7peWJjeOBruacn+mWk+OBr+OAgeODouODh+ODq+OBjOetlOOBiOOCkuimi+OBpuOBhOOCi+OBn+OCgeOAgeOChOOChOiJr+OBj+WHuuOBvuOBmeOAguWbnuWPjueOh+OBruOAjMKx44CN44GvOTUl44Gu6Kqk5beu44Gu5bmF44Gn44CBMTAwJeOCkuS4i+WbnuOCi+S4i+mZkOOBquOCieWIqeebiuOBqOOBr+iogOOBiOOBvuOBm+OCk+OAguadoeS7tuWIpeOBr+OAgeaOouOBmeOBu+OBqeWBtueEtuOBrumrmOOBhOadoeS7tuOCkuaLvuOBhOOChOOBmeOBhOOBruOBp+OAgeWJjeWNiuODu+W+jOWNiuOBruS4oeaWueOBp+WQjOOBmOWQkeOBjeOBruOCguOBruOBoOOBkeOCkuWPguiAg+OBq+OBl+OBpuOBj+OBoOOBleOBhOOAguWmmeWRs++8iOW4guWgtOOBqOOBruW3ru+8ieOBr+OAgeaknOiovOOBp+Wfuua6luOCiOOCiuaCquOBi+OBo+OBn+OBn+OCgeOAgeWIpOaWreOBq+OBr+S9v+OCj+OBquOBhOOBp+OBj+OBoOOBleOBhOOAgjwvZGl2PmA7CiAgJCgiYnRPdXQiKS5pbm5lckhUTUw9aDsKIH1jYXRjaChlKXtidXN5KGZhbHNlKTskKCJidE91dCIpLmlubmVySFRNTD1gPHNwYW4gY2xhc3M9Indhcm4iPuaknOiovOOCqOODqeODvO+8miR7ZXNjKGUubWVzc2FnZXx8ZSl9PC9zcGFuPmB9Cn07CgovKiAtLS0g4pGgLTMg44Kw44Os44O844OJ6KOc5q2j44Gu5Yq55p6c5q+U6LyD77yI6YeN6LOe44Gu44G/44O75ZCM44GY6YGO5Y6744OH44O844K/44Gn6KOc5q2j44GC44KKL+OBquOBl++8iSAtLS0gKi8KJCgiYnRHcmFkZSIpLm9uY2xpY2s9YXN5bmMoKT0+ewogdHJ5ewogIGNvbnN0IHBzPWF3YWl0IHBheUFsbCgpO2lmKCFwcy5sZW5ndGgpeyQoImJ0T3V0IikuaW5uZXJIVE1MPSc8c3BhbiBjbGFzcz0id2FybiI+5omV5oi744OH44O844K/44GM44GC44KK44G+44Gb44KT44CC5YWI44Gr4pGg44Gn5Y+W5b6X44GX44Gm44GP44Gg44GV44GE44CCPC9zcGFuPic7cmV0dXJufQogIGNvbnN0IHBheUJ5SWQ9e307cHMuZm9yRWFjaChwPT4ocC5yYWNlc3x8W10pLmZvckVhY2goeD0+e3BheUJ5SWRbeC5yYWNlSWRdPXh9KSk7CiAgY29uc3Qgc3RhcnQ9JCgiYnRTdGFydCIpLnZhbHVlfHwiMjAxOS0wMS0wMSIscGRhdGVzPXBzLm1hcChwPT5wLmRhdGUpLmZpbHRlcihkPT5kPj1zdGFydCkuc29ydCgpOwogIGlmKCFwZGF0ZXMubGVuZ3RoKXskKCJidE91dCIpLmlubmVySFRNTD0nPHNwYW4gY2xhc3M9Indhcm4iPumWi+Wni+aXpeS7pemZjeOBruaJleaIu+OBjOOBguOCiuOBvuOBm+OCk+OAgjwvc3Bhbj4nO3JldHVybn0KICBidXN5KHRydWUsIuaIkOe4vuOCkuiqreOBv+i+vOOBv+S4reKApiIpO2F3YWl0IHNsZWVwKDMwKTsKICBjb25zdCBtYXA9bmV3IE1hcCgpO2xldCBncmFkZWQ9MDsKICBhd2FpdCBmb3JFYWNoUm93KHI9PntpZighci5kYXRlfHwhci5yYWNlSWQpcmV0dXJuO2NvbnN0IGs9ci5kYXRlKyJ8IityLnJhY2VJZDtsZXQgeD1tYXAuZ2V0KGspO2lmKCF4KW1hcC5zZXQoayx4PXtpZDpyLnJhY2VJZCxkYXRlOnIuZGF0ZSxyb3dzOltdfSk7eC5yb3dzLnB1c2gocil9KTsKICBjb25zdCByYWNlcz1bLi4ubWFwLnZhbHVlcygpXS5zb3J0KChhLGIpPT5hLmRhdGU8Yi5kYXRlPy0xOmEuZGF0ZT5iLmRhdGU/MTphLmlkPGIuaWQ/LTE6MSk7CiAgcmFjZXMuZm9yRWFjaCh4PT57aWYoKHgucm93c1swXS5ncmR8fDApPj0yKWdyYWRlZCsrfSk7CiAgaWYoIWdyYWRlZCl7YnVzeShmYWxzZSk7JCgiYnRPdXQiKS5pbm5lckhUTUw9JzxzcGFuIGNsYXNzPSJ3YXJuIj7pgY7ljrvjg4fjg7zjgr/jga7kuK3jgavjgIFHMeOAnEcz44Go5Yik5Yil44Gn44GN44KL44Os44O844K544GM44GC44KK44G+44Gb44KT77yI44Kv44Op44K56KGo6KiY44O7MeedgOiznumHkeOBjOeEoeOBhO+8ieOAguOCsOODrOODvOODieijnOato+OBruWKueaenOOBr+aknOiovOOBp+OBjeOBvuOBm+OCk+OAguKRpOOBruWun+ihjOaZguOBr+ODrOODvOOCueWQjeODu+WHuummrOihqOOBruOCsOODrOODvOODieihqOiomOOBp+ijnOato+OBleOCjOOBvuOBmeOAgjwvc3Bhbj4nO3JldHVybn0KICBjb25zdCBiYXNlPXtzdGFydCxzcGxpdDoiIixvb3M6TU9ERUxfVFJBSU5fRU5ELG1pbkdyZDoyfTsKICBidXN5KHRydWUsIuijnOato+OBguOCii/jgarjgZfjgpLmpJzoqLzkuK3igKYiKTthd2FpdCBzbGVlcCgzMCk7CiAgY29uc3Qgb249VUUuYmFja3Rlc3QocmFjZXMscGF5QnlJZCxiYXNlKSxvZmY9VUUuYmFja3Rlc3QocmFjZXMscGF5QnlJZCx7Li4uYmFzZSxncmFkZU9mZjp0cnVlfSk7YnVzeShmYWxzZSk7CiAgY29uc3QgTD17dG9wMToi44OE44O844OrMeS9jSIsdG9wMjoi5LiK5L2NMumgrSIsdG9wMzoi5LiK5L2NM+mgrSIsYWxsSG9sZToi56m044K+44O844Oz5YWo6aCtIixmb2N1czoi4peO55qE5Lit546H6YeN6KaW44GuMeS9jSJ9OwogIGNvbnN0IHBjdD14PT4oeCoxMDApLnRvRml4ZWQoMCkrIiUiLGM9eD0+eCYmeC5iZXRzP2Ake3BjdCh4LnJvaSl9PHNwYW4gY2xhc3M9InNtYWxsIj7CsSR7KHguc2UqMTk2KS50b0ZpeGVkKDApfe+8iCR7eC5iZXRzfe+8iTwvc3Bhbj5gOiItIjsKICBsZXQgaD1gPGRpdiBjbGFzcz0ic21hbGwiPuWvvuixoe+8mumHjeiznu+8iEcx44CcRzPvvIkke29uLnJhY2VzfeODrOODvOOCueOAguWQjOOBmOmBjuWOu+ODh+ODvOOCv+OBp+OAgeijnOato+OBguOCii/jgarjgZfjga7nmoTkuK3njofjg7vlm57lj47njocoOTUl5bmFKeOCkuavlOi8g+OBl+OBpuOBhOOBvuOBmeOAguS7tuaVsOOBjOWwkeOBquOBhOOBqOW3ruOBr+WBtueEtuOBruevhOWbsuOBp+OBme+8iOWbnuWPjueOh+OBrsKx5bmF44GM6YeN44Gq44KL44Gq44KJ5beu44Gv5Yik5pat44Gn44GN44G+44Gb44KT77yJ44CCPC9kaXY+PHRhYmxlPjx0aGVhZD48dHI+PHRoPuiyt+OBhOaWuTwvdGg+PHRoPjwvdGg+PHRoPueahOS4reeOhyDjgYLjgoo8L3RoPjx0aD7nmoTkuK3njocg44Gq44GXPC90aD48dGg+5Zue5Y+O546HIOOBguOCijwvdGg+PHRoPuWbnuWPjueOhyDjgarjgZc8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+YDsKICBmb3IoY29uc3QgayBvZiBPYmplY3Qua2V5cyhMKSl7Y29uc3QgYT1vbi5zdGF0c1trXS5hbGwsYj1vZmYuc3RhdHNba10uYWxsO2lmKCFhfHwhYS5iZXRzKWNvbnRpbnVlOwogICBoKz1gPHRyPjx0ZD4ke0xba119PC90ZD48dGQ+PC90ZD48dGQ+JHsoYS5oaXRSYXRlKjEwMCkudG9GaXhlZCgxKX0lPC90ZD48dGQ+JHtiJiZiLmJldHM/KGIuaGl0UmF0ZSoxMDApLnRvRml4ZWQoMSkrIiUiOiItIn08L3RkPjx0ZD48Yj4ke2MoYSl9PC9iPjwvdGQ+PHRkPiR7YyhiKX08L3RkPjwvdHI+YH0KICAkKCJidE91dCIpLmlubmVySFRNTD1oKyI8L3Rib2R5PjwvdGFibGU+IjsKIH1jYXRjaChlKXtidXN5KGZhbHNlKTskKCJidE91dCIpLmlubmVySFRNTD1gPHNwYW4gY2xhc3M9Indhcm4iPuaknOiovOOCqOODqeODvO+8miR7ZXNjKGUubWVzc2FnZXx8ZSl9PC9zcGFuPmB9Cn07CgoKLyogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAqIOiHquWLleODkOODg+OCr+OCouODg+ODl++8iENsb3VkZmxhcmUgS1bvvIkKICog44O744OH44O844K/44GM5aSJ44KP44Gj44Gf44Kw44Or44O844OX77yIY3N2LeW5tO+8j2xpdmUt5bm05pyI77yPcGF5LeW5tOaciO+8j21ldGHvvInjgaDjgZHjgpLjgIFnemlw44GX44Gm6YCB44KLCiAqIOODu+S/neWtmOWFiOOBruitmOWIpeOBr+OAgeODkeOCueODleODrOODvOOCuuOBrlNIQS0yNTbvvIjjg5Hjgrnjg5Xjg6zjg7zjgrrjgZ3jga7jgoLjga7jga/pgIHjgonjgarjgYTvvIkKICog44O75b6p5YWD44Gv44CB5ZCM44GY44OR44K544OV44Os44O844K644Gn44CC5ZCM44GY44Kt44O844Gu44OH44O844K/44Gv5LiK5pu444GN44GV44KM44KLCiAqID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0gKi8KY29uc3QgQks9e3Bhc3M6IiIsYXV0bzp0cnVlLGRpcnR5Om5ldyBTZXQoKSxidXN5OmZhbHNlLGlkOiIiLHNhdmVUOm51bGwscnVuVDpudWxsLGluZm86bnVsbCxtc2c6IiIsZXJyOmZhbHNlfTsKY29uc3QgcmF3TWV0YVB1dD0oayx2KT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHQ9REIudHJhbnNhY3Rpb24oIm1ldGEiLCJyZWFkd3JpdGUiKTt0Lm9iamVjdFN0b3JlKCJtZXRhIikucHV0KHYsayk7dC5vbmNvbXBsZXRlPW9rO3Qub25lcnJvcj0oKT0+bmcodC5lcnJvcil9KTsKY29uc3QgcmF3UHV0TWFueT1yZWNzPT5uZXcgUHJvbWlzZSgob2ssbmcpPT57Y29uc3Qgc3Q9Wy4uLm5ldyBTZXQocmVjcy5tYXAocj0+ci5zKSldO2lmKCFzdC5sZW5ndGgpcmV0dXJuIG9rKCk7Y29uc3QgdD1EQi50cmFuc2FjdGlvbihzdCwicmVhZHdyaXRlIik7Zm9yKGNvbnN0IHIgb2YgcmVjcyl0Lm9iamVjdFN0b3JlKHIucykucHV0KHIudixyLmspO3Qub25jb21wbGV0ZT1vazt0Lm9uZXJyb3I9KCk9Pm5nKHQuZXJyb3IpfSk7CmNvbnN0IGlkYlJhbmdlPShzdG9yZSxyYW5nZSk9Pm5ldyBQcm9taXNlKChvayxuZyk9Pntjb25zdCBvdXQ9W107Y29uc3QgcT1EQi50cmFuc2FjdGlvbihzdG9yZSkub2JqZWN0U3RvcmUoc3RvcmUpLm9wZW5DdXJzb3IocmFuZ2UpO3Eub25zdWNjZXNzPWU9Pntjb25zdCBjPWUudGFyZ2V0LnJlc3VsdDtpZihjKXtvdXQucHVzaCh7czpzdG9yZSxrOmMua2V5LHY6Yy52YWx1ZX0pO2MuY29udGludWUoKX1lbHNlIG9rKG91dCl9O3Eub25lcnJvcj0oKT0+bmcocS5lcnJvcil9KTsKY29uc3QgaWRiS2V5cz1zdG9yZT0+bmV3IFByb21pc2UoKG9rLG5nKT0+e2NvbnN0IHE9REIudHJhbnNhY3Rpb24oc3RvcmUpLm9iamVjdFN0b3JlKHN0b3JlKS5nZXRBbGxLZXlzKCk7cS5vbnN1Y2Nlc3M9KCk9Pm9rKHEucmVzdWx0fHxbXSk7cS5vbmVycm9yPSgpPT5uZyhxLmVycm9yKX0pOwpmdW5jdGlvbiBncm91cE9mKHN0b3JlLGtleSl7CiBrZXk9U3RyaW5nKGtleSk7CiBpZihzdG9yZT09PSJmaWxlcyIpe2lmKGtleS5zdGFydHNXaXRoKCJsaXZlOiIpKXJldHVybiAibGl2ZS0iK2tleS5zbGljZSg1LDEyKTtjb25zdCB5PWtleS5zcGxpdCgiOiIpWzBdO3JldHVybiAvXigwfDIwXGRcZCkkLy50ZXN0KHkpPyJjc3YtIit5OiJjc3YtMCJ9CiBpZihzdG9yZT09PSJwYXkiKXJldHVybiAicGF5LSIra2V5LnNsaWNlKDAsNyk7CiByZXR1cm4gIm1ldGEiOwp9CmZ1bmN0aW9uIG1hcmtEaXJ0eShzdG9yZSxrZXkpewogaWYoc3RvcmU9PT0ibWV0YSImJihrZXk9PT0iZGlydHkifHxrZXk9PT0iYmFja3VwIikpcmV0dXJuOwogQksuZGlydHkuYWRkKGdyb3VwT2Yoc3RvcmUsa2V5KSk7CiBjbGVhclRpbWVvdXQoQksuc2F2ZVQpO0JLLnNhdmVUPXNldFRpbWVvdXQoKCk9PntyYXdNZXRhUHV0KCJkaXJ0eSIsWy4uLkJLLmRpcnR5XSkuY2F0Y2goKCk9Pnt9KTtia1JlbmRlcigpfSw4MDApOwp9CmFzeW5jIGZ1bmN0aW9uIHJlYWRHcm91cChuYW1lKXsKIGxldCBtOwogaWYobmFtZT09PSJtZXRhIilyZXR1cm4oYXdhaXQgaWRiUmFuZ2UoIm1ldGEiKSkuZmlsdGVyKHI9PnIuayE9PSJkaXJ0eSImJnIuayE9PSJiYWNrdXAiKTsKIGlmKG09bmFtZS5tYXRjaCgvXmNzdi0oXGQrKSQvKSlyZXR1cm4gaWRiUmFuZ2UoImZpbGVzIixJREJLZXlSYW5nZS5ib3VuZChgJHttWzFdfTpgLGAke21bMV19O2ApKTsKIGlmKG09bmFtZS5tYXRjaCgvXmxpdmUtKFxkezR9LVxkezJ9KSQvKSlyZXR1cm4gaWRiUmFuZ2UoImZpbGVzIixJREJLZXlSYW5nZS5ib3VuZChgbGl2ZToke21bMV19LTAwYCxgbGl2ZToke21bMV19LTk5YCkpOwogaWYobT1uYW1lLm1hdGNoKC9ecGF5LShcZHs0fS1cZHsyfSkkLykpcmV0dXJuIGlkYlJhbmdlKCJwYXkiLElEQktleVJhbmdlLmJvdW5kKGAke21bMV19LTAwYCxgJHttWzFdfS05OWApKTsKIHJldHVybltdOwp9CmFzeW5jIGZ1bmN0aW9uIGFsbEdyb3VwcygpewogY29uc3QgZz1uZXcgU2V0KCk7CiBmb3IoY29uc3QgayBvZiBhd2FpdCBpZGJLZXlzKCJmaWxlcyIpKWcuYWRkKGdyb3VwT2YoImZpbGVzIixrKSk7CiBmb3IoY29uc3QgayBvZiBhd2FpdCBpZGJLZXlzKCJwYXkiKSlnLmFkZChncm91cE9mKCJwYXkiLGspKTsKIGlmKChhd2FpdCBpZGJLZXlzKCJtZXRhIikpLnNvbWUoaz0+ayE9PSJkaXJ0eSImJmshPT0iYmFja3VwIikpZy5hZGQoIm1ldGEiKTsKIHJldHVyblsuLi5nXTsKfQphc3luYyBmdW5jdGlvbiBneihzdHIpewogY29uc3QgcmF3PW5ldyBUZXh0RW5jb2RlcigpLmVuY29kZShzdHIpOwogaWYodHlwZW9mIENvbXByZXNzaW9uU3RyZWFtPT09InVuZGVmaW5lZCIpcmV0dXJue2J1ZjpyYXcsZW5jOiJyYXcifTsKIGNvbnN0IGNzPW5ldyBDb21wcmVzc2lvblN0cmVhbSgiZ3ppcCIpLHc9Y3Mud3JpdGFibGUuZ2V0V3JpdGVyKCk7dy53cml0ZShyYXcpO3cuY2xvc2UoKTsKIHJldHVybntidWY6bmV3IFVpbnQ4QXJyYXkoYXdhaXQgbmV3IFJlc3BvbnNlKGNzLnJlYWRhYmxlKS5hcnJheUJ1ZmZlcigpKSxlbmM6Imd6aXAifTsKfQphc3luYyBmdW5jdGlvbiBndW56aXAoYnVmLGVuYyl7CiBpZihlbmM9PT0icmF3IilyZXR1cm4gbmV3IFRleHREZWNvZGVyKCkuZGVjb2RlKGJ1Zik7CiBjb25zdCBkcz1uZXcgRGVjb21wcmVzc2lvblN0cmVhbSgiZ3ppcCIpLHc9ZHMud3JpdGFibGUuZ2V0V3JpdGVyKCk7dy53cml0ZShidWYpO3cuY2xvc2UoKTsKIHJldHVybiBuZXcgVGV4dERlY29kZXIoKS5kZWNvZGUoYXdhaXQgbmV3IFJlc3BvbnNlKGRzLnJlYWRhYmxlKS5hcnJheUJ1ZmZlcigpKTsKfQphc3luYyBmdW5jdGlvbiBia01ha2VJZCgpewogaWYoISh3aW5kb3cuY3J5cHRvJiZjcnlwdG8uc3VidGxlKSl0aHJvdyBuZXcgRXJyb3IoIuOBk+OBrueSsOWig+OBp+OBr+S9v+OBiOOBvuOBm+OCk++8iGh0dHBzIOOBp+mWi+OBj+W/heimgeOBjOOBguOCiuOBvuOBme+8iSIpOwogY29uc3QgZD1hd2FpdCBjcnlwdG8uc3VidGxlLmRpZ2VzdCgiU0hBLTI1NiIsbmV3IFRleHRFbmNvZGVyKCkuZW5jb2RlKCJrZWliYS11cHNldC1iYWNrdXA6djE6IitCSy5wYXNzKSk7CiByZXR1cm5bLi4ubmV3IFVpbnQ4QXJyYXkoZCldLm1hcChiPT5iLnRvU3RyaW5nKDE2KS5wYWRTdGFydCgyLCIwIikpLmpvaW4oIiIpOwp9CmFzeW5jIGZ1bmN0aW9uIGJrRmV0Y2gocGF0aCxvcHQpewogaWYoIUJLLmlkKUJLLmlkPWF3YWl0IGJrTWFrZUlkKCk7CiByZXR1cm4gZmV0Y2goJCgid3VybCIpLnZhbHVlLnJlcGxhY2UoL1wvJC8sIiIpK3BhdGgsT2JqZWN0LmFzc2lnbih7fSxvcHQse2hlYWRlcnM6T2JqZWN0LmFzc2lnbih7IngtYmFja3VwLWlkIjpCSy5pZH0sKG9wdCYmb3B0LmhlYWRlcnMpfHx7fSl9KSk7Cn0KYXN5bmMgZnVuY3Rpb24gYmtKU09OKHBhdGgsb3B0KXsKIGNvbnN0IHI9YXdhaXQgYmtGZXRjaChwYXRoLG9wdCksdD1hd2FpdCByLnRleHQoKTtsZXQgaj17fTt0cnl7aj1KU09OLnBhcnNlKHQpfWNhdGNoKGUpe30KIGlmKCFyLm9rfHxqLm9rPT09ZmFsc2UpdGhyb3cgbmV3IEVycm9yKGouZXJyb3J8fCgiSFRUUCAiK3Iuc3RhdHVzKSk7cmV0dXJuIGo7Cn0KZnVuY3Rpb24gYmtNc2codCxpc0Vycil7QksubXNnPXR8fCIiO0JLLmVycj0hIWlzRXJyO2JrUmVuZGVyKCl9CmZ1bmN0aW9uIGJrUmVuZGVyKCl7CiBjb25zdCBlbD0kKCJia1N0YXR1cyIpO2lmKCFlbClyZXR1cm47CiBjb25zdCBtPUJLLmluZm8sanN0PW1zPT5uZXcgRGF0ZShtcys5KjM2MDBlMykudG9JU09TdHJpbmcoKS5yZXBsYWNlKCJUIiwiICIpLnNsaWNlKDAsMTYpOwogbGV0IHN1bT0iIjsKIGlmKCFCSy5wYXNzKXN1bT0i44OR44K544OV44Os44O844K644KS6Kit5a6a44GZ44KL44Go44CB6Ieq5YuV44OQ44OD44Kv44Ki44OD44OX44GM5pyJ5Yq544Gr44Gq44KK44G+44GZ44CCIjsKIGVsc2UgaWYobSYmbS5leGlzdHMpe2NvbnN0IGNzPU9iamVjdC52YWx1ZXMobS5jaHVua3N8fHt9KTtzdW09YOacgOe1guODkOODg+OCr+OCouODg+ODl++8miR7anN0KG0udXBkYXRlZEF0KX3vvIgke2NzLmxlbmd0aH3jgrDjg6vjg7zjg5fvvI8keyhjcy5yZWR1Y2UoKHMsYyk9PnMrYy5zaXplLDApLzEwNDg1NzYpLnRvRml4ZWQoMSl9TULvvIlgfQogZWxzZSBzdW09IuODkOODg+OCr+OCouODg+ODl+OBr+OBvuOBoOOBguOCiuOBvuOBm+OCk+OAgiI7CiBpZihCSy5wYXNzKXN1bSs9YO+8j+acqumAgeS/oeOBruWkieabtO+8miR7QksuZGlydHkuc2l6ZX3jgrDjg6vjg7zjg5cke0JLLmF1dG8/Iu+8iOiHquWLleOBp+mAgeOCiuOBvuOBme+8iSI6Iu+8iOiHquWLleODkOODg+OCr+OCouODg+ODl+OBr+OCquODle+8iSJ9YDsKIGVsLmlubmVySFRNTD0oQksubXNnP2A8c3BhbiBjbGFzcz0iJHtCSy5lcnI/Indhcm4iOiJnb29kIn0iPiR7ZXNjKEJLLm1zZyl9PC9zcGFuPlxuYDoiIikrZXNjKHN1bSk7Cn0KZnVuY3Rpb24gYmtOZWVkUGFzcygpe2lmKCFCSy5wYXNzfHxCSy5wYXNzLmxlbmd0aDw4KXtia01zZygi44OR44K544OV44Os44O844K644KSOOaWh+Wtl+S7peS4iuOBp+WFpeWKm+OBl+OBpuOBj+OBoOOBleOBhOOAgiIsdHJ1ZSk7cmV0dXJuIHRydWV9cmV0dXJuIGZhbHNlfQphc3luYyBmdW5jdGlvbiBia1JlZnJlc2gobWFuKXsKIHRyeXtCSy5pbmZvPW1hbnx8YXdhaXQgYmtKU09OKCIvYmFja3VwL21hbmlmZXN0Iil9Y2F0Y2goZSl7QksuaW5mbz1udWxsO2lmKCFCSy5tc2cpYmtNc2coIuODkOODg+OCr+OCouODg+ODl+WFiOOCkueiuuiqjeOBp+OBjeOBvuOBm+OCk++8miIrZS5tZXNzYWdlLHRydWUpfQogYmtSZW5kZXIoKTsKfQphc3luYyBmdW5jdGlvbiBydW5CYWNrdXAoZnVsbCl7CiBpZihCSy5idXN5fHxia05lZWRQYXNzKCkpcmV0dXJuOwogQksuYnVzeT10cnVlO2NvbnN0IGluZmxpZ2h0PW5ldyBTZXQoQksuZGlydHkpO0JLLmRpcnR5LmNsZWFyKCk7CiB0cnl7CiAgYmtNc2coIuODkOODg+OCr+OCouODg+ODl+WFiOOCkueiuuiqjeS4reKApiIpOwogIGNvbnN0IG1hbj1hd2FpdCBia0pTT04oIi9iYWNrdXAvbWFuaWZlc3QiKSxoYXZlPW1hbi5leGlzdHM/KG1hbi5jaHVua3N8fHt9KTp7fTsKICBjb25zdCBuYW1lcz0oZnVsbHx8IW1hbi5leGlzdHMpP2F3YWl0IGFsbEdyb3VwcygpOlsuLi5pbmZsaWdodF07CiAgaWYoIW5hbWVzLmxlbmd0aCl7YmtNc2coIuWkieabtOOBr+OBguOCiuOBvuOBm+OCk+OAgiIpO2F3YWl0IGJrUmVmcmVzaChtYW4pO3JldHVybn0KICBjb25zdCBjaHVua3M9T2JqZWN0LmFzc2lnbih7fSxoYXZlKTtsZXQgc2VudD0wLGJ5dGVzPTA7CiAgZm9yKGxldCBpPTA7aTxuYW1lcy5sZW5ndGg7aSsrKXsKICAgY29uc3QgbmFtZT1uYW1lc1tpXTtia01zZyhg44OQ44OD44Kv44Ki44OD44OX5Lit4oCmICR7aSsxfS8ke25hbWVzLmxlbmd0aH3vvIgke25hbWV977yJYCk7CiAgIGNvbnN0IHJlY3M9YXdhaXQgcmVhZEdyb3VwKG5hbWUpOwogICBpZighcmVjcy5sZW5ndGgpe2lmKGNodW5rc1tuYW1lXSl7YXdhaXQgYmtGZXRjaChgL2JhY2t1cC9jaHVuaz9uYW1lPSR7ZW5jb2RlVVJJQ29tcG9uZW50KG5hbWUpfWAse21ldGhvZDoiREVMRVRFIn0pO2RlbGV0ZSBjaHVua3NbbmFtZV19Y29udGludWV9CiAgIGNvbnN0IHJhdz1KU09OLnN0cmluZ2lmeSh7ZzpuYW1lLHJlY3N9KSx7YnVmLGVuY309YXdhaXQgZ3oocmF3KTsKICAgY29uc3Qgcj1hd2FpdCBia0ZldGNoKGAvYmFja3VwL2NodW5rP25hbWU9JHtlbmNvZGVVUklDb21wb25lbnQobmFtZSl9YCx7bWV0aG9kOiJQVVQiLGJvZHk6YnVmfSk7CiAgIGlmKCFyLm9rKXtsZXQgZT0iIjt0cnl7ZT0oYXdhaXQgci5qc29uKCkpLmVycm9yfWNhdGNoKF8pe310aHJvdyBuZXcgRXJyb3IoZXx8KCJIVFRQICIrci5zdGF0dXMpKX0KICAgY2h1bmtzW25hbWVdPXtzaXplOmJ1Zi5ieXRlTGVuZ3RoLHJhd1NpemU6cmF3Lmxlbmd0aCxuOnJlY3MubGVuZ3RoLGVuYyxhdDpEYXRlLm5vdygpfTtzZW50Kys7Ynl0ZXMrPWJ1Zi5ieXRlTGVuZ3RoOwogIH0KICBpZihmdWxsfHwhbWFuLmV4aXN0cyl7Zm9yKGNvbnN0IG4gb2YgT2JqZWN0LmtleXMoaGF2ZSkpaWYoIW5hbWVzLmluY2x1ZGVzKG4pKXthd2FpdCBia0ZldGNoKGAvYmFja3VwL2NodW5rP25hbWU9JHtlbmNvZGVVUklDb21wb25lbnQobil9YCx7bWV0aG9kOiJERUxFVEUifSk7ZGVsZXRlIGNodW5rc1tuXX19CiAgY29uc3QgbWFuaWZlc3Q9e3Y6MSx1cGRhdGVkQXQ6RGF0ZS5ub3coKSxjaHVua3N9OwogIGF3YWl0IGJrSlNPTigiL2JhY2t1cC9tYW5pZmVzdCIse21ldGhvZDoiUFVUIixib2R5OkpTT04uc3RyaW5naWZ5KG1hbmlmZXN0KSxoZWFkZXJzOnsiY29udGVudC10eXBlIjoiYXBwbGljYXRpb24vanNvbiJ9fSk7CiAgbWFuaWZlc3QuZXhpc3RzPXRydWU7YXdhaXQgcmF3TWV0YVB1dCgiZGlydHkiLFsuLi5CSy5kaXJ0eV0pO2F3YWl0IHJhd01ldGFQdXQoImJhY2t1cCIse2F0Om1hbmlmZXN0LnVwZGF0ZWRBdH0pOwogIEJLLmluZm89bWFuaWZlc3Q7YmtNc2coYOODkOODg+OCr+OCouODg+ODl+WujOS6hu+8miR7c2VudH3jgrDjg6vjg7zjg5fjgpLpgIHkv6HvvIgkeyhieXRlcy8xMDQ4NTc2KS50b0ZpeGVkKDEpfU1C77yJYCk7CiB9Y2F0Y2goZSl7CiAgZm9yKGNvbnN0IG4gb2YgaW5mbGlnaHQpQksuZGlydHkuYWRkKG4pO3Jhd01ldGFQdXQoImRpcnR5IixbLi4uQksuZGlydHldKS5jYXRjaCgoKT0+e30pOwogIGJrTXNnKCLjg5Djg4Pjgq/jgqLjg4Pjg5fjgavlpLHmlZfjgZfjgb7jgZfjgZ/vvJoiK2UubWVzc2FnZSx0cnVlKTsKIH1maW5hbGx5e0JLLmJ1c3k9ZmFsc2U7YmtSZW5kZXIoKX0KfQphc3luYyBmdW5jdGlvbiBydW5SZXN0b3JlKCl7CiBpZihCSy5idXN5fHxia05lZWRQYXNzKCkpcmV0dXJuOwogQksuYnVzeT10cnVlOwogdHJ5ewogIGJrTXNnKCLjg5Djg4Pjgq/jgqLjg4Pjg5fjgpLnorroqo3kuK3igKYiKTsKICBjb25zdCBtYW49YXdhaXQgYmtKU09OKCIvYmFja3VwL21hbmlmZXN0Iik7CiAgaWYoIW1hbi5leGlzdHMpe2JrTXNnKCLjgZPjga7jg5Hjgrnjg5Xjg6zjg7zjgrrjga7jg5Djg4Pjgq/jgqLjg4Pjg5fjga/opovjgaTjgYvjgorjgb7jgZvjgpPvvIjjg5Hjgrnjg5Xjg6zjg7zjgrrjgpLnorroqo3jgZfjgabjgY/jgaDjgZXjgYTvvInjgIIiLHRydWUpO3JldHVybn0KICBjb25zdCBuYW1lcz1PYmplY3Qua2V5cyhtYW4uY2h1bmtzfHx7fSk7bGV0IG49MCxjbnQ9MDsKICBmb3IoY29uc3QgbmFtZSBvZiBuYW1lcyl7CiAgIGJrTXNnKGDlvqnlhYPkuK3igKYgJHsrK259LyR7bmFtZXMubGVuZ3Rofe+8iCR7bmFtZX3vvIlgKTsKICAgY29uc3Qgcj1hd2FpdCBia0ZldGNoKGAvYmFja3VwL2NodW5rP25hbWU9JHtlbmNvZGVVUklDb21wb25lbnQobmFtZSl9YCk7CiAgIGlmKCFyLm9rKXRocm93IG5ldyBFcnJvcihgJHtuYW1lfSDjgpLlj5blvpfjgafjgY3jgb7jgZvjgpPvvIhIVFRQICR7ci5zdGF0dXN977yJYCk7CiAgIGNvbnN0IG89SlNPTi5wYXJzZShhd2FpdCBndW56aXAobmV3IFVpbnQ4QXJyYXkoYXdhaXQgci5hcnJheUJ1ZmZlcigpKSxtYW4uY2h1bmtzW25hbWVdLmVuY3x8Imd6aXAiKSk7CiAgIGF3YWl0IHJhd1B1dE1hbnkoby5yZWNzKTtjbnQrPW8ucmVjcy5sZW5ndGg7CiAgfQogIFNUT1JFPW51bGw7U1RPUkVfS0VZPSIiO0JBQ0tVUF9EQVRFUz1udWxsO0JLLmRpcnR5LmNsZWFyKCk7dHJ5e2F3YWl0IHBlZGlncmVlTG9hZCgpO2F3YWl0IG1vZGVsc0Zyb21NZXRhKCl9Y2F0Y2goZSl7fQogIGF3YWl0IHJhd01ldGFQdXQoImRpcnR5IixbXSk7YXdhaXQgcmF3TWV0YVB1dCgiYmFja3VwIix7YXQ6bWFuLnVwZGF0ZWRBdH0pOwogIGF3YWl0IHNob3dTdGF0ZSgpO0JLLmluZm89bWFuO2JrTXNnKGDlvqnlhYPlrozkuobvvJoke25hbWVzLmxlbmd0aH3jgrDjg6vjg7zjg5fvvI8ke2NudC50b0xvY2FsZVN0cmluZygpfeS7tmApOwogfWNhdGNoKGUpe2JrTXNnKCLlvqnlhYPjgavlpLHmlZfjgZfjgb7jgZfjgZ/vvJoiK2UubWVzc2FnZSx0cnVlKX0KIGZpbmFsbHl7QksuYnVzeT1mYWxzZTtia1JlbmRlcigpfQp9CmZ1bmN0aW9uIGJrU2NoZWR1bGUobXMpewogaWYoIUJLLmF1dG98fCFCSy5wYXNzfHxCSy5wYXNzLmxlbmd0aDw4KXJldHVybjsKIGNsZWFyVGltZW91dChCSy5ydW5UKTtCSy5ydW5UPXNldFRpbWVvdXQoKCk9PntpZighU1lOQ0lORylydW5CYWNrdXAoZmFsc2UpO2Vsc2UgYmtTY2hlZHVsZSgzMDAwMCl9LG1zfHwzMDAwKTsKfQpmdW5jdGlvbiBia1NhdmVTZXR0aW5ncygpe3RyeXtsb2NhbFN0b3JhZ2Uuc2V0SXRlbSgidXBzZXRfYmsiLEpTT04uc3RyaW5naWZ5KHtwYXNzOkJLLnBhc3MsYXV0bzpCSy5hdXRvfSkpfWNhdGNoKGUpe319CmFzeW5jIGZ1bmN0aW9uIGJrSW5pdCgpewogdHJ5e2NvbnN0IG89SlNPTi5wYXJzZShsb2NhbFN0b3JhZ2UuZ2V0SXRlbSgidXBzZXRfYmsiKXx8Int9Iik7QksucGFzcz1vLnBhc3N8fCIiO0JLLmF1dG89by5hdXRvIT09ZmFsc2V9Y2F0Y2goZSl7fQogJCgiYmtQYXNzIikudmFsdWU9QksucGFzczskKCJia0F1dG8iKS5jaGVja2VkPUJLLmF1dG87CiAkKCJia1Bhc3MiKS5vbmNoYW5nZT0oKT0+e0JLLnBhc3M9JCgiYmtQYXNzIikudmFsdWUudHJpbSgpO0JLLmlkPSIiO0JLLmluZm89bnVsbDtCSy5tc2c9IiI7YmtTYXZlU2V0dGluZ3MoKTtpZihCSy5wYXNzLmxlbmd0aD49OClia1JlZnJlc2goKTtlbHNlIGJrUmVuZGVyKCl9OwogJCgiYmtTaG93Iikub25jbGljaz0oKT0+e2NvbnN0IHA9JCgiYmtQYXNzIik7cC50eXBlPXAudHlwZT09PSJwYXNzd29yZCI/InRleHQiOiJwYXNzd29yZCI7JCgiYmtTaG93IikudGV4dENvbnRlbnQ9cC50eXBlPT09InBhc3N3b3JkIj8i6KGo56S6Ijoi6Zqg44GZIn07CiAkKCJia0F1dG8iKS5vbmNoYW5nZT0oKT0+e0JLLmF1dG89JCgiYmtBdXRvIikuY2hlY2tlZDtia1NhdmVTZXR0aW5ncygpO2JrUmVuZGVyKCk7aWYoQksuYXV0bylia1NjaGVkdWxlKDIwMDApfTsKICQoImJrTm93Iikub25jbGljaz0oKT0+cnVuQmFja3VwKGZhbHNlKTsKICQoImJrRnVsbCIpLm9uY2xpY2s9KCk9PntpZihjb25maXJtKCLjgZnjgbnjgabjga7jg4fjg7zjgr/jgpLjgIHjgYLjgonjgZ/jgoHjgabkv53lrZjjgZfnm7TjgZfjgb7jgZnjgILjgojjgo3jgZfjgYTjgafjgZnjgYvvvJ8iKSlydW5CYWNrdXAodHJ1ZSl9OwogJCgiYmtSZXN0b3JlIikub25jbGljaz0oKT0+e2lmKGNvbmZpcm0oIuOBk+OBruerr+acq+OBruODh+ODvOOCv+OCkuOAgeODkOODg+OCr+OCouODg+ODl+OBruWGheWuueOBp+S4iuabuOOBjeOBl+OBvuOBme+8iOODkOODg+OCr+OCouODg+ODl+OBq+OBguOCi+ODh+ODvOOCv+OBoOOBkeOBjOWvvuixoeOBp+OBme+8ieOAguOCiOOCjeOBl+OBhOOBp+OBmeOBi++8nyIpKXJ1blJlc3RvcmUoKX07CiB0cnl7Y29uc3QgZD1hd2FpdCBtZXRhR2V0KCJkaXJ0eSIpO2lmKEFycmF5LmlzQXJyYXkoZCkpZC5mb3JFYWNoKHg9PkJLLmRpcnR5LmFkZCh4KSl9Y2F0Y2goZSl7fQogdHJ5e2lmKG5hdmlnYXRvci5zdG9yYWdlJiZuYXZpZ2F0b3Iuc3RvcmFnZS5wZXJzaXN0KW5hdmlnYXRvci5zdG9yYWdlLnBlcnNpc3QoKS5jYXRjaCgoKT0+e30pfWNhdGNoKGUpe30KIGJrUmVuZGVyKCk7CiBpZihCSy5wYXNzLmxlbmd0aD49OCl7YXdhaXQgYmtSZWZyZXNoKCk7aWYoQksuZGlydHkuc2l6ZSlia1NjaGVkdWxlKDUwMDApfQogc2V0SW50ZXJ2YWwoKCk9PntpZihCSy5hdXRvJiZCSy5wYXNzLmxlbmd0aD49OCYmQksuZGlydHkuc2l6ZSYmIUJLLmJ1c3kmJiFTWU5DSU5HKXJ1bkJhY2t1cChmYWxzZSl9LHdpbmRvdy5fX0JLX1RJQ0t8fDkwMDAwMCk7Cn0KCgoKLyogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAqIOazouS5seW6puOBruWGjeagoeatowogKiAg55uu55qE77ya5rOi5Lmx5bqm44Gu44CM5b2T44Gf44KK5pa544CN44KS44CB6Ieq5YiG44Gu6YGO5Y6744OH44O844K/44Gn56K644GL44KB44CB5L+h6aC844Gn44GN44KL5pWw5a2X44Gg44GR44KS5Ye644GZ44CCCiAqICDjgoTjgovjgZPjgajvvJoKICogICAxKSDpgY7ljrvjga7jg6zjg7zjgrnjgpLmmYLns7vliJfjgasx44Gk44Ga44Gk5YaN54++44GX44CB44Os44O844K55YmN44Gr5YiG44GL44KL5oOF5aCx44Gg44GR44Gn5rOi5Lmx5bqm44KS6KiI566XCiAqICAgMikg54++6KGM44Oi44OH44Or44GM5a2m57+S44Gr5L2/44Gj44Gm44GE44Gq44GE5pyf6ZaT77yITU9ERUxfVFJBSU5fRU5E5Lul6ZmN77yJ44Gn44CB5a6f6Zqb44Gu5rOi5Lmx546H44Go56qB44GN5ZCI44KP44Gb44KLCiAqICAgMykg44Kz44O844K55Yil44Gu6YGO5Y675rOi5Lmx546H77yI6ZaL5YKs5aC0w5foip3jg4DDl+i3nembosOX44Kv44Op44K577yJ44Gq44Gp44KS6Laz44GX44Gf5paw44Oi44OH44Or44KS5L2c44KK44CB5ZCM44GY5pyf6ZaT44Gn5q+U6LyDCiAqICAgNCkg5a++5pWw5pCN5aSx44GM5piO56K644Gr6Imv44GP44Gq44Gj44Gf44Go44GN44Gg44GR5o6h55So44CC44Gd44GG44Gn44Gq44GR44KM44Gw54++6KGM44Gu44G+44G+44Gr44GX44Gm44CB5a6f57i+546H44Gg44GR5qSc6Ki85YCk44Gr5beu44GX5pu/44GI44KLCiAqICDms6LkubHvvJ0z552A5Lul5YaF44Gu6aas44Gu5Lq65rCX44Gu5ZCI6KiI44GM6Za+5YCkKOePvuihjOODouODh+ODq+OBqOWQjOOBmDE1KeS7peS4igogKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09ICovCmNvbnN0IFVQS0VZPSJrZWliYV91cHNldF92MSI7CmNvbnN0IHNpZ209ej0+MS8oMStNYXRoLmV4cCgteikpLGxndD1wPT57cD1NYXRoLm1pbiguOTk5LE1hdGgubWF4KC4wMDEscCkpO3JldHVybiBNYXRoLmxvZyhwLygxLXApKX07CmZ1bmN0aW9uIHdpbHNvbihrLG4pe2lmKCFuKXJldHVyblswLDFdO2NvbnN0IHo9MS45NixwPWsvbixkPTEreip6L24sYz1wK3oqei8oMipuKSxhPXoqTWF0aC5zcXJ0KHAqKDEtcCkvbit6KnovKDQqbipuKSk7cmV0dXJuWyhjLWEpL2QsKGMrYSkvZF19CmNvbnN0IGRpc3RCPWQ9Pk1hdGgubWF4KDEwMDAsTWF0aC5taW4oMzIwMCxNYXRoLnJvdW5kKChkfHwwKS8yMDApKjIwMCkpOwpjb25zdCBsdmxHPShsLGcpPT4obHx8MCkrKGc+PTI/IkciOiIiKTsKCi8qIOODrOODvOOCueOBrumbhuioiO+8iOihjOOCkuWFqOmDqOaMgeOBn+OBmuOBq+a4iOOCgOi7veOBhOW9ou+8ieKGkiDjg6zjg7zjgrnmg4XloLEgKi8KZnVuY3Rpb24gYWdnQWRkKG1hcCxyKXsKIGlmKCFyLnJhY2VJZHx8IXIuaG9yc2V8fHIuZmluaXNoPT1udWxsKXJldHVybjsKIGxldCBhPW1hcC5nZXQoci5yYWNlSWQpOwogaWYoIWEpbWFwLnNldChyLnJhY2VJZCxhPXtpZDpTdHJpbmcoci5yYWNlSWQpLGRhdGU6ci5kYXRlLHN1cmY6ci5zdXJmLGRpc3Q6ci5kaXN0LGx2bDpyLmx2bHx8MCxncmQ6ci5ncmR8fDAsZ2M6MCxOOjAsdDpbXSxwZjpbXSxqdW1wOmZhbHNlfSk7CiBpZighYS5nYyYmci5nYylhLmdjPXIuZ2M7CiBhLk4rKztpZihyLmZpbmlzaDw9MyYmci5wb3A+MClhLnQucHVzaChbci5maW5pc2gsci5wb3BdKTsKIGlmKHIucG9wPjApYS5wZi5wdXNoKFtyLnBvcCxyLmZpbmlzaF0pOwogaWYoL+manOWusy8udGVzdChTdHJpbmcoci5yYWNlTmFtZXx8IiIpKSlhLmp1bXA9dHJ1ZTsKfQpmdW5jdGlvbiBhZ2dJbmZvKGEpewogaWYoIWF8fGEuTjw2fHxhLmp1bXApcmV0dXJuIG51bGw7CiBjb25zdCB2PS9eXGR7MTJ9JC8udGVzdChhLmlkKT9hLmlkLnNsaWNlKDQsNik6KFN0cmluZyhhLmlkKS5zcGxpdCgiLSIpWzNdfHwiIiksbm89L15cZHsxMn0kLy50ZXN0KGEuaWQpP051bWJlcihhLmlkLnNsaWNlKDEwLDEyKSk6KE51bWJlcihTdHJpbmcoYS5pZCkuc3BsaXQoIi0iKVs0XSl8fDApOwogY29uc3QgdD1hLnQuc2xpY2UoKS5zb3J0KCh4LHkpPT54WzBdLXlbMF0pOwogY29uc3QgeT10Lmxlbmd0aD49Mz8odFswXVsxXSt0WzFdWzFdK3RbMl1bMV0+PVVFLkFYSVMudXBzZXQudGhyPzE6MCk6bnVsbDsKIHJldHVybntkYXRlOmEuZGF0ZSx2LG5vLHN1cmY6YS5zdXJmLGRpc3Q6YS5kaXN0LGx2bDphLmx2bCxncmQ6YS5ncmQsZ2M6YS5nY3x8MCxOOmEuTix5fTsKfQoKLyog6ISa6LOq77yaMeOCs+ODvOODiuODvOOBruS9jee9ruOBruWJsuWQiO+8iDA95YWI6aCt44CBMT3mnIDlvozmlrnvvInjgILpgJrpgY7poIbkvY3jgaTjgY3jga7miJDnuL7jgYzjgYLjgovppqzjgaDjgZEgKi8KZnVuY3Rpb24gY29ybmVyRnJhYyhjb3JuZXIsTil7CiBpZighQXJyYXkuaXNBcnJheShjb3JuZXIpfHwhY29ybmVyLmxlbmd0aHx8IU58fE48NClyZXR1cm4gbnVsbDsKIHJldHVybiBNYXRoLm1pbigxLE1hdGgubWF4KDAsKGNvcm5lclswXS0xKS8oTi0xKSkpOwp9Ci8qIOODrOODvOOCueOBruODmuODvOOCueeJueW+tOmHj++8muWFiOihjOmmrOOBruWkmuOBleODu+iEmuizquOBruOBsOOCieOBpOOBjeOAguWNiuaVsOS7peS4iuOBrummrOOBq+iEmuizquODh+ODvOOCv+OBjOeEoeOBkeOCjOOBsOWFqOmDqDAgKi8KZnVuY3Rpb24gcGFjZUZlYXQocnVubmVycyxzdG9yZSl7CiBjb25zdCBOPXJ1bm5lcnMubGVuZ3RoO2xldCBrPTAsbGVhZD0wLGZyb250PTAsc3VtPTAsc3VtMj0wOwogZm9yKGNvbnN0IHIgb2YgcnVubmVycyl7CiAgY29uc3QgaD1zdG9yZS5oLmdldChyLmhvcnNlKTtpZighaCljb250aW51ZTsKICBjb25zdCB2PWgucnVucy5tYXAoeD0+eFs2XSkuZmlsdGVyKHg9PnghPW51bGwmJng+PTApO2lmKHYubGVuZ3RoPDIpY29udGludWU7CiAgY29uc3Qgdz12LnNsaWNlKC01KSxtPXcucmVkdWNlKChhLGIpPT5hK2IsMCkvdy5sZW5ndGg7CiAgaysrO3N1bSs9bTtzdW0yKz1tKm07aWYobTw9LjE1KWxlYWQrKztpZihtPD0uMzApZnJvbnQrKzsKIH0KIGlmKCFOfHxrPE4qLjUpcmV0dXJuWzAsMCwwLDAsMF07CiBjb25zdCBtZWFuPXN1bS9rLHNkPU1hdGguc3FydChNYXRoLm1heCgwLHN1bTIvay1tZWFuKm1lYW4pKTsKIHJldHVybltrL04sbGVhZC9OKjQsZnJvbnQvTioyLG1lYW4tLjUsc2RdOwp9CgovKiDlkITppqzjga4z552A5YaF56K6546H44Go5Lq65rCX6aCG5L2N44GL44KJ44CB44CMM+edgOS7peWGheOBruS6uuawl+OBruWQiOioiOOBjOmWvuWApOS7peS4iuOAjeOBq+OBquOCi+eiuueOh+OCkuOCt+ODn+ODpeODrOODvOOCt+ODp+ODs+OBp+imi+epjeOCguOCiwogICDvvIjph43jgb/vvJ3norrnjofDtygx4oiS56K6546HKeOBp+OAgTPpoK3jgpLpoIbjgavmir3pgbjjgILmr47lm57lkIzjgZjntZDmnpzjgavjgarjgovjgojjgYbjgIHkubHmlbDjga/jg6zjg7zjgrnlhoXlrrnjgYvjgonmsbrjgoHjgovvvIkgKi8KZnVuY3Rpb24gc2ltVXBzZXQocCxwb3BzLHRocil7CiBjb25zdCBOPXAubGVuZ3RoO2xldCBzZWVkPTIxNjYxMzYyNjE7CiBmb3IobGV0IGk9MDtpPE47aSsrKXNlZWQ9TWF0aC5pbXVsKHNlZWReKE1hdGgucm91bmQocFtpXSoxMDAwKStwb3BzW2ldKjc5MTkpLDE2Nzc3NjE5KT4+PjA7CiBjb25zdCBybmQ9KCk9PntzZWVkPShzZWVkKzB4NkQyQjc5RjUpPj4+MDtsZXQgdD1zZWVkO3Q9TWF0aC5pbXVsKHReKHQ+Pj4xNSksdHwxKTt0Xj10K01hdGguaW11bCh0Xih0Pj4+NyksdHw2MSk7cmV0dXJuKCh0Xih0Pj4+MTQpKT4+PjApLzQyOTQ5NjcyOTZ9OwogY29uc3Qgdz1wLm1hcCh4PT5NYXRoLm1heCgxZS00LHgvKDEtTWF0aC5taW4oLjk5OSx4KSkpKTsKIGNvbnN0IEs9MzAwO2xldCBoaXQ9MCxzdW09MCxzdW0yPTA7CiBmb3IobGV0IGs9MDtrPEs7aysrKXsKICBjb25zdCB1c2VkPUFycmF5KE4pLmZpbGwoZmFsc2UpO2xldCBTPTA7CiAgZm9yKGxldCBqPTA7ajwzO2orKyl7CiAgIGxldCB0b3Q9MDtmb3IobGV0IGk9MDtpPE47aSsrKWlmKCF1c2VkW2ldKXRvdCs9d1tpXTsKICAgbGV0IHg9cm5kKCkqdG90LHBpY2s9LTE7CiAgIGZvcihsZXQgaT0wO2k8TjtpKyspe2lmKHVzZWRbaV0pY29udGludWU7eC09d1tpXTtpZih4PD0wKXtwaWNrPWk7YnJlYWt9fQogICBpZihwaWNrPDApe2ZvcihsZXQgaT1OLTE7aT49MDtpLS0paWYoIXVzZWRbaV0pe3BpY2s9aTticmVha319CiAgIHVzZWRbcGlja109dHJ1ZTtTKz1wb3BzW3BpY2tdOwogIH0KICBpZihTPj10aHIpaGl0Kys7c3VtKz1TO3N1bTIrPVMqUzsKIH0KIGNvbnN0IG09c3VtL0s7cmV0dXJuW2xndCgoaGl0Ky41KS8oSysxKSksbS8xNSxNYXRoLnNxcnQoTWF0aC5tYXgoMCxzdW0yL0stbSptKSkvMTBdOwp9Ci8qIDHjg6zjg7zjgrnjga7luILloLTovrzjgb/jga7nibnlvrTvvJrpgY7ljrvmiJDnuL7jg6Ljg4fjg6vjga7norrnjofjgajjgIHkurrmsJfpoIbkvY3jga7lrp/nuL7njofjgpLljYrjgIXjgafmt7fjgZzjgZ/norrnjocg4oaSIOOCt+ODn+ODpeODrOODvOOCt+ODp+ODsyAqLwpmdW5jdGlvbiBzaW1GZWF0KHBQLHBvcHMsTixwcmkpewogY29uc3Qgej1wUC5tYXAoKHAsaSk9Pi41KmxndChwKSsuNSpsZ3QocHJpLnJhdGUocG9wc1tpXSxOKSkpOwogcmV0dXJuIHNpbVVwc2V0KG5vcm1TdW0oeiwzKSxwb3BzLFVFLkFYSVMudXBzZXQudGhyKTsKfQoKLyog5qSc6Ki844Gu5YWx5pyJ44Kt44Oj44OD44K344Ol77ya5aW96LWw546H44Go5rOi5Lmx5bqm44Gu5qSc6Ki844Gv44CB5ZCM44GY44Os44O844K544Gn5ZCM44GY6YeN44GE6KiI566X77yI6YGO5Y675oiQ57i+44Oi44OH44Or44Gu56K6546H44O754m55b606YeP77yJ44KS44GZ44KL44CCCiAgIOODh+ODvOOCv+OBruWGheWuueOBjOWQjOOBmOmWk+OBr+e1kOaenOOCkuS9v+OBhOWbnuOBl+OAgTLjgaTnm67jga7mpJzoqLzjgpLpgJ/jgY/jgZnjgovvvIjjg4fjg7zjgr/jgYzlpInjgo/jgovjgajoh6rli5XjgafkvZzjgornm7TjgZnvvIkgKi8KY29uc3QgV0ZDPW5ldyBNYXAoKTtsZXQgV0ZDX1NJRz0iIjsKZnVuY3Rpb24gd2ZTeW5jKHJhY2VzKXsKIGxldCBoPXJhY2VzLmxlbmd0aDsKIGZvcihjb25zdCByYyBvZiByYWNlcyl7aD0oTWF0aC5pbXVsKGgsMzEpK3JjLnJvd3MubGVuZ3RoKXwwO2NvbnN0IHIwPXJjLnJvd3NbMF07aWYocjApaD0oTWF0aC5pbXVsKGgsMzEpKyhyMC5maW5pc2h8fDApKjcrKHIwLnBvcHx8MCkqMTMrKHJjLmRhdGUuY2hhckNvZGVBdCg5KXx8MCkpfDB9CiBjb25zdCBzaWc9cmFjZXMubGVuZ3RoKyJ8IisocmFjZXMubGVuZ3RoP3JhY2VzW3JhY2VzLmxlbmd0aC0xXS5kYXRlOiIiKSsifCIraDsKIGlmKHNpZyE9PVdGQ19TSUcpe1dGQy5jbGVhcigpO1dGQ19TSUc9c2lnfQp9CmNvbnN0IHdmR2V0PWlkPT57bGV0IGM9V0ZDLmdldChpZCk7aWYoIWMpe2M9e307V0ZDLnNldChpZCxjKX1yZXR1cm4gY307CgovKiDjgrPjg7zjgrnliKXjga7pgY7ljrvms6LkubHnjofvvIjlsJHjgarjgYTjg4fjg7zjgr/jga/lhajkvZPjgbjlr4TjgZvjgovvvIkgKi8KY2xhc3MgVXBQcml7CiBjb25zdHJ1Y3Rvcigpe3RoaXMuYmFzZT17bjowLHU6MH07dGhpcy5tPW5ldyBNYXAoKX0KIF9rKGkpe3JldHVyblsiViIraS52LCJDIitpLnYrInwiK2kuc3VyZisifCIrZGlzdEIoaS5kaXN0KSwiTCIraS5zdXJmKyJ8IitkaXN0QihpLmRpc3QpKyJ8IitsdmxHKGkubHZsLGkuZ3JkKSwiTiIrKGkubm98fDApLCJHIitpLnN1cmYrInwiKyhpLmdjfHwwKV19CiBhZGQoaSl7aWYoIWl8fGkueT09bnVsbClyZXR1cm47dGhpcy5iYXNlLm4rKzt0aGlzLmJhc2UudSs9aS55O2Zvcihjb25zdCBrIG9mIHRoaXMuX2soaSkpe2xldCB4PXRoaXMubS5nZXQoayk7aWYoIXgpdGhpcy5tLnNldChrLHg9e246MCx1OjB9KTt4Lm4rKzt4LnUrPWkueX19CiBmZWF0KGkpewogIGNvbnN0IGI9dGhpcy5iYXNlLm4+MjAwP3RoaXMuYmFzZS51L3RoaXMuYmFzZS5uOi4yODUsSz00MDsKICBjb25zdCBzaD0oayxwYXIpPT57Y29uc3QgeD10aGlzLm0uZ2V0KGspfHx7bjowLHU6MH07cmV0dXJuKHgudStLKnBhcikvKHgubitLKX07CiAgY29uc3QgW2t2LGtjLGtsLGtuLGtnXT10aGlzLl9rKGkpLHB2PXNoKGt2LGIpLHBjPXNoKGtjLHB2KSxwbD1zaChrbCxiKSxwbj1zaChrbixiKSxwZz1zaChrZyxiKSxsYj1sZ3QoYik7CiAgcmV0dXJuW2xndChwdiktbGIsbGd0KHBjKS1sYixsZ3QocGwpLWxiLGxndChwbiktbGIsbGd0KHBnKS1sYl07CiB9Cn0KCi8qIOODreOCuOOCueODhuOCo+ODg+OCr+WbnuW4sO+8iOODi+ODpeODvOODiOODs+azleODu0wy5q2j5YmH5YyW44O75qiZ5rqW5YyW77yJICovCmZ1bmN0aW9uIHNvbHZlTGluKEEsYil7CiBjb25zdCBuPWIubGVuZ3RoLE09QS5tYXAoKHIsaSk9PlsuLi5yLGJbaV1dKTsKIGZvcihsZXQgYz0wO2M8bjtjKyspewogIGxldCBwPWM7Zm9yKGxldCByPWMrMTtyPG47cisrKWlmKE1hdGguYWJzKE1bcl1bY10pPk1hdGguYWJzKE1bcF1bY10pKXA9cjsKICBbTVtjXSxNW3BdXT1bTVtwXSxNW2NdXTtjb25zdCBkPU1bY11bY118fDFlLTk7CiAgZm9yKGxldCBrPWM7azw9bjtrKyspTVtjXVtrXS89ZDsKICBmb3IobGV0IHI9MDtyPG47cisrKWlmKHIhPT1jKXtjb25zdCBmPU1bcl1bY107aWYoZilmb3IobGV0IGs9YztrPD1uO2srKylNW3JdW2tdLT1mKk1bY11ba119CiB9CiByZXR1cm4gTS5tYXAocj0+cltuXSk7Cn0KZnVuY3Rpb24gZml0TG9naXQoWCx5LGwyKXsKIGNvbnN0IG49WC5sZW5ndGgsZD1YWzBdLmxlbmd0aCxtdT1BcnJheShkKS5maWxsKDApLHNkPUFycmF5KGQpLmZpbGwoMCk7CiBmb3IoY29uc3QgciBvZiBYKWZvcihsZXQgaj0wO2o8ZDtqKyspbXVbal0rPXJbal0vbjsKIGZvcihjb25zdCByIG9mIFgpZm9yKGxldCBqPTA7ajxkO2orKylzZFtqXSs9KHJbal0tbXVbal0pKioyL247CiBmb3IobGV0IGo9MDtqPGQ7aisrKXtzZFtqXT1NYXRoLnNxcnQoc2Rbal0pO2lmKCEoc2Rbal0+PS4wNSkpc2Rbal09LjA1fSAgIC8vIOOBsOOCieOBpOOBjeOBjOOBu+OBvOeEoeOBhOWIl+OBr+OAgeWwj+OBleOBquiqpOW3ruOBp+WJsuOBo+OBpuW3qOWkp+OBquWApOOBq+OBquOCieOBquOBhOOCiOOBhuOAgeS4i+mZkOOCkuioreOBkeOCiwogY29uc3QgWj1YLm1hcChyPT5bMSwuLi5yLm1hcCgodixqKT0+KHYtbXVbal0pL3NkW2pdKV0pLEQ9ZCsxLHc9QXJyYXkoRCkuZmlsbCgwKTsKIGZvcihsZXQgaXQ9MDtpdDwzMDtpdCsrKXsKICBjb25zdCBnPUFycmF5KEQpLmZpbGwoMCksSD1BcnJheS5mcm9tKHtsZW5ndGg6RH0sKCk9PkFycmF5KEQpLmZpbGwoMCkpOwogIGZvcihsZXQgaT0wO2k8bjtpKyspe2NvbnN0IHo9WltpXTtsZXQgcz0wO2ZvcihsZXQgaj0wO2o8RDtqKyspcys9d1tqXSp6W2pdOwogICBjb25zdCBwPXNpZ20ocyksZT1wLXlbaV0scT1wKigxLXApOwogICBmb3IobGV0IGo9MDtqPEQ7aisrKXtnW2pdKz1lKnpbal07Zm9yKGxldCBrPWo7azxEO2srKylIW2pdW2tdKz1xKnpbal0qeltrXX19CiAgZm9yKGxldCBqPTE7ajxEO2orKyl7Z1tqXSs9bDIqd1tqXTtIW2pdW2pdKz1sMn0KICBmb3IobGV0IGo9MDtqPEQ7aisrKWZvcihsZXQgaz0wO2s8ajtrKyspSFtqXVtrXT1IW2tdW2pdOwogIEhbMF1bMF0rPTFlLTk7CiAgY29uc3QgZHc9c29sdmVMaW4oSCxnKTtsZXQgbXg9MDtmb3IobGV0IGo9MDtqPEQ7aisrKXt3W2pdLT1kd1tqXTtteD1NYXRoLm1heChteCxNYXRoLmFicyhkd1tqXSkpfQogIGlmKG14PDFlLTcpYnJlYWs7CiB9CiByZXR1cm57dyxtdSxzZH07Cn0KY29uc3QgcHJlZExvZ2l0PShtLHgpPT57aWYobS50eXBlPT09ImdibSJ8fG0udHlwZT09PSJiYWciKXJldHVybiBnYm1Mb2dpdChtLHgpO2xldCBzPW0ud1swXTtmb3IobGV0IGo9MDtqPHgubGVuZ3RoO2orKyl7Y29uc3Qgej0oeFtqXS1tLm11W2pdKS9tLnNkW2pdO3MrPW0ud1tqKzFdKk1hdGgubWF4KC01LE1hdGgubWluKDUseikpfXJldHVybiBzfTsgICAvLyDlrabnv5LmmYLjga7nr4Tlm7LjgpLlpKfjgY3jgY/lpJbjgozjgZ/lhaXlipvjgafmmrTjgozjgarjgYTjgojjgYbCsTXjgavmipHjgYjjgosKCi8qIOipleS+oeaMh+aome+8muWvvuaVsOaQjeWkseODu+ODluODqeOCpOODpOODvOODu0FVQ+ODu+i8g+ato+iqpOW3rihFQ0UpICovCmZ1bmN0aW9uIGF1Y09mKHAseSl7CiBjb25zdCBpZHg9cC5tYXAoKF8saSk9PmkpLnNvcnQoKGEsYik9PnBbYV0tcFtiXSk7bGV0IHJzPTAsbjE9MDsKIGZvcihsZXQgcj0wO3I8aWR4Lmxlbmd0aDtyKyspe2lmKHlbaWR4W3JdXSl7cnMrPXIrMTtuMSsrfX0KIGNvbnN0IG4wPXkubGVuZ3RoLW4xO3JldHVybiBuMSYmbjA/KHJzLW4xKihuMSsxKS8yKS8objEqbjApOi41Owp9CmZ1bmN0aW9uIG1ldHJpY3NPZihwLHkpewogY29uc3Qgbj15Lmxlbmd0aDtsZXQgbGw9MCxicj0wOwogZm9yKGxldCBpPTA7aTxuO2krKyl7Y29uc3QgcT1NYXRoLm1pbigxLTFlLTksTWF0aC5tYXgoMWUtOSxwW2ldKSk7bGwtPXlbaV0/TWF0aC5sb2cocSk6TWF0aC5sb2coMS1xKTticis9KHBbaV0teVtpXSkqKjJ9CiBjb25zdCBpZHg9cC5tYXAoKF8saSk9PmkpLnNvcnQoKGEsYik9PnBbYV0tcFtiXSksQj0xMDtsZXQgZWNlPTA7CiBmb3IobGV0IGI9MDtiPEI7YisrKXtjb25zdCBzPWlkeC5zbGljZShNYXRoLmZsb29yKGIqbi9CKSxNYXRoLmZsb29yKChiKzEpKm4vQikpO2lmKCFzLmxlbmd0aCljb250aW51ZTsKICBjb25zdCBtcD1zLnJlZHVjZSgoYSxpKT0+YStwW2ldLDApL3MubGVuZ3RoLG15PXMucmVkdWNlKChhLGkpPT5hK3lbaV0sMCkvcy5sZW5ndGg7ZWNlKz1NYXRoLmFicyhtcC1teSkqcy5sZW5ndGgvbn0KIHJldHVybntuLGxsOmxsL24sYnJpZXI6YnIvbixhdWM6YXVjT2YocCx5KSxlY2V9Owp9CgovKiDnrYnntJrvvJrkuojmuKznorrnjofjga7pq5jjgYTpoIbjgavkuIrkvY0gMyUgLyA3JSAvIDEyJSAvIDIwJSAvIDI4JSAvIOaui+OCiu+8iFNTUy9TUy9TL0EvQi9D77yJICovCmNvbnN0IFVQX1NIQVJFPVtbIlNTUyIsLjAzXSxbIlNTIiwuMDddLFsiUyIsLjEyXSxbIkEiLC4yMF0sWyJCIiwuMjhdLFsiQyIsLjMwXV07CmZ1bmN0aW9uIG1ha2VDdXRzKHBzKXsKIGNvbnN0IHM9cHMuc2xpY2UoKS5zb3J0KChhLGIpPT5iLWEpO2xldCBhY2M9MDtjb25zdCBjdXRzPVtdOwogZm9yKGNvbnN0IFtnLHNoXSBvZiBVUF9TSEFSRSl7YWNjKz1zaDtpZihnPT09IkMiKXtjdXRzLnB1c2goW2csLTFdKTticmVha31jdXRzLnB1c2goW2csc1tNYXRoLm1pbihzLmxlbmd0aC0xLE1hdGgubWF4KDAsTWF0aC5yb3VuZChzLmxlbmd0aCphY2MpLTEpKV1dKX0KIHJldHVybiBjdXRzOwp9CmNvbnN0IGdyYWRlT2Y9KGN1dHMscCk9Pntmb3IoY29uc3QgW2csY10gb2YgY3V0cylpZihwPj1jKXJldHVybiBnO3JldHVybiJDIn07CmZ1bmN0aW9uIGdyYWRlVGFibGUoY3V0cyxwcyx5cyl7CiBjb25zdCB0PXt9O1VQX1NIQVJFLmZvckVhY2goKFtnXSk9PnRbZ109e246MCxrOjB9KTsKIHBzLmZvckVhY2goKHAsaSk9Pntjb25zdCB4PXRbZ3JhZGVPZihjdXRzLHApXTt4Lm4rKzt4LmsrPXlzW2ldfSk7CiBmb3IoY29uc3QgZyBpbiB0KXtjb25zdCB4PXRbZ10sdz13aWxzb24oeC5rLHgubik7eC5yYXRlPXgubj94LmsveC5uOjA7eC5sbz13WzBdO3guaGk9d1sxXX0KIHJldHVybiB0Owp9CgovKiDmlrDjg6Ljg4fjg6vjga7lhaXlipvvvJrnj77ooYzjg6Ljg4fjg6vjga7nibnlvrTph48oMTcpIO+8iyDjgqrjg4PjgrrnibnlvrTph48oNywg44Gq44GR44KM44GwMCkg77yLIOOCquODg+OCuuacieeEoSDvvIsg44Kz44O844K55Yil44Gu6YGO5Y675rOi5Lmx546HKDMpICovCmZ1bmN0aW9uIHVwWCh1LGUpewogY29uc3Qgb2Rkcz11Lm1vZGU9PT0ib2RkcyI7CiByZXR1cm5bLi4udS5mLnNsaWNlKDEsMTgpLC4uLihvZGRzP3UuZi5zbGljZSgxOCwyNSk6WzAsMCwwLDAsMCwwLDBdKSxvZGRzPzE6MCwuLi5lXTsKfQovKiDov73liqDmnZDmlpnvvJrkurrmsJfkuIrkvY0z6aCt77yI56K6546H6aCG77yJ44Gu6YGT5oKq44Gu6Ium5omL5bqm44O76Led6Zui5aSJ5pu044O75LyR44G/5piO44GR44O76Iqd44OA5pu/44KP44KK44CB6ZaL5YKs5pel55uu44CB44OP44Oz44OH44CB54md6aas6ZmQ5a6aICovCmZ1bmN0aW9uIGV4QWRkKHN0LHIpewogaWYoci5maW5pc2g9PW51bGx8fCFyLmhvcnNlKXJldHVybjtzdC5leD1zdC5leHx8bmV3IE1hcCgpOwogbGV0IHg9c3QuZXguZ2V0KHIuaG9yc2UpO2lmKCF4KXN0LmV4LnNldChyLmhvcnNlLHg9e2Q6IiIsZGlzdDowLHN1cmY6bnVsbCx3OltbMCwwXSxbMCwwXSxbMCwwXV19KTsKIGlmKHIuZGF0ZT49eC5kKXt4LmQ9ci5kYXRlO3guZGlzdD1yLmRpc3Q7eC5zdXJmPXIuc3VyZn0KIGlmKHIuZ2Mpe2NvbnN0IHc9eC53W3IuZ2NdO3dbMF0rKztpZihyLmZpbmlzaDw9Myl3WzFdKyt9fQpmdW5jdGlvbiBleEZlYXQoc3QsUixwUCxjKXsKIGNvbnN0IHRvcD1SLm1hcCgocixqKT0+aikuc29ydCgoYSxiKT0+cFBbYl0tcFBbYV0pLnNsaWNlKDAsMyksZj1bMCwwLDAsMF07CiBmb3IoY29uc3QgaiBvZiB0b3Ape2NvbnN0IHg9c3QuZXgmJnN0LmV4LmdldChSW2pdLmhvcnNlKTtpZigheCljb250aW51ZTsKICBjb25zdCByYXRlPXc9Pih3WzFdKzEpLyh3WzBdKzQpOwogIGlmKGMuZ2M9PT0yJiZ4LndbMl1bMF0pZlswXSs9KHJhdGUoeC53WzFdKS1yYXRlKHgud1syXSkpLzM7CiAgaWYoeC5kaXN0JiZNYXRoLmFicyh4LmRpc3QtYy5kaXN0KT49MjAwKWZbMV0rPTEvMzsKICBpZih4LmQmJihEYXRlLnBhcnNlKGMuZGF0ZSktRGF0ZS5wYXJzZSh4LmQpKS84NjRlNT49OTApZlsyXSs9MS8zOwogIGlmKHguc3VyZiE9bnVsbCYmeC5zdXJmIT09Yy5zdXJmKWZbM10rPTEvM30KIHJldHVyblsuLi5mLChjLmRheXx8MCkvMTIsYy5kYXk/MDoxLC/jg4/jg7Pjg4cvLnRlc3QoYy5uYW1lKT8xOjAsL+eJnS8udGVzdChjLm5hbWUpPzE6MF19CmZ1bmN0aW9uIHVwc2V0Q3VzdG9tKE0sdSxlLHBjLHNpbSxleCl7CiBpZighTSlyZXR1cm4gbnVsbDsKIGxldCB6O2NvbnN0IHowPWxndCh1LnAwKSx4eD0oKT0+e2xldCB4PXVwWCh1LGUpO2lmKE0ucGFjZSl4PVsuLi54LC4uLihwY3x8WzAsMCwwLDAsMF0pXTtpZihNLnNpbSl4PVsuLi54LHNpbT8xOjAsLi4uKHNpbXx8WzAsMCwwXSldO2lmKE0uZXgpeD1bLi4ueCwuLi5leF07cmV0dXJuIHh9OwogaWYoTS5raW5kPT09Im9sZCIpej16MDsKIGVsc2UgaWYoTS5raW5kPT09Im5ldyIpej1wcmVkTG9naXQoTS5tb2RlbCx4eCgpKTsKIGVsc2UgaWYoTS5raW5kPT09ImJsZW5kIil6PSh6MCtwcmVkTG9naXQoTS5tb2RlbCx4eCgpKSkvMjsKIGVsc2UgcmV0dXJuIG51bGw7CiBjb25zdCBwPXNpZ20oeiksZz1ncmFkZU9mKE0uY3V0cyxwKSxyPU0ucmF0ZXMmJk0ucmF0ZXNbZ118fHt9OwogcmV0dXJue2dyYWRlOmcscCxyYXRlOnIucmF0ZT8/bnVsbCxsbzpyLmxvPz9udWxsLGhpOnIuaGk/P251bGwsbjpyLm4/PzB9Owp9CmNvbnN0IGdldFVwc2V0TW9kZWw9KCk9Pnt0cnl7Y29uc3QgbT1KU09OLnBhcnNlKGxvY2FsU3RvcmFnZS5nZXRJdGVtKFVQS0VZKXx8Im51bGwiKTtyZXR1cm4gbSYmbS5jdXRzJiZtLnZlcj09PTQ/bTpudWxsfWNhdGNoKGUpe3JldHVybiBudWxsfX07ICAgLy8gdmVyOjLvvJ3jg6zjg7zjgrnnlarlj7fjga7nibnlvrTph4/jgaTjgY3jgILlj6TjgYTkv53lrZjjga/kvb/jgo/jgarjgYQKCi8qIC0tLS0tLS0tLS0g5rOi5Lmx5bqm44Gu5LqI5oOz5Yil44Gr44CB5a6f6Zqb44Gu5omV5oi744Gn56K644GL44KB44KLIC0tLS0tLS0tLS0gKi8KYXN5bmMgZnVuY3Rpb24gbG9hZFBheUZ1bGwoKXsKIGNvbnN0IG09bmV3IE1hcCgpOwogdHJ5ewogIGNvbnN0IGRheXM9YXdhaXQgUHJvbWlzZS5yYWNlKFtwYXlBbGwoKSxuZXcgUHJvbWlzZShyPT5zZXRUaW1lb3V0KCgpPT5yKFtdKSwxNTAwMCkpXSk7CiAgZm9yKGNvbnN0IGRheSBvZiBkYXlzKWZvcihjb25zdCByIG9mIChkYXkucmFjZXN8fFtdKSlpZihyLnJhY2VJZCltLnNldChyLnJhY2VJZCx7d2luOnIud2lufHxbXSxwbGFjZTpyLnBsYWNlfHxbXX0pOwogfWNhdGNoKGUpe30KIHJldHVybiBtOwp9CmNvbnN0IG1lZE9mPWE9PntpZighYS5sZW5ndGgpcmV0dXJuIG51bGw7Y29uc3Qgcz1hLnNsaWNlKCkuc29ydCgoeCx5KT0+eC15KSxtPU1hdGguZmxvb3Iocy5sZW5ndGgvMik7cmV0dXJuIHMubGVuZ3RoJTI/c1ttXTooc1ttLTFdK3NbbV0pLzJ9Owpjb25zdCBhdmdPZj1hPT5hLmxlbmd0aD9hLnJlZHVjZSgoeCx5KT0+eCt5LDApL2EubGVuZ3RoOm51bGw7Ci8qIOS6iOaDs+OBruetiee0muOBlOOBqOOBq++8muWun+mam+OBruazouS5seeOh+OAgeWNmOWLnemFjeW9k++8iOWLneOBoemmrO+8ieOAgeikh+WLnemFjeW9k++8iDPnnYDlhoUz6aCt44Gu5ZCI6KiI77yJ44CBM+edgOWGheOBruS6uuawl+OBruWQiOioiCAqLwovKiDms6LkubHluqbjga7nrYnntJrjgZTjgajjgavjgIHnqbTppqzjgpIx6aCt44Gg44GR5o6o5aWo44GX44Gf5aC05ZCI77yI56m06aas44Gu5Lit44Gn44CB6YGO5Y675oiQ57i+44Go5Lq65rCX6aCG5L2N44Gu5a6f57i+44KS5Y2K44CF44Gn5re344Gc44Gf56K6546H44GM5pyA44KC6auY44GE6aas77yJ44Gu5oiQ57i+44KS6KaL44KL44Gf44KB44Gu6YG444Gz5pa5ICovCmZ1bmN0aW9uIGhvbGVQaWNrUHJveHkoUixwUCxwcHJpLHBvcHNPayl7CiBpZighcG9wc09rfHxSLmxlbmd0aDw4KXJldHVybiBudWxsOwogY29uc3QgTj1SLmxlbmd0aCxjdXRIPU1hdGgubWF4KDUsTWF0aC5jZWlsKE4qLjQpKTtsZXQgYmVzdD0tMWU5LGJpPS0xOwogUi5mb3JFYWNoKChyLGopPT57aWYoci5wb3A+PWN1dEgpe2NvbnN0IHo9LjUqbGd0KHBQW2pdKSsuNSpsZ3QocHByaS5yYXRlKHIucG9wLE4pKTtpZih6PmJlc3Qpe2Jlc3Q9ejtiaT1qfX19KTsKIHJldHVybiBiaTwwP251bGw6e251bTpSW2JpXS5udW0saGl0OlJbYmldLmZpbmlzaDw9Mz8xOjB9Owp9CmZ1bmN0aW9uIHBheW91dFRhYmxlKHRlc3QsZ3JhZGVPZjIscGF5KXsKIGNvbnN0IHQ9e307VVBfU0hBUkUuZm9yRWFjaCgoW2ddKT0+dFtnXT17bjowLGs6MCxucDowLHdpbnM6W10scGw6W10scG9wczpbXSxobjowLGhrOjAsaHBiOjAsaHBheTowfSk7CiBmb3IoY29uc3QgcyBvZiB0ZXN0KXsKICBjb25zdCB4PXRbZ3JhZGVPZjIocyldO3gubisrO3guays9cy55OwogIGNvbnN0IHA9cGF5LmdldChzLnJhY2VJZCk7CiAgaWYocy5ocCl7eC5obisrO3guaGsrPXMuaHAuaGl0O2lmKHAmJnAucGxhY2UmJnAucGxhY2UubGVuZ3RoPj0zKXt4LmhwYisrO2NvbnN0IHE9cC5wbGFjZS5maW5kKHo9PnoubnVtYmVyPT09cy5ocC5udW0pO2lmKHEpeC5ocGF5Kz1xLnllbn19CiAgaWYoIXB8fCFwLndpbi5sZW5ndGh8fHAucGxhY2UubGVuZ3RoPDMpY29udGludWU7CiAgeC5ucCsrO3gud2lucy5wdXNoKHAud2luWzBdLnllbik7CiAgY29uc3QgcGw9cC5wbGFjZS5zbGljZSgwLDMpO3gucGwucHVzaChwbC5yZWR1Y2UoKGEsYik9PmErYi55ZW4sMCkpO3gucG9wcy5wdXNoKHBsLnJlZHVjZSgoYSxiKT0+YSsoYi5wb3B8fDApLDApKTsKIH0KIGNvbnN0IG91dD17fTsKIGZvcihjb25zdCBnIGluIHQpe2NvbnN0IHg9dFtnXTsKICBvdXRbZ109e2huOnguaG4saG9sZVJhdGU6eC5obj94LmhrL3guaG46bnVsbCxob2xlUm9pOnguaHBiP3guaHBheS8oMTAwKnguaHBiKTpudWxsLG46eC5uLHJhdGU6eC5uP3guay94Lm46MCxucDp4Lm5wLGF2Z1dpbjphdmdPZih4LndpbnMpLG1lZFdpbjptZWRPZih4LndpbnMpLAogICBzaGFyZTEwMDA6eC5ucD94LndpbnMuZmlsdGVyKHY9PnY+PTEwMDApLmxlbmd0aC94Lm5wOm51bGwsc2hhcmUzMDAwOngubnA/eC53aW5zLmZpbHRlcih2PT52Pj0zMDAwKS5sZW5ndGgveC5ucDpudWxsLAogICBhdmdQbGFjZVN1bTphdmdPZih4LnBsKSxhdmdQb3BTdW06YXZnT2YoeC5wb3BzKX07fQogcmV0dXJuIG91dDsKfQovKiDnrYnntJrjgYzkuIrjgYzjgovjgbvjganjgIHlrp/pmpvjga7miZXmiLvjgoLlpKfjgY3jgY/jgarjgaPjgabjgYTjgovjgYvvvIjpmqPjgorlkIjjgYbnrYnntJrjga7mr5TovIPjgafjgIHpgIbou6LjgYzjgYTjgY/jgaTjgYLjgovjgYvvvIkgKi8KZnVuY3Rpb24gcGF5b3V0TW9ub3RvbmUodGFiKXsKIGNvbnN0IGdzPVVQX1NIQVJFLm1hcCgoW2ddKT0+Zykscm93cz1ncy5tYXAoZz0+dGFiW2ddKS5maWx0ZXIoeD0+eC5ucD49MzApOwogbGV0IG9rPTAsdG90PTA7CiBmb3IobGV0IGk9MDtpKzE8cm93cy5sZW5ndGg7aSsrKXt0b3QrKztjb25zdCBhPXJvd3NbaV0sYj1yb3dzW2krMV07aWYoKGEuYXZnUGxhY2VTdW0/PzApPj0oYi5hdmdQbGFjZVN1bT8/MCkqLjk1JiYoYS5hdmdQb3BTdW0/PzApPj0oYi5hdmdQb3BTdW0/PzApKi45NSlvaysrfSAgIC8vIOWBtueEtuOBruWwj+OBleOBqumAhui7ou+8iDHlibLku6XlhoXvvInjga/oqLHlrrkKIHJldHVybntvayx0b3R9Owp9CgovKiAtLS0tLS0tLS0tIOaknOiovOOBqOWGjeagoeato+OBruacrOS9kyAtLS0tLS0tLS0tICovCmFzeW5jIGZ1bmN0aW9uIHJ1blVwc2V0Rml0KG9wdHMpewogb3B0cz1vcHRzfHx7fTsKIGNvbnN0IFNUQVJUPW9wdHMuc3RhcnR8fCIyMDIxLTAxLTAxIixURVNUPW9wdHMudGVzdFN0YXJ0fHxNT0RFTF9UUkFJTl9FTkQsb3V0PVtdOwogYnVzeSh0cnVlLCLmiJDnuL7jgpLoqq3jgb/ovrzjgb/kuK3igKYiKTsKIGNvbnN0IHBheUZ1bGw9b3B0cy5wYXlGdWxsfHxhd2FpdCBsb2FkUGF5RnVsbCgpOwogY29uc3QgbWFwPW5ldyBNYXAoKTsKIGF3YWl0IGZvckVhY2hSb3cocj0+e2lmKCFyLmRhdGV8fCFyLnJhY2VJZClyZXR1cm47Y29uc3Qgaz1yLmRhdGUrInwiK3IucmFjZUlkO2xldCB4PW1hcC5nZXQoayk7aWYoIXgpbWFwLnNldChrLHg9e2lkOnIucmFjZUlkLGRhdGU6ci5kYXRlLHJvd3M6W119KTt4LnJvd3MucHVzaChyKX0pOwogY29uc3QgcmFjZXM9Wy4uLm1hcC52YWx1ZXMoKV0uc29ydCgoYSxiKT0+YS5kYXRlPGIuZGF0ZT8tMTphLmRhdGU+Yi5kYXRlPzE6YS5pZDxiLmlkPy0xOjEpOwogaWYocmFjZXMubGVuZ3RoPDUwMCl7YnVzeShmYWxzZSk7cmV0dXJue2Vycm9yOiLpgY7ljrvjg4fjg7zjgr/jgYzlsJHjgarjgZnjgY7jgb7jgZnvvIgiK3JhY2VzLmxlbmd0aCsi44Os44O844K577yJ44CC5YWI44Gr6YGO5Y6744Os44O844K544KS5Y+W5b6X44GX44Gm44GP44Gg44GV44GE44CCIn19CiB3ZlN5bmMocmFjZXMpOwogY29uc3Qgc3RvcmU9bmV3IFVFLlN0b3JlKCkscHJpPW5ldyBVcFByaSgpLHBwcmk9bmV3IFBvcFByaSgpLFM9W107CiBmb3IobGV0IGk9MDtpPHJhY2VzLmxlbmd0aDtpKyspewogIGNvbnN0IHJjPXJhY2VzW2ldLGFtPW5ldyBNYXAoKTtmb3IoY29uc3QgciBvZiByYy5yb3dzKWFnZ0FkZChhbSxyKTsKICBjb25zdCBpbmZvPWFnZ0luZm8oYW0uZ2V0KFN0cmluZyhyYy5yb3dzWzBdJiZyYy5yb3dzWzBdLnJhY2VJZCkpKTsKICBpZihpbmZvJiZpbmZvLnkhPW51bGwmJnJjLmRhdGU+PVNUQVJUKXsKICAgY29uc3QgUj1yYy5yb3dzLmZpbHRlcihyPT5yLmhvcnNlJiZyLmZpbmlzaCE9bnVsbCkuc29ydCgoYSxiKT0+KGEubnVtfHwwKS0oYi5udW18fDApKTsKICAgY29uc3QgaGFzT2Rkcz1SLmV2ZXJ5KHI9PnIub2Rkcz4xKSxvZD1oYXNPZGRzP1IubWFwKHI9PnIub2Rkcyk6bnVsbDsKICAgY29uc3QgcmFjZT17ZGF0ZTpyYy5kYXRlLHN1cmY6UlswXS5zdXJmLGRpc3Q6UlswXS5kaXN0LGx2bDpSWzBdLmx2bHx8MCxncmQ6UlswXS5ncmR8fDAscnVubmVyczpSfTsKICAgdHJ5ewogICAgY29uc3Qgd2M9d2ZHZXQocmMucm93c1swXS5yYWNlSWQpOwogICAgaWYoIXdjLnUpe2NvbnN0IGE9VUUuYXhpc1Byb2JzKHJhY2Usc3RvcmUsb2QpO3djLnU9VUUudXBzZXRGZWF0dXJlcyhyYWNlLHN0b3JlLG9kLGEpO3djLnVQUD1hLnBQfQogICAgY29uc3QgYXA9e3BQOndjLnVQUH0sdT13Yy51OwogICAgY29uc3QgcG9wcz1SLm1hcChyPT5yLnBvcCkscG9wc09rPVIubGVuZ3RoPj02JiZwb3BzLmV2ZXJ5KHY9PnY+MCk7CiAgICBsZXQgdTA9bnVsbDtpZihvZCl7aWYod2MudTA9PT11bmRlZmluZWQpe3RyeXt3Yy51MD1VRS51cHNldEZlYXR1cmVzKHJhY2Usc3RvcmUsbnVsbCxVRS5heGlzUHJvYnMocmFjZSxzdG9yZSxudWxsKSl9Y2F0Y2goZSl7d2MudTA9bnVsbH19dTA9d2MudTB9ICAgLy8g44Kq44OD44K65pyq5Y+W5b6X44Gu44Go44GN55So77yI5ZCM44GY44Os44O844K544KS44CB44Kq44OD44K644Gq44GX44Gu54m55b6044Gn5L2c44Gj44Gf44KC44Gu77yJCiAgICBjb25zdCBpZD1TdHJpbmcocmMucm93c1swXS5yYWNlSWQpOwogICAgUy5wdXNoKHtleDpleEZlYXQoc3RvcmUsUixhcC5wUCx7Z2M6UlswXS5nYyxkaXN0OnJhY2UuZGlzdCxzdXJmOnJhY2Uuc3VyZixkYXRlOnJjLmRhdGUsZGF5Oi9eXGR7MTJ9JC8udGVzdChpZCk/TnVtYmVyKGlkLnNsaWNlKDgsMTApKTowLG5hbWU6U3RyaW5nKFJbMF0ucmFjZU5hbWV8fCIiKX0pLGhwOmhvbGVQaWNrUHJveHkoUixhcC5wUCxwcHJpLHBvcHNPayksZGF0ZTpyYy5kYXRlLHJhY2VJZDpyYy5yb3dzWzBdLnJhY2VJZCx1LHUwLGRyb3BPZGRzOihpKjQwNTAzPj4+MCklMTA8MyxlOnByaS5mZWF0KGluZm8pLHBjOnBhY2VGZWF0KFIsc3RvcmUpLHNpbTpwb3BzT2s/c2ltRmVhdChhcC5wUCxwb3BzLFIubGVuZ3RoLHBwcmkpOm51bGwsa2VlcDooaSoyNjU0NDM1NzYxPj4+MCklMTA+PTMseTppbmZvLnl9KTsKICAgfWNhdGNoKGUpe30KICB9CiAgcHJpLmFkZChpbmZvKTsKICB7Y29uc3QgUlI9cmMucm93cy5maWx0ZXIocj0+ci5ob3JzZSYmci5maW5pc2ghPW51bGwpO2lmKFJSLmxlbmd0aD49NiYmUlIuZXZlcnkocj0+ci5wb3A+MCkmJiFSUi5zb21lKHI9Pi/pmpzlrrMvLnRlc3QoU3RyaW5nKHIucmFjZU5hbWV8fCIiKSkpKXBwcmkuYWRkKFJSLm1hcChyPT5bci5wb3Asci5maW5pc2hdKSxSUi5sZW5ndGgpfQogIGZvcihjb25zdCByIG9mIHJjLnJvd3Mpe3IuY2Y9Y29ybmVyRnJhYyhyLmNvcm5lcixyYy5yb3dzLmxlbmd0aCk7c3RvcmUuYWRkKHIpO2V4QWRkKHN0b3JlLHIpfQogIHJjLnJvd3M9bnVsbDsgICAvLyDkvb/jgYTntYLjgYjjgZ/ooYzjgpLop6PmlL7vvIjjg6Hjg6Ljg6rnr4DntITvvIkKICBpZihpJTMwPT09Mjkpe2J1c3kodHJ1ZSxg5pmC57O75YiX44Gr5YaN54++44GX44Gm5qSc6Ki85Lit4oCmICR7aSsxfS8ke3JhY2VzLmxlbmd0aH3jg6zjg7zjgrlgKTthd2FpdCBzbGVlcCgwKX0KIH0KIGJ1c3kodHJ1ZSwi44Oi44OH44Or44KS5q+U6LyD5Lit4oCmIik7YXdhaXQgc2xlZXAoMCk7CiBjb25zdCB0cmFpbj1TLmZpbHRlcihzPT5zLmRhdGU8VEVTVCksdGVzdD1TLmZpbHRlcihzPT5zLmRhdGU+PVRFU1QpOwogY29uc3QgcmVzPXtuQWxsOlMubGVuZ3RoLG5UcmFpbjp0cmFpbi5sZW5ndGgsblRlc3Q6dGVzdC5sZW5ndGgsc3RhcnQ6U1RBUlQsdGVzdFN0YXJ0OlRFU1QsYmFzZTpTLmxlbmd0aD9TLnJlZHVjZSgoYSxzKT0+YStzLnksMCkvUy5sZW5ndGg6MH07CiBpZih0ZXN0Lmxlbmd0aDwzMDB8fHRyYWluLmxlbmd0aDwxNTAwKXtidXN5KGZhbHNlKTtyZXR1cm57Li4ucmVzLGVycm9yOmDmpJzoqLzjgavkvb/jgYjjgovmnJ/plpPjga7jg6zjg7zjgrnjgYzotrPjgorjgb7jgZvjgpPvvIjlrabnv5LlgbQke3RyYWluLmxlbmd0aH3jg7vmpJzoqLzlgbQke3Rlc3QubGVuZ3Rofe+8ieOAguaknOiovOOBrumWi+Wni+aXpeOCkuaXqeOCgeOCi+OBi+OAgeODh+ODvOOCv+OCkuWil+OChOOBl+OBpuOBj+OBoOOBleOBhOOAgmB9fQogY29uc3QgeVQ9dGVzdC5tYXAocz0+cy55KSx5MD10cmFpbi5tYXAocz0+cy55KTsKIC8vIOePvuihjOODouODh+ODq+OBruaknOiovOacn+mWk+OBp+OBruaIkOe4vgogY29uc3QgcDA9dGVzdC5tYXAocz0+cy51LnAwKSxtMD1tZXRyaWNzT2YocDAseVQpOwogLy8g5paw44Oi44OH44Or77yI5a2m57+S5pyf6ZaT44Gu44G/44Gn5L2c44KL77yJ44CC5biC5aC06L6844G/44Gu54m55b60KHNpbSnjg7vjg5rjg7zjgrnjga/jgIHkvb/jgYjjgovjgajjgY3jgaDjgZHoqabjgZfjgabjgIHoia/jgY/jgarjgozjgbDotrPjgZkKIGNvbnN0IHhGb3I9KHMsZmwsaXNUcmFpbik9PnsKICBsZXQgeD11cFgoKGlzVHJhaW4mJnMudTAmJnMuZHJvcE9kZHMpP3MudTA6cy51LHMuZSk7ICAgLy8g5a2m57+S44Gn44GvM+WJsuOBruODrOODvOOCueOBp+OAgeOCquODg+OCuui+vOOBv+OBrueJueW+tOOCkuOCquODg+OCuuOBquOBl+OBrueJueW+tOOBq+e9ruOBjeaPm+OBiOOAgeOCquODg+OCuuacquWPluW+l+OBruOBqOOBjeOBq+OCguWvvuW/nOOBp+OBjeOCi+OCiOOBhuOBq+OBmeOCiwogIGlmKGZsLnBhY2UpeD1bLi4ueCwuLi5zLnBjXTsKICBpZihmbC5zaW0pe2NvbnN0IHVzZT1zLnNpbSYmKCFpc1RyYWlufHxzLmtlZXApO3g9Wy4uLngsdXNlPzE6MCwuLi4odXNlP3Muc2ltOlswLDAsMF0pXX0gICAvLyDlrabnv5Ljgafjga8z5Ymy44Gu44Os44O844K544Gn5biC5aC06L6844G/44Gu54m55b6044KS6Zqg44GX44CB5Lq65rCX44GM5pyq56K65a6a44Gu44Go44GN44Gr44KC5a++5b+c44Gn44GN44KL44KI44GG44Gr44GZ44KLCiAgaWYoZmwuZXgpeD1bLi4ueCwuLi5zLmV4XTsKICByZXR1cm4geDsKIH07CiBjb25zdCBmaXQ9Zmw9PnsKICBjb25zdCBtPWZpdExvZ2l0KHRyYWluLm1hcChzPT54Rm9yKHMsZmwsdHJ1ZSkpLHkwLDMpOwogIGNvbnN0IHo9dGVzdC5tYXAocz0+cHJlZExvZ2l0KG0seEZvcihzLGZsLGZhbHNlKSkpOwogIHJldHVybntmbCxtLG1OOm1ldHJpY3NPZih6Lm1hcChzaWdtKSx5VCksbUI6bWV0cmljc09mKHoubWFwKCh2LGkpPT5zaWdtKChsZ3QocDBbaV0pK3YpLzIpKSx5VCl9OwogfTsKIGNvbnN0IFY9e2Jhc2U6Zml0KHtwYWNlOmZhbHNlLHNpbTpmYWxzZX0pfTsKIGNvbnN0IGNvdlRyPXRyYWluLmZpbHRlcihzPT5zLnBjWzBdPjApLmxlbmd0aCxjb3ZUZT10ZXN0LmZpbHRlcihzPT5zLnBjWzBdPjApLmxlbmd0aCxwYWNlT2s9Y292VHI+PTQwMCYmY292VGU+PTEwMDsKIGNvbnN0IHNpbVRyPXRyYWluLmZpbHRlcihzPT5zLnNpbSkubGVuZ3RoLHNpbVRlPXRlc3QuZmlsdGVyKHM9PnMuc2ltKS5sZW5ndGgsc2ltT2s9c2ltVHI+PTEwMDAmJnNpbVRlPj0yMDA7CiByZXMucGFjZT17Y292VHJhaW46Y292VHIsY292VGVzdDpjb3ZUZSx1c2VkOmZhbHNlfTtyZXMuc2ltPXt0cmFpbk46c2ltVHIsdGVzdE46c2ltVGUsdXNlZDpmYWxzZX07CiBpZihzaW1PaylWLnNpbT1maXQoe3BhY2U6ZmFsc2Usc2ltOnRydWV9KTsKIGlmKHBhY2VPaylWLnBhY2U9Zml0KHtwYWNlOnRydWUsc2ltOmZhbHNlfSk7CiBpZihwYWNlT2smJnNpbU9rKVYuYm90aD1maXQoe3BhY2U6dHJ1ZSxzaW06dHJ1ZX0pOwogcmVzLm0wPW0wO3Jlcy5tTj1WLmJhc2UubU47cmVzLm1CPVYuYmFzZS5tQjsKIGlmKFYuc2ltKXJlcy5tUz1WLnNpbS5tTjtpZihWLnBhY2UpcmVzLm1QPVYucGFjZS5tTjtpZihWLmJvdGgpcmVzLm1QUz1WLmJvdGgubU47CiBsZXQgY3VyPVYuYmFzZTsKIGlmKFYuc2ltJiZjdXIubU4ubGwtVi5zaW0ubU4ubGw+PS4wMDEpY3VyPVYuc2ltOwoge2NvbnN0IGNhbmQ9Y3VyLmZsLnNpbT9WLmJvdGg6Vi5wYWNlO2lmKGNhbmQmJmN1ci5tTi5sbC1jYW5kLm1OLmxsPj0uMDAxKWN1cj1jYW5kfQogcmVzLm1Ob0V4PWN1ci5tTjt7Y29uc3QgYz1maXQoey4uLmN1ci5mbCxleDp0cnVlfSk7cmVzLm1FeD1jLm1OO2lmKGN1ci5tTi5sbC1jLm1OLmxsPj0uMDAxKWN1cj1jfQogcmVzLnVzZUV4PSEhY3VyLmZsLmV4OwogY29uc3QgZmxjPWN1ci5mbCx1c2VQYWNlPSEhZmxjLnBhY2UsdXNlU2ltPSEhZmxjLnNpbTsKIHJlcy5wYWNlLnVzZWQ9dXNlUGFjZTtyZXMuc2ltLnVzZWQ9dXNlU2ltO3Jlcy51c2VQYWNlPXVzZVBhY2U7cmVzLnVzZVNpbT11c2VTaW07CiAvLyDli77phY3jg5bjg7zjgrnjg4bjgqPjg7PjgrDvvIjmnKjjga7nqY3jgb/ph43jga3vvInvvJrmjqHnlKjjgZfjgZ/nibnlvrTjga7ntYTjgb/lkIjjgo/jgZvjgafjgIHjg63jgrjjgrnjg4bjgqPjg4Pjgq/lm57luLDjgajlkIzjgZjmnJ/plpPjgafmr5TjgbnjgosKIGxldCB1c2VHYm09ZmFsc2U7CiB0cnl7CiAgY29uc3QgYzg1PU1hdGguZmxvb3IodHJhaW4ubGVuZ3RoKi44NSksZml0Uz10cmFpbi5zbGljZSgwLGM4NSksY2FsUz10cmFpbi5zbGljZShjODUpLFhjPWNhbFMubWFwKHM9PnhGb3IocyxmbGMsZmFsc2UpKSx5Yz1jYWxTLm1hcChzPT5zLnkpOwogIGNvbnN0IFhmPWZpdFMubWFwKHM9PnhGb3IocyxmbGMsdHJ1ZSkpLHlmPWZpdFMubWFwKHM9PnMueSksYmFnPXt0eXBlOiJiYWciLGE6MSxiOjAsbW9kZWxzOltdfTsKICBmb3IobGV0IHNkPTE7c2Q8PTM7c2QrKyl7ICAgLy8gM+OBpOOBruacqOOBruepjeOBv+mHjeOBre+8iOOBneOCjOOBnuOCjOmBleOBhjjlibLjga7ooYzjgafkvZzjgovvvInjga7lubPlnYfvvJrkuojmuKzjga7jgbDjgonjgaTjgY3jgpLmuJvjgonjgZfjgIHlho3nj77mgKfjgpLpq5jjgoHjgosKICAgYmFnLm1vZGVscy5wdXNoKGF3YWl0IGdibUZpdChYZix5Zix7cm91bmRzOjEyMCxkZXB0aDozLGxyOi4wNixtaW5MZWFmOjYwLHN1YjouOCxzZWVkOnNkLHZhbFg6WGMsdmFsWTp5Yyxwcm9ncmVzczphc3luYyhhLGIyKT0+e2J1c3kodHJ1ZSxg5rOi5Lmx5bqm77ya5Yu+6YWN44OW44O844K544OG44Kj44Oz44Kw44KS5a2m57+S5Lit4oCmICR7c2R9LzMgJHthfS8ke2IyfWApO2F3YWl0IHNsZWVwKDApfX0pKTsKICB9CiAgY29uc3QgZ209YmFnO2dibUNhbGlicmF0ZShnbSxYYyx5Yyk7CiAgY29uc3Qgemc9dGVzdC5tYXAocz0+cHJlZExvZ2l0KGdtLHhGb3IocyxmbGMsZmFsc2UpKSksbU5nPW1ldHJpY3NPZih6Zy5tYXAoc2lnbSkseVQpLG1CZz1tZXRyaWNzT2YoemcubWFwKCh2LGkpPT5zaWdtKChsZ3QocDBbaV0pK3YpLzIpKSx5VCk7CiAgcmVzLm1HYm09bU5nO3Jlcy5uR2JtVHJlZXM9Z20ubW9kZWxzLnJlZHVjZSgoYSxxKT0+YStxLnRyZWVzLmxlbmd0aCwwKTsKICBpZihtTmcubGw8PWN1ci5tTi5sbC0uMDAxKXt1c2VHYm09dHJ1ZTtjdXI9e2ZsOmZsYyxtOmdtLG1OOm1OZyxtQjptQmd9fQogfWNhdGNoKGUpe3Jlcy5nYm1FcnJvcj1TdHJpbmcoZSYmZS5tZXNzYWdlfHxlKX0KIHJlcy51c2VHYm09dXNlR2JtOwogLy8g5YaN54++5oCn77ya5bm044GU44Go44Gr44CM44Gd44Gu5bm044KI44KK5YmN44Gu44Os44O844K544Gg44GR44CN44Gn5L2c44KK55u044GX44Gf44Oi44OH44Or44Gn44CB44Gd44Gu5bm044KS5LqI5oOz44GX55u044GZ77yI44Ot44O844Oq44Oz44Kw5qSc6Ki877yJ44CCMeOBpOOBruacn+mWk+OBrue1kOaenOOBjOOAgeOBn+OBvuOBn+OBvuOBp+OBquOBhOOBi+OCkueiuuOBi+OCgeOCiwogdHJ5ewogIGNvbnN0IHllYXJzPVsuLi5uZXcgU2V0KFMubWFwKHM9PnMuZGF0ZS5zbGljZSgwLDQpKSldLnNvcnQoKSxyb2xsPVtdOwogIGZvcihjb25zdCBZIG9mIHllYXJzKXsKICAgY29uc3QgdHJZPVMuZmlsdGVyKHM9PnMuZGF0ZTxZKyItMDEtMDEiKSx0ZVk9Uy5maWx0ZXIocz0+cy5kYXRlLnNsaWNlKDAsNCk9PT1ZKTsKICAgaWYodHJZLmxlbmd0aDwzMDAwfHx0ZVkubGVuZ3RoPDMwMCljb250aW51ZTsKICAgY29uc3QgbVk9Zml0TG9naXQodHJZLm1hcChzPT54Rm9yKHMsZmxjLHRydWUpKSx0clkubWFwKHM9PnMueSksMykseVRlPXRlWS5tYXAocz0+cy55KTsKICAgY29uc3QgcFRyPXRyWS5tYXAocz0+c2lnbShwcmVkTG9naXQobVkseEZvcihzLGZsYyxmYWxzZSkpKSkscFRlPXRlWS5tYXAocz0+c2lnbShwcmVkTG9naXQobVkseEZvcihzLGZsYyxmYWxzZSkpKSk7CiAgIGNvbnN0IHRhYlk9Z3JhZGVUYWJsZShtYWtlQ3V0cyhwVHIpLHBUZSx5VGUpLG10PW1ldHJpY3NPZihwVGUseVRlKTsKICAgcm9sbC5wdXNoKHt5ZWFyOlksbjp0ZVkubGVuZ3RoLGJhc2U6eVRlLnJlZHVjZSgoYSxiKT0+YStiLDApL3lUZS5sZW5ndGgsYXVjOm10LmF1YyxsbDptdC5sbCxhdWMwOmF1Y09mKHRlWS5tYXAocz0+cy51LnAwKSx5VGUpLHRhYjp0YWJZLG1vbm86VVBfU0hBUkUubWFwKChbZ10pPT50YWJZW2ddLnJhdGUpLmV2ZXJ5KCh2LGksYSk9Pmk9PT0wfHx2PD1hW2ktMV0rLjA1KX0pOwogICBhd2FpdCBzbGVlcCgwKTsKICB9CiAgcmVzLnJvbGw9cm9sbDsKIH1jYXRjaChlKXtyZXMucm9sbEVycm9yPVN0cmluZyhlJiZlLm1lc3NhZ2V8fGUpfQogLy8g5o6h55So44Gu5Yik5pat77ya54++6KGM44KI44KK5a++5pWw5pCN5aSx44GMMC4wMDLku6XkuIroia/jgY/jgarjgorjgIFBVUPjgYzmgqrljJbjgZfjgabjgYTjgarjgYTjgZPjgagKIGNvbnN0IGJldHRlcj0obSxyZWYpPT4ocmVmLmxsLW0ubGw+PS4wMDIpJiYobS5hdWM+PXJlZi5hdWMtLjAwMyk7CiBsZXQga2luZD0ib2xkIjsKIGNvbnN0IGtjPVtbIm5ldyIsY3VyLm1OXSxbImJsZW5kIixjdXIubUJdXS5maWx0ZXIoKFtrLG1dKT0+YmV0dGVyKG0sbTApKS5zb3J0KChhLGIpPT5hWzFdLmxsLWJbMV0ubGwpWzBdOwogaWYoa2Mpa2luZD1rY1swXTsKIGNvbnN0IE0yPWN1ci5tLHh4PXM9PnhGb3IocyxmbGMsZmFsc2UpOwogcmVzLmtpbmQ9a2luZDsKIC8vIOetiee0muOBruWIh+OCjOebruOBr+OAjOWtpue/kuWBtOOAjeOBruS6iOa4rOOBi+OCieaxuuOCgeOAgeaknOiovOWBtOOBp+Wun+mam+OBruazouS5seeOh+OCkua4rOOCi++8iOato+ebtOOBquWun+e4vueOh++8iQogY29uc3QgcHJlZFRyYWluPXM9PmtpbmQ9PT0ib2xkIj9zLnUucDA6a2luZD09PSJuZXciP3NpZ20ocHJlZExvZ2l0KE0yLHh4KHMpKSk6c2lnbSgobGd0KHMudS5wMCkrcHJlZExvZ2l0KE0yLHh4KHMpKSkvMik7CiBjb25zdCBjdXRzPW1ha2VDdXRzKHRyYWluLm1hcChwcmVkVHJhaW4pKTsKIGNvbnN0IHBUZXN0PXRlc3QubWFwKHByZWRUcmFpbiksdGFiPWdyYWRlVGFibGUoY3V0cyxwVGVzdCx5VCk7CiByZXMuY3V0cz1jdXRzO3Jlcy50YWI9dGFiOwogLy8g5LqI5oOz44Gu562J57Sa44GU44Go44Gr44CB5a6f6Zqb44Gu5omV5oi744Gn56K644GL44KB44KL77yI5o6h55So44GX44Gf44Oi44OH44Or44Go44CB5qiZ5rqW44Oi44OH44Or44Gu5Lih5pa577yJCiB7Y29uc3QgaWR4PW5ldyBNYXAodGVzdC5tYXAoKHMsaSk9PltzLGldKSk7CiAgcmVzLnBheVRhYj1wYXlvdXRUYWJsZSh0ZXN0LHM9PmdyYWRlT2YoY3V0cyxwVGVzdFtpZHguZ2V0KHMpXSkscGF5RnVsbCk7CiAgcmVzLnBheVRhYlN0ZD1wYXlvdXRUYWJsZSh0ZXN0LHM9Pntjb25zdCBHPVVFLkFYSVMudXBzZXQuZ3JhZGVzW3MudS5tb2RlXTtmb3IoY29uc3QgW2csY10gb2YgRy5jdXRzKWlmKHMudS5wMD49YylyZXR1cm4gZztyZXR1cm4iQyJ9LHBheUZ1bGwpOwogIHJlcy5wYXlNb25vPXBheW91dE1vbm90b25lKHJlcy5wYXlUYWIpO3Jlcy5wYXlNb25vU3RkPXBheW91dE1vbm90b25lKHJlcy5wYXlUYWJTdGQpOwogIHJlcy5wYXlSYWNlcz1PYmplY3QudmFsdWVzKHJlcy5wYXlUYWIpLnJlZHVjZSgoYSx4KT0+YSt4Lm5wLDApO30KIHJlcy5tb2RlbD17dmVyOjQsa2luZCxwYWNlOnVzZVBhY2Usc2ltOnVzZVNpbSxleDohIWZsYy5leCxnYm06dXNlR2JtLG1vZGVsOk0yLHBheVRhYjpyZXMucGF5VGFiLGN1dHMscmF0ZXM6T2JqZWN0LmZyb21FbnRyaWVzKE9iamVjdC5lbnRyaWVzKHRhYikubWFwKChbZyx4XSk9PltnLHtyYXRlOngucmF0ZSxsbzp4LmxvLGhpOnguaGksbjp4Lm59XSkpLAogIGF0Om5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKSxuVHJhaW46dHJhaW4ubGVuZ3RoLG5UZXN0OnRlc3QubGVuZ3RoLHRlc3RTdGFydDpURVNULG0wLG1OOnJlcy5tTixtQjpyZXMubUIsbVA6cmVzLm1QfHxudWxsLG1TOnJlcy5tU3x8bnVsbCxtUFM6cmVzLm1QU3x8bnVsbCxwYWNlQ292Oltjb3ZUcixjb3ZUZV0sc2ltQ292OltzaW1UcixzaW1UZV19OwogYnVzeShmYWxzZSk7cmV0dXJuIHJlczsKfQoKZnVuY3Rpb24gdXBzZXRSZXBvcnQocil7CiBpZihyLmVycm9yKXJldHVybmA8c3BhbiBjbGFzcz0iYmFkIj4ke2VzYyhyLmVycm9yKX08L3NwYW4+YDsKIGNvbnN0IGY9eD0+eC50b0ZpeGVkKDQpLHJvdz0obCxtKT0+YDx0cj48dGQ+JHtsfTwvdGQ+PHRkPiR7ZihtLmxsKX08L3RkPjx0ZD4ke2YobS5icmllcil9PC90ZD48dGQ+JHttLmF1Yy50b0ZpeGVkKDMpfTwvdGQ+PHRkPiR7KG0uZWNlKjEwMCkudG9GaXhlZCgxKX0lPC90ZD48L3RyPmA7CiBsZXQgaD1gPGRpdiBjbGFzcz0ic21hbGwiPuWtpue/kuWBtCAke3IublRyYWlufeODrOODvOOCue+8iOOAnCR7ZXNjKHIudGVzdFN0YXJ0KX3jga7liY3ml6XvvInvvI/mpJzoqLzlgbQgJHtyLm5UZXN0feODrOODvOOCue+8iCR7ZXNjKHIudGVzdFN0YXJ0KX3ku6XpmY3vvJ3nj77ooYzjg6Ljg4fjg6vjgYzlrabnv5Ljgavkvb/jgaPjgabjgYTjgarjgYTmnJ/plpPvvInjgILlhajkvZPjga7ms6LkubHnjocgJHtwY3Qoci5iYXNlLDEpfeOAgjwvZGl2PgogPGRpdiBjbGFzcz0id3JhcCI+PHRhYmxlPjx0aGVhZD48dHI+PHRoPuODouODh+ODq++8iOaknOiovOWBtO+8iTwvdGg+PHRoPuWvvuaVsOaQjeWkseKGkzwvdGg+PHRoPuiqpOW3ruKGkzwvdGg+PHRoPkFVQ+KGkTwvdGg+PHRoPui8g+ato+iqpOW3ruKGkzwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT4ke3Jvdygi54++6KGMIixyLm0wKX0ke3Jvdygi5paw77yI44Kz44O844K55Yil44KS6L+95Yqg77yJIixyLm1OKX0ke3Jvdygi54++6KGM44Go5paw44Gu5bmz5Z2HIixyLm1CKX0ke3IubVM/cm93KCLmlrDvvIjjgrPjg7zjgrnliKXvvIvluILloLTovrzjgb/jga7norrnjofvvIkiLHIubVMpOiIifSR7ci5tUD9yb3coIuaWsO+8iOOCs+ODvOOCueWIpe+8i+ODmuODvOOCue+8iSIsci5tUCk6IiJ9JHtyLm1QUz9yb3coIuaWsO+8iOOBmeOBueOBpu+8iSIsci5tUFMpOiIifSR7ci5tR2JtP3Jvdygi5paw77yI5pyo44Gu56mN44G/6YeN44Gt44O75Yu+6YWN44OW44O844K544OG44Kj44Oz44Kw77yJIixyLm1HYm0pOiIifTwvdGJvZHk+PC90YWJsZT48L2Rpdj5gOwogaCs9ci5tR2JtP2A8ZGl2IGNsYXNzPSJzbWFsbCI+5pyo44Gu56mN44G/6YeN44Gt77yI5Yu+6YWN44OW44O844K544OG44Kj44Oz44Kw77yJ77yaJHtyLnVzZUdibT8iPGI+57WE44G/5ZCI44KP44Gb44Gu5Yq55p6c44KS5ou+44GI44Gm44CB5piO56K644Gr6Imv44GP44Gq44Gj44Gf44Gf44KB5o6h55So44GX44G+44GX44Gf44CCPC9iPiI6IuaYjueiuuOBquaUueWWhOOBjOOBquOBi+OBo+OBn+OBn+OCgeOAgeaOoeeUqOOBl+OBpuOBhOOBvuOBm+OCk+OAgiJ977yI5pyoICR7ci5uR2JtVHJlZXN95pys77yJPC9kaXY+YDoiIjsKIGgrPXIuc2ltJiZyLnNpbS50ZXN0Tj49MjAwP2A8ZGl2IGNsYXNzPSJzbWFsbCI+5biC5aC06L6844G/44Gu54m55b6077yI5ZCE6aas44Gu56K6546H44Go5Lq65rCX6aCG5L2N44GL44KJ44CB5rOi5Lmx44Gr44Gq44KL56K6546H44KS55u05o6l6KaL56mN44KC44KL77yJ77ya5a2m57+S5YG0JHtyLnNpbS50cmFpbk5944O75qSc6Ki85YG0JHtyLnNpbS50ZXN0Tn3jg6zjg7zjgrnjgafkvb/jgYjjgb7jgZfjgZ/jgIIke3IudXNlU2ltPyI8Yj7liqDjgYjjgovjgajmmI7norrjgavoia/jgY/jgarjgaPjgZ/jgZ/jgoHmjqHnlKjjgZfjgb7jgZfjgZ/jgII8L2I+Ijoi5Yqg44GI44Gm44KC5piO56K644Gq5pS55ZaE44Gv44Gq44GL44Gj44Gf44Gf44KB44CB5o6h55So44GX44Gm44GE44G+44Gb44KT44CCIn08L2Rpdj5gOmA8ZGl2IGNsYXNzPSJzbWFsbCI+5biC5aC06L6844G/44Gu54m55b6077ya5Lq65rCX6aCG5L2N44Gk44GN44Gu5oiQ57i+44GM5bCR44Gq44GP44CB5qSc6Ki844Gn44GN44G+44Gb44KT44Gn44GX44Gf44CCPC9kaXY+YDsKIGlmKHIubUV4KWgrPWA8ZGl2IGNsYXNzPSJzbWFsbCI+6L+95Yqg5p2Q5paZ77yI5Lq65rCX6aas44Gu6aas5aC06YGp5oCn44O75LiN5a6J6KaB57Sg44CB6ZaL5YKs5pel55uu44CB44OP44Oz44OH44O754md6aas6ZmQ5a6a77yJ77ya5a++5pWw5pCN5aSxICR7ci5tTm9FeC5sbC50b0ZpeGVkKDQpfSDihpIgJHtyLm1FeC5sbC50b0ZpeGVkKDQpfe+8iOWwj+OBleOBhOOBu+OBqeato+eiuu+8ieOAgiR7ci51c2VFeD8iPGI+6Imv44GP44Gq44Gj44Gf44Gf44KB5YCZ6KOc44Gr5o6h55So44GX44G+44GX44Gf44CCPC9iPiI6IuaYjueiuuOBquaUueWWhOOBr+OBquOBi+OBo+OBn+OBn+OCgeOAgeS9v+OBo+OBpuOBhOOBvuOBm+OCk+OAgiJ9PC9kaXY+YDsKIGgrPXIucGFjZSYmci5wYWNlLnVzZWQ/YDxkaXYgY2xhc3M9InNtYWxsIj7jg5rjg7zjgrnjg7vohJros6rjga7nibnlvrTph4/vvJrlrabnv5LlgbQke3IucGFjZS5jb3ZUcmFpbn3jg7vmpJzoqLzlgbQke3IucGFjZS5jb3ZUZXN0feODrOODvOOCueOBp+S9v+OBiOOBvuOBl+OBn+OAgiR7ci51c2VQYWNlPyI8Yj7jg5rjg7zjgrnjgpLliqDjgYjjgovjgajmmI7norrjgavoia/jgY/jgarjgaPjgZ/jgZ/jgoHmjqHnlKjjgZfjgb7jgZfjgZ/jgII8L2I+Ijoi44Oa44O844K544KS5Yqg44GI44Gm44KC5piO56K644Gq5pS55ZaE44Gv44Gq44GL44Gj44Gf44Gf44KB44CB5o6h55So44GX44Gm44GE44G+44Gb44KT44CCIn08L2Rpdj5gOmA8ZGl2IGNsYXNzPSJzbWFsbCI+44Oa44O844K544O76ISa6LOq77ya6YCa6YGO6aCG5L2N44Gk44GN44Gu5oiQ57i+44GM5bCR44Gq44GP77yI5a2m57+S5YG0JHtyLnBhY2U/ci5wYWNlLmNvdlRyYWluOjB944O75qSc6Ki85YG0JHtyLnBhY2U/ci5wYWNlLmNvdlRlc3Q6MH3jg6zjg7zjgrnvvInjgIHmpJzoqLzjgafjgY3jgb7jgZvjgpPjgafjgZfjgZ/jgILoqK3lrprjga7jgIzjg6njg4Pjg5fjg7vpgJrpgY7poIbkvY3jga7lj5bjgornm7TjgZfjgI3jgpLlrp/ooYzjgZfjgabjgY/jgaDjgZXjgYTjgII8L2Rpdj5gOwogY29uc3Qgbm09e29sZDoi54++6KGM44Oi44OH44Or44Gu44G+44G+77yI5paw44Oi44OH44Or44Gv5piO56K644Gr44Gv6Imv44GP44Gq44KJ44Gq44GL44Gj44Gf77yJIixuZXc6IuaWsOODouODh+ODq+OCkuaOoeeUqCIrKHIudXNlU2ltPyLvvIjluILloLTovrzjgb/vvIkiOiIiKSsoci51c2VQYWNlPyLvvIjjg5rjg7zjgrnovrzjgb/vvIkiOiIiKSxibGVuZDoi54++6KGM44Go5paw44Gu5bmz5Z2H44KS5o6h55SoIisoci51c2VTaW0/Iu+8iOW4guWgtOi+vOOBv++8iSI6IiIpKyhyLnVzZVBhY2U/Iu+8iOODmuODvOOCuei+vOOBv++8iSI6IiIpfVtyLmtpbmRdOwogaCs9YDxkaXYgY2xhc3M9ImJhbm5lciAke3Iua2luZD09PSJvbGQiPyJ3biI6Im9rIn0iPjxiPue1kOaenO+8miR7bm19PC9iPjxicj48c3BhbiBjbGFzcz0ic21hbGwiPuaOoeeUqOadoeS7tu+8muWvvuaVsOaQjeWkseOBjDAuMDAy5Lul5LiK5pS55ZaE44GX44CBQVVD44GM5oKq5YyW44GX44Gm44GE44Gq44GE44GT44Go44CCPC9zcGFuPjwvZGl2PmA7CiBoKz1wYXlvdXRSZXBvcnQocik7CiBoKz1yb2xsUmVwb3J0KHIpOwogaCs9YDxkaXYgY2xhc3M9InNtYWxsIj7nrYnntJrjgZTjgajjga48Yj7lrp/pmpvjga7ms6LkubHnjoc8L2I+77yI5qSc6Ki85YG044O7OTUl44Gu5bmF77yJ44CC44GT44Gu5pWw5a2X44GM44CB5rOi5Lmx5bqm44K/44OW44Gr6KGo56S644GV44KM44KL44KI44GG44Gr44Gq44KK44G+44GZ44CCPC9kaXY+PGRpdiBjbGFzcz0id3JhcCI+PHRhYmxlPjx0aGVhZD48dHI+PHRoPuetiee0mjwvdGg+PHRoPuODrOODvOOCueaVsDwvdGg+PHRoPuWun+mam+OBruazouS5seeOhzwvdGg+PHRoPjk1JeOBruW5hTwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT5gOwogZm9yKGNvbnN0IFtnXSBvZiBVUF9TSEFSRSl7Y29uc3QgeD1yLnRhYltnXTtoKz1gPHRyPjx0ZD4ke2d9PC90ZD48dGQ+JHt4Lm59PC90ZD48dGQ+PGI+JHtwY3QoeC5yYXRlLDEpfTwvYj48L3RkPjx0ZD4ke3BjdCh4LmxvKX3jgJwke3BjdCh4LmhpKX08L3RkPjwvdHI+YH0KIGgrPSI8L3Rib2R5PjwvdGFibGU+PC9kaXY+IjsKIGNvbnN0IG1vbm89VVBfU0hBUkUubWFwKChbZ10pPT5yLnRhYltnXS5yYXRlKS5ldmVyeSgodixpLGEpPT5pPT09MHx8djw9YVtpLTFdKy4wMyk7CiBpZighbW9ubyloKz0nPGRpdiBjbGFzcz0ic21hbGwgd2FybiI+562J57Sa44Gu6aCG44Gr5a6f57i+546H44GM5Y2Y6Kq/44Gr5LiL44GM44Gj44Gm44GE44G+44Gb44KT44CC5qSc6Ki85YG044Gu44Os44O844K55pWw44GM5bCR44Gq44GE44Go6LW344GN44G+44GZ77yI5YG254S244Gu56+E5Zuy44Gu44GT44Go44GM5aSa44GE77yJ44CCPC9kaXY+JzsKIHJldHVybiBoOwp9Ci8qIOWGjeePvuaAp+OBruihqO+8muW5tOOBlOOBqO+8iOOBneOBruW5tOOCiOOCiuWJjeOBoOOBkeOBp+Wtpue/ku+8ieOBruOAgeS6iOaDs+OBruetiee0muOBlOOBqOOBruWun+mam+OBruazouS5seeOhyAqLwpmdW5jdGlvbiByb2xsUmVwb3J0KHIpewogY29uc3QgUjA9ci5yb2xsO2lmKCFSMHx8UjAubGVuZ3RoPDIpcmV0dXJuIiI7CiBjb25zdCBwYz0oeCxrKT0+cGN0KHgsayk7CiBsZXQgaD1gPGgzPuWGjeePvuaAp++8muW5tOOBlOOBqOOBq+S9nOOCiuebtOOBl+OBpueiuuOBi+OCgeOBn+e1kOaenDwvaDM+PGRpdiBjbGFzcz0ic21hbGwiPuWQhOW5tOOBq+OBpOOBhOOBpuOAgeOAjOOBneOBruW5tOOCiOOCiuWJjeOBruODrOODvOOCueOBoOOBkeOAjeOBp+ODouODh+ODq+OCkuS9nOOCiuebtOOBl+OAgeOBneOBruW5tOOBruODrOODvOOCueOCkuS6iOaDs+OBl+OBn+e1kOaenOOBp+OBme+8iOaOoeeUqOODouODh+ODq+OBqOWQjOOBmOeJueW+tOmHj+ODu+ODreOCuOOCueODhuOCo+ODg+OCr+WbnuW4sO+8ieOAguW5tOOBjOmBleOBo+OBpuOCguOAgeetiee0muOBlOOBqOOBruWun+mam+OBruazouS5seeOh+OBjOS8vOOBpuOBhOOCjOOBsOOAgeWGjeePvuaAp+OBjOmrmOOBhOOBqOiogOOBiOOBvuOBmeOAgjwvZGl2PgogPGRpdiBjbGFzcz0id3JhcCI+PHRhYmxlPjx0aGVhZD48dHI+PHRoPuW5tDwvdGg+PHRoPuODrOODvOOCueaVsDwvdGg+PHRoPuWFqOS9k+OBruazouS5seeOhzwvdGg+PHRoPkFVQzwvdGg+PHRoPlNTUzwvdGg+PHRoPlNTPC90aD48dGg+UzwvdGg+PHRoPkE8L3RoPjx0aD5CPC90aD48dGg+QzwvdGg+PHRoPumghuW6jzwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT5gOwogZm9yKGNvbnN0IHkgb2YgUjApaCs9YDx0cj48dGQ+JHt5LnllYXJ9PC90ZD48dGQ+JHt5Lm59PC90ZD48dGQ+JHtwYyh5LmJhc2UsMSl9PC90ZD48dGQ+JHt5LmF1Yy50b0ZpeGVkKDMpfTwvdGQ+JHtVUF9TSEFSRS5tYXAoKFtnXSk9PmA8dGQ+JHtwYyh5LnRhYltnXS5yYXRlLDApfTwvdGQ+YCkuam9pbigiIil9PHRkPiR7eS5tb25vPyLil4siOiLDlyJ9PC90ZD48L3RyPmA7CiBoKz1gPC90Ym9keT48L3RhYmxlPjwvZGl2PmA7CiBjb25zdCBtb25vPVIwLmZpbHRlcih5PT55Lm1vbm8pLmxlbmd0aCxzc3M9UjAubWFwKHk9PnkudGFiLlNTUy5yYXRlKSxhdWNzPVIwLm1hcCh5PT55LmF1Yyksc3NzTWluPU1hdGgubWluKC4uLnNzcyksc3NzTWF4PU1hdGgubWF4KC4uLnNzcyk7CiBjb25zdCBsaWZ0PVIwLmV2ZXJ5KHk9PnkudGFiLlNTUy5yYXRlPj15LmJhc2UrLjE1JiZ5LnRhYi5DLnJhdGU8PXkuYmFzZS0uMDgpOwogaCs9YDxkaXYgY2xhc3M9ImJhbm5lciAke21vbm89PT1SMC5sZW5ndGgmJmxpZnQ/Im9rIjoid24ifSI+PGI+JHtSMC5sZW5ndGh95bm05LitJHttb25vfeW5tOOBp+OAgeetiee0muOBjOS4iuOBjOOCi+OBu+OBqeWun+mam+OBruazouS5seeOh+OBjOmrmOOBj+OBquOBo+OBpuOBhOOBvuOBmeOAgjwvYj48YnI+PHNwYW4gY2xhc3M9InNtYWxsIj5TU1Pjga7lrp/pmpvjga7ms6LkubHnjofjga8ke3BjKHNzc01pbiwwKX3jgJwke3BjKHNzc01heCwwKX3vvIjlubTjgZTjgajvvInjgIFBVUPjga8ke01hdGgubWluKC4uLmF1Y3MpLnRvRml4ZWQoMyl944CcJHtNYXRoLm1heCguLi5hdWNzKS50b0ZpeGVkKDMpfeOAgiR7bGlmdD8i44Gp44Gu5bm044Gn44KC44CBU1NT44Gv5YWo5L2T44KI44KKMTXjg53jgqTjg7Pjg4jku6XkuIrpq5jjgY/jgIFD44GvOOODneOCpOODs+ODiOS7peS4iuS9juOBj+OBquOBo+OBpuOBhOOBvuOBmeOAgiI6IuW5tOOBq+OCiOOBo+OBpuOAgeetiee0muOBruW3ruOBjOWwj+OBleOBhOW5tOOBjOOBguOCiuOBvuOBmeOAgiJ9PC9zcGFuPjwvZGl2PmA7CiByZXR1cm4gaDsKfQpmdW5jdGlvbiBwYXlvdXRSZXBvcnQocil7CiBpZighci5wYXlUYWJ8fCFyLnBheVJhY2VzKXJldHVybic8ZGl2IGNsYXNzPSJzbWFsbCB3YXJuIj7miZXmiLvjg4fjg7zjgr/jgYzlj5blvpfjgafjgY3jgabjgYTjgarjgYTjgZ/jgoHjgIHlrp/pmpvjga7miZXmiLvjgafjga7norroqo3jga/jgafjgY3jgb7jgZvjgpPjgafjgZfjgZ/vvIjjgIzpgY7ljrvjg6zjg7zjgrnjgpLlj5blvpfjgI3jgafmiZXmiLvjgoLlj5blvpfjgZXjgozjgb7jgZnvvInjgII8L2Rpdj4nOwogY29uc3QgeWVuPXY9PnY9PW51bGw/Ii0iOk1hdGgucm91bmQodikudG9Mb2NhbGVTdHJpbmcoKSsi5YaGIix0Ymw9KHQsdGl0bGUpPT57CiAgbGV0IGg9YDxkaXYgY2xhc3M9InNtYWxsIj48Yj4ke3RpdGxlfTwvYj48L2Rpdj48ZGl2IGNsYXNzPSJ3cmFwIj48dGFibGU+PHRoZWFkPjx0cj48dGg+5LqI5oOz44Gu562J57SaPC90aD48dGg+44Os44O844K55pWwPC90aD48dGg+5a6f6Zqb44Gu5rOi5Lmx546HPC90aD48dGg+5Yud44Gh6aas44Gu5Y2Y5Yud6YWN5b2T77yI5Lit5aSu5YCk77yP5bmz5Z2H77yJPC90aD48dGg+5Y2Y5YudMTAwMOWGhuS7peS4ijwvdGg+PHRoPuikh+WLnTPpoK3jga7lkIjoqIjvvIjlubPlnYfvvIk8L3RoPjx0aD4z552A5YaF44Gu5Lq65rCX5ZCI6KiIPC90aD48dGg+56m06aas44KSMemgreaOqOWlqOOBl+OBn+WgtOWQiO+8iOeahOS4reeOh++8j+ikh+WLneWbnuWPjueOh++8iTwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT5gOwogIGZvcihjb25zdCBbZ10gb2YgVVBfU0hBUkUpe2NvbnN0IHg9dFtnXTtoKz1gPHRyPjx0ZD48Yj4ke2d9PC9iPjwvdGQ+PHRkPiR7eC5ucH08L3RkPjx0ZD4ke3BjdCh4LnJhdGUsMSl9PC90ZD48dGQ+JHt5ZW4oeC5tZWRXaW4pfe+8jyR7eWVuKHguYXZnV2luKX08L3RkPjx0ZD4ke3guc2hhcmUxMDAwPT1udWxsPyItIjpwY3QoeC5zaGFyZTEwMDAsMCl9PC90ZD48dGQ+JHt5ZW4oeC5hdmdQbGFjZVN1bSl9PC90ZD48dGQ+JHt4LmF2Z1BvcFN1bT09bnVsbD8iLSI6eC5hdmdQb3BTdW0udG9GaXhlZCgxKX08L3RkPjx0ZD4ke3guaG9sZVJhdGU9PW51bGw/Ii0iOnBjdCh4LmhvbGVSYXRlLDEpKyIg77yPICIrKHguaG9sZVJvaT09bnVsbD8iLSI6cGN0KHguaG9sZVJvaSwwKSl9PC90ZD48L3RyPmB9CiAgcmV0dXJuIGgrIjwvdGJvZHk+PC90YWJsZT48L2Rpdj4ifTsKIGxldCBoPWA8aDM+5LqI5oOz44Gu562J57Sa44GU44Go44Gu44CB5a6f6Zqb44Gu5omV5oi777yI5qSc6Ki85YG0ICR7ci5wYXlSYWNlc33jg6zjg7zjgrnvvIk8L2gzPjxkaXYgY2xhc3M9InNtYWxsIj7ms6LkubHluqbjga7kuojmg7PjgYzlvZPjgZ/jgaPjgabjgYTjgovjgarjgonjgIHnrYnntJrjgYzpq5jjgYTjgbvjganjgIHli53jgaHppqzjga7ljZjli53phY3lvZPjg7vopIfli50z6aCt44Gu5ZCI6KiI44O7M+edgOWGheOBruS6uuawl+WQiOioiOOBjOWkp+OBjeOBj+OBquOCiuOBvuOBmeOAgjwvZGl2PmA7CiBoKz10Ymwoci5wYXlUYWIsci5raW5kPT09Im9sZCI/IuaOoeeUqOOBl+OBn+S6iOaDs++8iOePvuihjOODouODh+ODq++8iSI6IuaOoeeUqOOBl+OBn+S6iOaDs++8iOWGjeagoeato+W+jO+8iSIpOwogY29uc3QgbT1yLnBheU1vbm87CiBoKz1tLnRvdD9gPGRpdiBjbGFzcz0iYmFubmVyICR7bS5vaz09PW0udG90PyJvayI6InduIn0iPjxiPiR7bS5vaz09PW0udG90PyLnrYnntJrjgYzkuIrjgYzjgovjgbvjganjgIHlrp/pmpvjga7miZXmiLvjgoLlpKfjgY3jgY/jgarjgaPjgabjgYTjgb7jgZnjgIIiOiLnrYnntJrjgYzkuIrjgYzjgaPjgabjgoLmiZXmiLvjgYzlpKfjgY3jgY/jgarjgonjgarjgYTnrofmiYDjgYzjgYLjgorjgb7jgZnvvIgiK20ub2srIi8iK20udG90KyLntYTvvInjgIIifTwvYj48YnI+PHNwYW4gY2xhc3M9InNtYWxsIj7pmqPjgorlkIjjgYbnrYnntJrjga7mr5TovIPjgafjgIHopIfli50z6aCt44Gu5ZCI6KiI5omV5oi744GoM+edgOWGheOBruS6uuawl+WQiOioiOOBruS4oeaWueOBjOOAgeS4iuOBruetiee0muOBruaWueOBjOWkp+OBjeOBhO+8iOOBvuOBn+OBrzUl5Lul5YaF44Gu5beu77yJ57WE44Gu5pWw44Gn44GZ44CC5Y2Y5Yud6YWN5b2T44Gu5Lit5aSu5YCk44Gv5bCR5pWw44Gu44Os44O844K544Gg44Go5YG254S244Gn44G244KM44KL44Gf44KB44CB5Yik5a6a44Gr44Gv5L2/44Gj44Gm44GE44G+44Gb44KT44CCPC9zcGFuPjwvZGl2PmA6IiI7CiBpZihyLmtpbmQhPT0ib2xkIiloKz10Ymwoci5wYXlUYWJTdGQsIuWPguiAg++8muaomea6luODouODh+ODq+OBruetiee0muOBp+WQjOOBmOmbhuioiOOCkuOBl+OBn+WgtOWQiCIpKyhyLnBheU1vbm9TdGQudG90P2A8ZGl2IGNsYXNzPSJzbWFsbCI+5qiZ5rqW44Oi44OH44Or44Gu562J57Sa44Gu5pW05ZCI77yaJHtyLnBheU1vbm9TdGQub2t9LyR7ci5wYXlNb25vU3RkLnRvdH3ntYQ8L2Rpdj5gOiIiKTsKIHJldHVybiBoOwp9CmZ1bmN0aW9uIHVwc2V0U3RhdHVzTGluZSgpewogY29uc3QgTT1nZXRVcHNldE1vZGVsKCk7CiBpZighTSlyZXR1cm4nPGRpdiBjbGFzcz0ic21hbGwiPuaomea6luODouODh+ODq++8iOWtpue/kua4iOOBv+OBruWbuuWumuODouODh+ODq++8ieOAguWun+e4vueOh+OBr+Wtpue/kuaZguOBruaVsOWtl+OBp+OBmeOAguOAjOaknOiovOOAjeOCv+ODluOBp+OAgeiHquWIhuOBruODh+ODvOOCv+OBp+OBruaknOiovOODu+WGjeagoeato+OBjOOBp+OBjeOBvuOBmeOAgjwvZGl2Pic7CiBjb25zdCBubT17b2xkOiLnj77ooYzjg6Ljg4fjg6siLG5ldzoi5YaN5qCh5q2j44GX44Gf5paw44Oi44OH44OrIixibGVuZDoi54++6KGM44Go5paw44Gu5bmz5Z2HIn1bTS5raW5kXTsKIHJldHVybmA8ZGl2IGNsYXNzPSJzbWFsbCI+PGI+JHtubX08L2I+44Gn5Yik5a6a5Lit77yI5qSc6Ki85pelICR7ZXNjKE0uYXQpfe+8j+aknOiovCAke00ublRlc3R944Os44O844K577yJ44CC562J57Sa44Gu5a6f57i+546H44Gv44CB44Oi44OH44Or44GM5a2m57+S44Gr5L2/44Gj44Gm44GE44Gq44GE5pyf6ZaT44Gn5ris44Gj44Gf5YCk44Gn44GZ44CCPC9kaXY+YDsKfQoKLyogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAqIOi/veWKoOOBruadoeS7tu+8mummrOWgtOeKtuaFi+ODu+aeoOmghu+8iOmmrOeVquOBruS9jee9ru+8ieODu+iqv+aVmeW4q+ODu+ihgOe1sQogKiAg44GZ44G544Gm44CM44Gd44Gu5pel44KI44KK5YmN44Gr5YiG44GL44Gj44Gm44GE44KL5oOF5aCx44CN44Gg44GR44Gn5L2c44KK44CB5Yq55p6c44GM44GC44KL44Go44GN44Gg44GR77yI5qSc6Ki844Gn77yJ5o6h55So44GZ44KL44CCCiAqICAg44O76aas5aC054q25oWL44Gu55u45oCn77ya44Gd44Gu6aas44GM44CB5ZCM44GY6aas5aC054q25oWL77yI6Imv77yP56iN6YeN44Cc5LiN6Imv77yJ44Gn6YGO5Y6744Gr44Gp44KM44Gg44GR6LWw44Gj44Gf44GLCiAqICAg44O75p6g6aCG44Gu5pyJ5Yip5LiN5Yip77ya6ZaL5YKs5aC0w5foip3jg4DDl+i3nembouOBlOOBqOOBruOAgeWGheOAnOWkluOBrjPnnYDlhoXnjofjga7lgY/jgooKICogICDjg7voqr/mlZnluKvvvJroqr/mlZnluKvjga7pgY7ljrvjga4z552A5YaF546HCiAqICAg44O76KGA57Wx77ya54i244O75q+N44Gu54i244GM44CB5ZCM44GY6Iqd44OAw5fot53pm6LjgafpgY7ljrvjgavjganjgozjgaDjgZHotbDjgaPjgZ/jgYvvvIjlh7rppqzooajjgYvjgonlsJHjgZfjgZrjgaTok4TnqY3jgILoqq3jgoHjgZ/ppqzjgaDjgZHvvIkKICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpjb25zdCBnb2luZ0NvZGU9dD0+e3Q9U3RyaW5nKHR8fCIiKTtyZXR1cm4v5LiN6ImvLy50ZXN0KHQpPzQ6L+eojS8udGVzdCh0KT8yOi/ph40vLnRlc3QodCk/Mzov6ImvLy50ZXN0KHQpPzE6MH07CmNvbnN0IGdvaW5nQ2F0PWc9Pmc9PT0xPzE6KGc+PTI/MjowKTsgICAgLy8gMT3oia/jgIEyPeeojemHjeOAnOS4jeiJr+OAgTA95LiN5piOCmNvbnN0IEdPSU5HX05BTUU9ezA6IuS4jeaYjiIsMToi6ImvIiwyOiLph43ns7sifTsKY29uc3QgdmVudWVGcm9tSWQ9aWQ9PntpZD1TdHJpbmcoaWR8fCIiKTtyZXR1cm4vXlxkezEyfSQvLnRlc3QoaWQpP2lkLnNsaWNlKDQsNik6KGlkLnNwbGl0KCItIilbM118fCIiKX07CmxldCBQRUQ9e307ICAgLy8g6aas5ZCNIOKGkiB7czrniLYsZDrmr40sbTrmr43jga7niLZ944CC5Ye66aas6KGo44GL44KJ5bCR44GX44Ga44Gk6JOE56mN44GZ44KLCgovKiDmnqDpoIbvvIjppqznlarjga7kvY3nva7vvInvvJrplovlgqzloLTDl+iKneODgMOX6Led6Zui44GU44Go44Gr44CB5YaF44Cc5aSWNeWMuuWIhuOBrjPnnYDlhoXnjocgKi8KY2xhc3MgRHJhd1ByaXsKIGNvbnN0cnVjdG9yKCl7dGhpcy5tPW5ldyBNYXAoKX0KIF9iKG51bSxOKXtyZXR1cm4gTj4xP01hdGgubWluKDQsTWF0aC5tYXgoMCxNYXRoLmZsb29yKChudW0tMSkvTio1KSkpOjJ9CiBfayh2LHMsZCl7cmV0dXJuIHYrInwiK3MrInwiK2Rpc3RCKGQpfQogYWRkKHYscyxkLG51bSxOLHQzKXsKICBpZighbnVtfHxOPDgpcmV0dXJuOwogIGNvbnN0IGs9dGhpcy5fayh2LHMsZCksYj10aGlzLl9iKG51bSxOKTtsZXQgZz10aGlzLm0uZ2V0KGspOwogIGlmKCFnKXRoaXMubS5zZXQoayxnPXtuOjAsdDowLGI6W1swLDBdLFswLDBdLFswLDBdLFswLDBdLFswLDBdXX0pOwogIGcubisrO2cudCs9dDM7Zy5iW2JdWzBdKys7Zy5iW2JdWzFdKz10MzsKIH0KIGZlYXQodixzLGQsbnVtLE4pewogIGlmKCFudW18fE48OClyZXR1cm4gMDsKICBjb25zdCBnPXRoaXMubS5nZXQodGhpcy5fayh2LHMsZCkpO2lmKCFnfHxnLm48MzAwKXJldHVybiAwOwogIGNvbnN0IGI9dGhpcy5fYihudW0sTiksYmFzZT1nLnQvZy5uLEs9NjAsW24sdF09Zy5iW2JdOwogIHJldHVybiBsZ3QoKHQrSypiYXNlKS8obitLKSktbGd0KGJhc2UpOwogfQp9Ci8qIOihgOe1se+8mueItuODu+avjeOBrueItuOBlOOBqOOBruOAgeiKneODgMOX6Led6Zui44Gn44Gu44CM5a6f6Zqb44GuM+edgOWGheaVsCDDtyDmnJ/lvoXjga4z552A5YaF5pWw77yIMy/poK3mlbDjga7lkIjoqIjvvInjgI0gKi8KY2xhc3MgU2lyZVByaXsKIGNvbnN0cnVjdG9yKCl7dGhpcy5tPW5ldyBNYXAoKX0KIGtleShraW5kLHYsc2YsZCl7cmV0dXJuIGtpbmQrInwiK3YrInwiK3NmKyJ8IitkaXN0QihkKX0KIGFkZChwZWQsc2YsZCx0MyxOKXsKICBpZighcGVkfHxOPDgpcmV0dXJuO2NvbnN0IGU9TWF0aC5taW4oLjUsMy9OKTsKICBmb3IoY29uc3QgW2tpbmQsdl0gb2YgW1sicyIscGVkLnNdLFsibSIscGVkLm1dXSl7CiAgIGlmKCF2KWNvbnRpbnVlO2NvbnN0IGs9dGhpcy5rZXkoa2luZCx2LHNmLGQpO2xldCB4PXRoaXMubS5nZXQoayk7CiAgIGlmKCF4KXRoaXMubS5zZXQoayx4PXtuOjAsdDowLGU6MH0pO3gubisrO3gudCs9dDM7eC5lKz1lOwogIH0KIH0KIGZlYXQocGVkLHNmLGQpewogIGlmKCFwZWQpcmV0dXJuWzAsMCwwLDBdOwogIGNvbnN0IGc9KHYsa2luZCk9PntpZighdilyZXR1cm5bMCwwXTtjb25zdCB4PXRoaXMubS5nZXQodGhpcy5rZXkoa2luZCx2LHNmLGQpKTtpZigheHx8eC5uPDI1KXJldHVyblswLDBdO3JldHVybltNYXRoLmxvZygoeC50KzMpLyh4LmUrMykpLDFdfTsKICByZXR1cm5bLi4uZyhwZWQucywicyIpLC4uLmcocGVkLm0sIm0iKV07CiB9Cn0KLyogMemgreOBtuOCk+OBrui/veWKoOeJueW+tO+8iDnlgIvvvInvvJrppqzloLTjga7nm7jmgKfjg7vmnInnhKHvvI/mnqDpoIbjga7lgY/jgorvvI/oqr/mlZnluKvjga7lt67jg7vmnInnhKHvvI/niLbjga7nm7jmgKfjg7vmnInnhKHvvI/mr43jga7niLbjga7nm7jmgKfjg7vmnInnhKEgKi8KZnVuY3Rpb24gZXh0RmVhdEhvcnNlKHIsaCxyYyxjdHgsYil7CiBjb25zdCBuMD1oP2gubjowLHBTPSgoaD9oLnRvcDM6MCkrMypiKS8objArMyk7CiBsZXQgZ2ZpdD0wLGdrPTA7Y29uc3QgZ249aCYmaC5nbiYmcmMuZ2M+MD9oLmduW3JjLmdjXTpudWxsOwogaWYoZ24mJmduWzBdPj0yKXtnZml0PShnblsxXSszKnBTKS8oZ25bMF0rMyktcFM7Z2s9MX0KIGNvbnN0IGRyYXc9Y3R4LmRyYXc/Y3R4LmRyYXcuZmVhdChyYy52LHJjLnN1cmYscmMuZGlzdCxyLm51bSxyYy5OKTowOwogbGV0IHRlPTAsdGs9MDtjb25zdCB0cj1jdHgudHImJnIudHJhaW5lcj9jdHgudHIuZ2V0KHIudHJhaW5lcik6bnVsbDsKIGlmKHRyJiZ0ci5uPj0yMCl7dGU9KHRyLnQzKy4yKjQwKS8odHIubis0MCktLjI7dGs9MX0KIGNvbnN0IHNmPWN0eC5zaXJlP2N0eC5zaXJlLmZlYXQoY3R4LnBlZCYmY3R4LnBlZFtyLmhvcnNlXSxyYy5zdXJmLHJjLmRpc3QpOlswLDAsMCwwXTsKIHJldHVybltnZml0LGdrLGRyYXcsdGUsdGssLi4uc2ZdOwp9Ci8qIOWxpeattOOBi+OCieOAgeWHuummrOihqOOBi+OCieiqreOCk+OBoOihgOe1seOCkuiThOepje+8iOmAseacq+OBruWPluW+l+OBruOBn+OBs+OBq+abtOaWsOOBl+OBpuS/neWtmO+8iSAqLwphc3luYyBmdW5jdGlvbiBwZWRpZ3JlZVVwZGF0ZShjYXJkcyl7CiBsZXQgYWRkZWQ9MCxzZWVuPTA7CiBmb3IoY29uc3QgZCBvZiBPYmplY3Qua2V5cyhjYXJkcykpZm9yKGNvbnN0IGMgb2YgY2FyZHNbZF18fFtdKWZvcihjb25zdCBoIG9mIChjLmhvcnNlc3x8W10pKXsKICBjb25zdCBuYW1lPVVFLm5uKGguaG9yc2VOYW1lfHxoLmhvcnNlfHxoLm5hbWV8fCIiKTtpZighbmFtZSljb250aW51ZTsKICBpZihoLnNpcmV8fGguZGFtU2lyZSl7c2VlbisrO2NvbnN0IG89e3M6VUUubm4oaC5zaXJlfHwiIiksZDpVRS5ubihoLmRhbXx8IiIpLG06VUUubm4oaC5kYW1TaXJlfHwiIil9OwogICBjb25zdCBwPVBFRFtuYW1lXTtpZighcHx8cC5zIT09by5zfHxwLm0hPT1vLm0pe1BFRFtuYW1lXT1vO2FkZGVkKyt9fQogfQogaWYoYWRkZWQpe3RyeXthd2FpdCBtZXRhUHV0KCJwZWQiLFBFRCl9Y2F0Y2goZSl7fX0KIHJldHVybntzZWVuLGFkZGVkLHRvdGFsOk9iamVjdC5rZXlzKFBFRCkubGVuZ3RofTsKfQphc3luYyBmdW5jdGlvbiBwZWRpZ3JlZUxvYWQoKXt0cnl7Y29uc3QgeD1hd2FpdCBtZXRhR2V0KCJwZWQiKTtpZih4JiZ0eXBlb2YgeD09PSJvYmplY3QiKVBFRD14fWNhdGNoKGUpe319CgovKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0KICog5aW96LWw546H77yI6KSH5Yud5ZyP5YaF546H77yJ44Gu5qSc6Ki844O75YaN5qCh5q2jCiAqICDnm67nmoTvvJrlkITppqzjga7jgIwz552A5Lul5YaF44Gr5YWl44KL56K6546HKCUp44CN44KS44CB5a6f6Zqb44Gu55qE5Lit546H44Gr5ZCI44GG5pWw5a2X44Gr44GZ44KL44CCCiAqICDjgoTjgovjgZPjgajvvJoKICogICAxKSDpgY7ljrvjga7jg6zjg7zjgrnjgpLmmYLns7vliJfjgavlho3nj77jgZfjgIHjg6zjg7zjgrnliY3jgavliIbjgYvjgovmg4XloLHjgaDjgZHjgaflkITppqzjga7norrnjofjgpLoqIjnrpcKICogICAgICAgIOODu+mBjuWOu+aIkOe4vuOBi+OCieS9nOOCi+ODouODh+ODq+OBrueiuueOh++8iOOCquODg+OCuuOCkuS9v+OCj+OBquOBhO+8iQogKiAgICAgICAg44O75Lq65rCX6aCG5L2Nw5fpoK3mlbDjgZTjgajjga7jgIHpgY7ljrvjga7lrp/pmpvjga4z552A5YaF546H77yI5biC5aC044Gu5oOF5aCx44CC44Kq44OD44K65Y+W5b6X5b6M44Gv5Lq65rCX6aCG5L2N44GM5rG644G+44KL77yJCiAqICAgMikgMuOBpOOCkue1hOOBv+WQiOOCj+OBm+OBn+aWsOODouODh+ODq++8iOODreOCuOOCueODhuOCo+ODg+OCr+WbnuW4sO+8ieOCkuOAgeWtpue/kuWBtOOBruacn+mWk+OBp+S9nOOCiwogKiAgIDMpIOePvuihjOODouODh+ODq+OBjOWtpue/kuOBq+S9v+OBo+OBpuOBhOOBquOBhOacn+mWk++8iE1PREVMX1RSQUlOX0VOROS7pemZje+8ieOBp+OAgeWun+mam+OBrueahOS4reeOh+OBqOeqgeOBjeWQiOOCj+OBm+OCiwogKiAgIDQpIOaYjueiuuOBq+iJr+OBj+OBquOBo+OBn+OBqOOBjeOBoOOBkeaOoeeUqOOAgui2hemJhOadv++8iDk1JeS7peS4iu+8ieOBruWIh+OCjOebruOCguOAgeOBk+OBruacn+mWk+OBruWun+e4vuOBi+OCieaxuuOCgeOCiwogKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09ICovCi8qID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQogKiDli77phY3jg5bjg7zjgrnjg4bjgqPjg7PjgrDvvIjmtYXjgYTmsbrlrprmnKjjgpLjgIHoqqTlt67jgpLnm7TjgZnlkJHjgY3jgavnqY3jgb/ph43jga3jgovjg6Ljg4fjg6vvvIkKICogIOODreOCuOOCueODhuOCo+ODg+OCr+WbnuW4sOOBr+OAjOeJueW+tOmHj+OCkui2s+OBl+WQiOOCj+OBm+OCi+OAjeOBruOBp+OAgee1hOOBv+WQiOOCj+OBm+OBruWKueaenO+8iOmHjemmrOWgtMOX44GT44Gu6KGA57Wxw5fjgZPjga7ot53pm6LjgIEKICogIOS6uuawl+OBqOODouODh+ODq+OBrumjn+OBhOmBleOBhOaWueOBquOBqe+8ieOChOOAgeabsuOBjOOBo+OBn+mWouS/guOCkuWPluOCiuOBk+OBvOOBmeOAguacqOOCkuepjeOBv+mHjeOBreOCi+OBqOOAgeOBneOCjOOCieOCkuaLvuOBiOOCi+OAggogKiAg5qSc6Ki85YG044Gn44CB44Ot44K444K544OG44Kj44OD44Kv5Zue5biw44KI44KK5piO56K644Gr6Imv44GE44Go44GN44Gg44GR5o6h55So44GZ44KL44CCCiAqID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0gKi8KZnVuY3Rpb24gZ2JtVGhyZXNob2xkcyhYLGQsbmIpewogY29uc3Qgbj1YLmxlbmd0aCxzdGVwPU1hdGgubWF4KDEsTWF0aC5mbG9vcihuLzYwMDAwKSksdGhyPVtdOwogZm9yKGxldCBqPTA7ajxkO2orKyl7CiAgY29uc3Qgdj1bXTtmb3IobGV0IGk9MDtpPG47aSs9c3RlcCl2LnB1c2goWFtpXVtqXSk7di5zb3J0KChhLGIpPT5hLWIpOwogIGNvbnN0IHQ9W107Zm9yKGxldCBxPTE7cTxuYjtxKyspe2NvbnN0IHg9dltNYXRoLm1pbih2Lmxlbmd0aC0xLE1hdGguZmxvb3IocSp2Lmxlbmd0aC9uYikpXTtpZighdC5sZW5ndGh8fHg+dFt0Lmxlbmd0aC0xXSl0LnB1c2goeCl9CiAgdGhyLnB1c2godCk7CiB9CiByZXR1cm4gdGhyOwp9CmNvbnN0IGdibUJpbj0odix0KT0+e2xldCBsbz0wLGhpPXQubGVuZ3RoO3doaWxlKGxvPGhpKXtjb25zdCBtPShsbytoaSk+PjE7aWYodjw9dFttXSloaT1tO2Vsc2UgbG89bSsxfXJldHVybiBsb307Ci8qIDHmnKzjga7mnKjjga7kuojmuKzlgKQgKi8KZnVuY3Rpb24gZ2JtVHJlZSh0cix4KXsKIGxldCBrPTA7CiB3aGlsZSh0ci5mW2tdPj0wKWs9eFt0ci5mW2tdXTw9dHIudFtrXT90ci5sW2tdOnRyLnJba107CiByZXR1cm4gdHIudltrXTsKfQovKiDjg6Ljg4fjg6vlhajkvZPjga7kuojmuKzvvIjjg63jgrjjg4Pjg4jvvInjgIJhLGIg44Gv44CB6LyD5q2j55So44Gu44OH44O844K/44Gn5ZCI44KP44Gb44Gf6KOc5q2jICovCmZ1bmN0aW9uIGdibVJhdyhtLHgpe2xldCB6PW0uYmFzZTtmb3IoY29uc3QgdHIgb2YgbS50cmVlcyl6Kz1nYm1UcmVlKHRyLHgpO3JldHVybiB6fQpmdW5jdGlvbiBtb2RlbFJhdyhtLHgpewogaWYobS50eXBlPT09ImJhZyIpe2xldCBzPTA7Zm9yKGNvbnN0IHEgb2YgbS5tb2RlbHMpcys9Z2JtUmF3KHEseCk7cmV0dXJuIHMvbS5tb2RlbHMubGVuZ3RofSAgIC8vIOikh+aVsOOBruacqOOBruepjeOBv+mHjeOBreOBruW5s+Wdh++8iOOBsOOCieOBpOOBjeOCkua4m+OCieOBme+8iQogcmV0dXJuIGdibVJhdyhtLHgpOwp9CmZ1bmN0aW9uIGdibUxvZ2l0KG0seCl7cmV0dXJuIG0uYSptb2RlbFJhdyhtLHgpK20uYn0KLyog5a2m57+S77yaWCDjga/nibnlvrTph4/jga7phY3liJfjga7phY3liJfjgIF5IOOBrzAvMeOAgnZhbFgvdmFsWSDjgYzjgYLjgozjgbDjgIHjgZ3jga7lr77mlbDmkI3lpLHjgYzmgqrljJbjgZfntprjgZHjgZ/jgajjgZPjgo3jgafmraLjgoHjgosgKi8KYXN5bmMgZnVuY3Rpb24gZ2JtRml0KFgseSxvKXsKIG89b3x8e307CiBjb25zdCBuPVgubGVuZ3RoLGQ9WFswXS5sZW5ndGgsbmI9by5iaW5zfHwzMixkZXB0aD1vLmRlcHRofHw0LGxyPW8ubHJ8fC4wOCxyb3VuZHM9by5yb3VuZHN8fDEwMCxtaW5MZWFmPW8ubWluTGVhZnx8ODAsbDI9by5sMnx8ODsKIGNvbnN0IHRocj1nYm1UaHJlc2hvbGRzKFgsZCxuYiksQj1uZXcgVWludDhBcnJheShuKmQpOwogZm9yKGxldCBpPTA7aTxuO2krKyl7Y29uc3Qgcj1YW2ldO2ZvcihsZXQgaj0wO2o8ZDtqKyspQltpKmQral09Z2JtQmluKHJbal0sdGhyW2pdKX0KIGNvbnN0IHAwPU1hdGgubWluKC45OTksTWF0aC5tYXgoLjAwMSx5LnJlZHVjZSgoYSxiKT0+YStiLDApL24pKSxiYXNlPU1hdGgubG9nKHAwLygxLXAwKSk7CiBjb25zdCBGPW5ldyBGbG9hdDY0QXJyYXkobikuZmlsbChiYXNlKSxnPW5ldyBGbG9hdDY0QXJyYXkobiksaD1uZXcgRmxvYXQ2NEFycmF5KG4pLG5vZGU9bmV3IEludDMyQXJyYXkobik7CiBjb25zdCBzdWI9by5zdWJ8fDEsc2VlZD1vLnNlZWR8fDAsdXNlPW5ldyBVaW50OEFycmF5KG4pO2ZvcihsZXQgaT0wO2k8bjtpKyspdXNlW2ldPXN1Yj49MXx8KChNYXRoLmltdWwoaSwyNjU0NDM1NzYxKStzZWVkKjQwNTAzKT4+PjApJTEwMDxzdWIqMTAwPzE6MDsgICAvLyDkuIDpg6jjga7ooYzjgaDjgZHjgafmnKjjgpLkvZzjgovvvIjjg5Djgq7jg7PjgrDvvIkKIGNvbnN0IGhhc1Y9ISEoby52YWxYJiZvLnZhbFgubGVuZ3RoKSxGdj1oYXNWP25ldyBGbG9hdDY0QXJyYXkoby52YWxYLmxlbmd0aCkuZmlsbChiYXNlKTpudWxsOwogY29uc3QgdHJlZXM9W107bGV0IGJlc3RMTD1JbmZpbml0eSxiZXN0Tj0wOwogY29uc3QgTkJJTj1uYisxOwogZm9yKGxldCByPTA7cjxyb3VuZHM7cisrKXsKICBmb3IobGV0IGk9MDtpPG47aSsrKXtjb25zdCBwPTEvKDErTWF0aC5leHAoLUZbaV0pKTtnW2ldPXVzZVtpXT9wLXlbaV06MDtoW2ldPXVzZVtpXT9wKigxLXApOjB9CiAgY29uc3QgdHI9e2Y6W10sdDpbXSxsOltdLHI6W10sdjpbXX0sbmV3Tm9kZT0oKT0+e3RyLmYucHVzaCgtMSk7dHIudC5wdXNoKDApO3RyLmwucHVzaCgtMSk7dHIuci5wdXNoKC0xKTt0ci52LnB1c2goMCk7cmV0dXJuIHRyLmYubGVuZ3RoLTF9OwogIGNvbnN0IHJvb3Q9bmV3Tm9kZSgpO25vZGUuZmlsbChyb290KTsKICBsZXQgZnJvbnRpZXI9W3Jvb3RdOwogIGZvcihsZXQgbHZsPTA7bHZsPGRlcHRoJiZmcm9udGllci5sZW5ndGg7bHZsKyspewogICBjb25zdCBpZHhPZj1uZXcgTWFwKGZyb250aWVyLm1hcCgoayxpKT0+W2ssaV0pKSxuZj1mcm9udGllci5sZW5ndGgsaGlzdD1uZXcgRmxvYXQ2NEFycmF5KG5mKmQqTkJJTiozKTsKICAgZm9yKGxldCBpPTA7aTxuO2krKyl7CiAgICBjb25zdCBmaT1pZHhPZi5nZXQobm9kZVtpXSk7aWYoZmk9PT11bmRlZmluZWQpY29udGludWU7CiAgICBjb25zdCBnaT1nW2ldLGhpPWhbaV0sYjA9KGZpKmQpKk5CSU4qMzsKICAgIGZvcihsZXQgaj0wO2o8ZDtqKyspe2NvbnN0IGs9YjArKGoqTkJJTitCW2kqZCtqXSkqMztoaXN0W2tdKz1naTtoaXN0W2srMV0rPWhpO2hpc3RbaysyXSs9MX0KICAgfQogICBjb25zdCBuZXh0Rj1bXTsKICAgZm9yKGxldCBmaT0wO2ZpPG5mO2ZpKyspewogICAgY29uc3Qgaz1mcm9udGllcltmaV0sYjA9KGZpKmQpKk5CSU4qMzsKICAgIGxldCBHPTAsSHM9MCxDPTA7Zm9yKGxldCBiPTA7YjxOQklOO2IrKyl7Rys9aGlzdFtiMCtiKjNdO0hzKz1oaXN0W2IwK2IqMysxXTtDKz1oaXN0W2IwK2IqMysyXX0KICAgIHRyLnZba109LWxyKkcvKEhzK2wyKTsKICAgIGxldCBiZXN0PTAsYmo9LTEsYmI9LTE7Y29uc3QgcGFyZW50PUcqRy8oSHMrbDIpOwogICAgZm9yKGxldCBqPTA7ajxkO2orKyl7CiAgICAgbGV0IEdMPTAsSEw9MCxDTD0wOwogICAgIGZvcihsZXQgYj0wO2I8TkJJTi0xO2IrKyl7CiAgICAgIGNvbnN0IHE9YjArKGoqTkJJTitiKSozO0dMKz1oaXN0W3FdO0hMKz1oaXN0W3ErMV07Q0wrPWhpc3RbcSsyXTsKICAgICAgaWYoQ0w8bWluTGVhZnx8Qy1DTDxtaW5MZWFmKWNvbnRpbnVlOwogICAgICBjb25zdCBnYWluPUdMKkdMLyhITCtsMikrKEctR0wpKihHLUdMKS8oSHMtSEwrbDIpLXBhcmVudDsKICAgICAgaWYoZ2Fpbj5iZXN0KXtiZXN0PWdhaW47Ymo9ajtiYj1ifQogICAgIH0KICAgIH0KICAgIGlmKGJqPj0wJiZiZXN0PjFlLTYmJmJiPHRocltial0ubGVuZ3RoKXsKICAgICB0ci5mW2tdPWJqO3RyLnRba109dGhyW2JqXVtiYl07Y29uc3QgTD1uZXdOb2RlKCksUj1uZXdOb2RlKCk7dHIubFtrXT1MO3RyLnJba109UjtuZXh0Ri5wdXNoKEwsUik7CiAgICAgdHIuX2JqPXRyLl9ianx8e307dHIuX2JqW2tdPVtiaixiYl07CiAgICB9CiAgIH0KICAgaWYoIW5leHRGLmxlbmd0aClicmVhazsKICAgZm9yKGxldCBpPTA7aTxuO2krKyl7Y29uc3Qgaz1ub2RlW2ldO2lmKHRyLmZba10+PTApe2NvbnN0IHE9dHIuX2JqW2tdO25vZGVbaV09QltpKmQrcVswXV08PXFbMV0/dHIubFtrXTp0ci5yW2tdfX0KICAgLy8g44G+44Gg5YiG5Ymy44GX44Gm44GE44Gq44GE6JGJ44Gu5YCk44Gv44CB44GC44Go44Gn5a2Q44Gu5YCk77yI5a2Q44GM5rG644G+44KL44G+44Gn44Gv6Kaq44Gu5YCk77yJ44Go44GX44Gm5L2/44GG44CC5qyh44Gu6ZqO5bGk44Gu6JGJ44Gu5YCk44KS6KiI566X44GZ44KLCiAgIGNvbnN0IHN1bXM9bmV3IE1hcCgpOwogICBmb3IobGV0IGk9MDtpPG47aSsrKXtjb25zdCBrPW5vZGVbaV07bGV0IHM9c3Vtcy5nZXQoayk7aWYoIXMpc3Vtcy5zZXQoayxzPVswLDBdKTtzWzBdKz1nW2ldO3NbMV0rPWhbaV19CiAgIGZvcihjb25zdCBbayxzXSBvZiBzdW1zKXRyLnZba109LWxyKnNbMF0vKHNbMV0rbDIpOwogICBmcm9udGllcj1uZXh0RjsKICB9CiAgZGVsZXRlIHRyLl9iajsKICBmb3IobGV0IGk9MDtpPG47aSsrKUZbaV0rPXRyLnZbbm9kZVtpXV07CiAgdHJlZXMucHVzaCh0cik7CiAgaWYoaGFzVil7CiAgIGZvcihsZXQgaT0wO2k8by52YWxYLmxlbmd0aDtpKyspRnZbaV0rPWdibVRyZWUodHIsby52YWxYW2ldKTsKICAgaWYociU0PT09M3x8cj09PXJvdW5kcy0xKXsKICAgIGxldCBsbD0wO2ZvcihsZXQgaT0wO2k8RnYubGVuZ3RoO2krKyl7Y29uc3QgcD1NYXRoLm1pbigxLTFlLTksTWF0aC5tYXgoMWUtOSwxLygxK01hdGguZXhwKC1GdltpXSkpKSk7bGwtPW8udmFsWVtpXT9NYXRoLmxvZyhwKTpNYXRoLmxvZygxLXApfQogICAgbGwvPUZ2Lmxlbmd0aDtpZihsbDxiZXN0TEwtMWUtNil7YmVzdExMPWxsO2Jlc3ROPXRyZWVzLmxlbmd0aH1lbHNlIGlmKHRyZWVzLmxlbmd0aC1iZXN0Tj49MTYpYnJlYWs7CiAgIH0KICB9CiAgaWYociUzPT09MiYmby5wcm9ncmVzcylhd2FpdCBvLnByb2dyZXNzKHIrMSxyb3VuZHMpOwogfQogY29uc3Qga2VlcD1oYXNWJiZiZXN0Tj4wP2Jlc3ROOnRyZWVzLmxlbmd0aDsKIGNvbnN0IHJkPXY9Pk1hdGgucm91bmQodioxZTUpLzFlNTsKIGNvbnN0IG09e3R5cGU6ImdibSIsYmFzZTpyZChiYXNlKSxhOjEsYjowLHRyZWVzOnRyZWVzLnNsaWNlKDAsa2VlcCkubWFwKHQ9Pih7Zjp0LmYsdDp0LnQubWFwKHJkKSxsOnQubCxyOnQucix2OnQudi5tYXAocmQpfSkpfTsKIHJldHVybiBtOwp9Ci8qIOi8g+ato++8muODreOCuOODg+ODiOOCkiBhw5d6K2Ig44Gr6KOc5q2j77yI6LyD5q2j55So44Gu44OH44O844K/44Gn44CB5a6f6Zqb44Gu55qE5Lit546H44Gr5ZCI44KP44Gb44KL77yJICovCmZ1bmN0aW9uIGdibUNhbGlicmF0ZShtLFhjLHljKXsKIGNvbnN0IHo9WGMubWFwKHg9Plttb2RlbFJhdyhtLHgpXSk7CiBjb25zdCBmPWZpdExvZ2l0KHoseWMsLjUpOwogbS5hPU1hdGgucm91bmQoZi53WzFdL2Yuc2RbMF0qMWU1KS8xZTU7bS5iPU1hdGgucm91bmQoKGYud1swXS1mLndbMV0qZi5tdVswXS9mLnNkWzBdKSoxZTUpLzFlNTsKIHJldHVybiBtOwp9Cgpjb25zdCBQTEtFWT0ia2VpYmFfcGxhY2VfdjEiOwoKLyog5Lq65rCX6aCG5L2Nw5fpoK3mlbDjgZTjgajjga7jgIHpgY7ljrvjga7lrp/pmpvjga4z552A5YaF546H77yI5bCR44Gq44GE44OH44O844K/44GvMy/poK3mlbDjgbjlr4TjgZvjgovvvIkgKi8KY2xhc3MgUG9wUHJpewogY29uc3RydWN0b3IoKXt0aGlzLm09bmV3IE1hcCgpfQoga2V5KHBvcCxOKXtyZXR1cm4gTWF0aC5taW4oMTgscG9wKSsifCIrTWF0aC5taW4oMTgsTWF0aC5tYXgoNixOKSl9CiBhZGQobGlzdCxOKXsKICBmb3IoY29uc3QgW3BvcCxmaW5dIG9mIGxpc3QpewogICBpZighKHBvcD4wKXx8ZmluPT1udWxsKWNvbnRpbnVlOwogICBjb25zdCBrPXRoaXMua2V5KHBvcCxOKTtsZXQgeD10aGlzLm0uZ2V0KGspO2lmKCF4KXRoaXMubS5zZXQoayx4PXtuOjAsdDowfSk7CiAgIHgubisrO2lmKGZpbjw9Myl4LnQrKzsKICB9CiB9CiByYXRlKHBvcCxOKXsKICBjb25zdCB4PXRoaXMubS5nZXQodGhpcy5rZXkocG9wLE4pKXx8e246MCx0OjB9LGJhc2U9TWF0aC5taW4oLjk1LDMvTWF0aC5tYXgoTiwzKSksSz0zMDsKICByZXR1cm4oeC50K0sqYmFzZSkvKHgubitLKTsKIH0KfQovKiDnorrnjofjga7lkIjoqIjjgpLjgaHjgofjgYbjgal0YXJnZXTjgavjgZnjgovvvIjjg63jgrjjg4Pjg4jjgpLkuIDmp5jjgavjgZrjgonjgZnvvIkgKi8KZnVuY3Rpb24gbm9ybVN1bSh6LHRhcmdldCl7CiBsZXQgbG89LTE0LGhpPTE0OwogZm9yKGxldCBpdD0wO2l0PDYwO2l0Kyspe2NvbnN0IG1pZD0obG8raGkpLzI7bGV0IHM9MDtmb3IoY29uc3QgdiBvZiB6KXMrPXNpZ20odittaWQpO2lmKHM+dGFyZ2V0KWhpPW1pZDtlbHNlIGxvPW1pZH0KIGNvbnN0IGM9KGxvK2hpKS8yO3JldHVybiB6Lm1hcCh2PT5zaWdtKHYrYykpOwp9Ci8qIDHpoK3jga7lhaXlipvvvJrjg6Ljg4fjg6vnorrnjofjg7vkurrmsJfjg5njg7zjgrnjga7lrp/nuL7njofjg7vkurrmsJfjga7kvY3nva7jg7vpoK3mlbDjg7vjg6Ljg4fjg6vlhoXjga7poIbkvY0gKi8KZnVuY3Rpb24gcGxhY2VYKHBQLHBvcCxOLHByaSxyYW5rRnJhYyl7CiByZXR1cm5bbGd0KHBQKSxsZ3QocHJpLnJhdGUocG9wLE4pKSwocG9wLTEpL01hdGgubWF4KDEsTi0xKSxOLzE2LHJhbmtGcmFjLHBvcD09PTE/MTowLHBvcDw9Mz8xOjBdOwp9CmNvbnN0IHJhbmtGcmFjcz1wcz0+e2NvbnN0IG89cHMubWFwKChwLGkpPT5pKS5zb3J0KChhLGIpPT5wc1tiXS1wc1thXSkscms9QXJyYXkocHMubGVuZ3RoKTtvLmZvckVhY2goKGkscik9PnJrW2ldPXIvTWF0aC5tYXgoMSxwcy5sZW5ndGgtMSkpO3JldHVybiBya307CmNvbnN0IHBvcHNGcm9tT2Rkcz1vZD0+b2QubWFwKHY9PjErb2QuZmlsdGVyKHc9Pnc8dikubGVuZ3RoKTsKCmNvbnN0IGdldFBsYWNlTW9kZWw9KCk9Pnt0cnl7Y29uc3QgbT1KU09OLnBhcnNlKGxvY2FsU3RvcmFnZS5nZXRJdGVtKFBMS0VZKXx8Im51bGwiKTtyZXR1cm4gbSYmbS5raW5kPT09Im5ldyImJm0ubW9kZWwmJm0udmVyPT09Mj9tOm51bGx9Y2F0Y2goZSl7cmV0dXJuIG51bGx9fTsKCi8qIOWPjeW/nOOBrueiuuiqjeeUqO+8muS6iOa4rOOBruWMuumWk+OBlOOBqOOBruWun+e4vu+8iOS/oemgvOaAp++8iSAqLwpmdW5jdGlvbiByZWxpYWJpbGl0eUJpbnMocCx5LEIpewogY29uc3QgaWR4PXAubWFwKChfLGkpPT5pKS5zb3J0KChhLGIpPT5wW2FdLXBbYl0pLG49eS5sZW5ndGgsb3V0PVtdOwogZm9yKGxldCBiPTA7YjxCO2IrKyl7CiAgY29uc3Qgcz1pZHguc2xpY2UoTWF0aC5mbG9vcihiKm4vQiksTWF0aC5mbG9vcigoYisxKSpuL0IpKTtpZighcy5sZW5ndGgpY29udGludWU7CiAgY29uc3Qgaz1zLnJlZHVjZSgoYSxpKT0+YSt5W2ldLDApLHc9d2lsc29uKGsscy5sZW5ndGgpOwogIG91dC5wdXNoKHtsbzpwW3NbMF1dLGhpOnBbc1tzLmxlbmd0aC0xXV0sbjpzLmxlbmd0aCxtZWFuOnMucmVkdWNlKChhLGkpPT5hK3BbaV0sMCkvcy5sZW5ndGgsYWN0Omsvcy5sZW5ndGgsd2xvOndbMF0sd2hpOndbMV19KTsKIH0KIHJldHVybiBvdXQ7Cn0KZnVuY3Rpb24gdGhyZXNob2xkUm93KHAseSx0KXsKIGxldCBuPTAsaz0wO2ZvcihsZXQgaT0wO2k8cC5sZW5ndGg7aSsrKWlmKHBbaV0+PXQpe24rKztrKz15W2ldfQogY29uc3Qgdz13aWxzb24oayxuKTtyZXR1cm57dCxuLGsscmF0ZTpuP2svbjowLGxvOndbMF0saGk6d1sxXX07Cn0KCi8qIC0tLS0tLS0tLS0g56m06aas44K+44O844Oz77yI5Lq65rCX44Gu5LiL5L2N77yJ44Gn44Gu5qSc6Ki8IC0tLS0tLS0tLS0KICAg56m06aas77yd5Lq65rCX6aCG5L2N44GMIG1heCg1LCDpoK3mlbDjga40MCXliIfjgorkuIrjgZIpIOS7peS4i+OBrummrOOAguipleS+oShTL0EvQi9DKeOBr+OAgeWtpue/kuWBtOOBrueptOmmrOOBruS6iOa4rOeiuueOh+OBruS4iuS9jTQl77yPMTIl77yPMzAl44Gn5Yy65YiH44KLICovCmFzeW5jIGZ1bmN0aW9uIGxvYWRQYXlNYXAoKXsKIGNvbnN0IG09bmV3IE1hcCgpOwogdHJ5e2Zvcihjb25zdCBkYXkgb2YgYXdhaXQgcGF5QWxsKCkpZm9yKGNvbnN0IHIgb2YgKGRheS5yYWNlc3x8W10pKWlmKHIucmFjZUlkJiZyLnBsYWNlKW0uc2V0KHIucmFjZUlkLHIucGxhY2UpfWNhdGNoKGUpe30KIHJldHVybiBtOwp9CmZ1bmN0aW9uIGhvbGVFdmFsKG1vZGVsLHhmLHRyYWluLHRlc3QscGF5TWFwLHRlc3REYXlzKXsKIGNvbnN0IHNvcnRlZD1bXTsKIGZvcihjb25zdCByIG9mIHRyYWluKXtjb25zdCB2PW5vcm1TdW0oci5oLm1hcChoPT5wcmVkTG9naXQobW9kZWwseGYoaCkpKSwzKTtyLmguZm9yRWFjaCgoaCxqKT0+e2lmKGguaG9sZSlzb3J0ZWQucHVzaCh2W2pdKX0pfQogc29ydGVkLnNvcnQoKGEsYik9PmItYSk7CiBjb25zdCBxPWY9PnNvcnRlZFtNYXRoLm1pbihzb3J0ZWQubGVuZ3RoLTEsTWF0aC5tYXgoMCxNYXRoLnJvdW5kKHNvcnRlZC5sZW5ndGgqZiktMSkpXTsKIGNvbnN0IGN1dHM9e1M6cSguMDQpLEE6cSguMTIpLEI6cSguMzApfTsKIGNvbnN0IGdyYWRlPXA9PnA+PWN1dHMuUz8iUyI6cD49Y3V0cy5BPyJBIjpwPj1jdXRzLkI/IkIiOiJDIjsKIGNvbnN0IHRhYj17Uzp7bjowLGs6MCxwYjowLHBheTowfSxBOntuOjAsazowLHBiOjAscGF5OjB9LEI6e246MCxrOjAscGI6MCxwYXk6MH0sQzp7bjowLGs6MCxwYjowLHBheTowfX07CiBjb25zdCByaz17bmV3Ont0MTp7bjowLGs6MCxwYjowLHBheTowfSx0Mjp7bjowLGs6MCxwYjowLHBheTowfX0scFA6e3QxOntuOjAsazowLHBiOjAscGF5OjB9LHQyOntuOjAsazowLHBiOjAscGF5OjB9fSxta3Q6e3QxOntuOjAsazowLHBiOjAscGF5OjB9LHQyOntuOjAsazowLHBiOjAscGF5OjB9fX07CiBsZXQgbkhvbGU9MCxrSG9sZT0wO2NvbnN0IHBIb2xlPVtdLHlIb2xlPVtdOwogY29uc3QgYmV0PShzdCxyLGgpPT57c3QubisrO3N0LmsrPWgueTtjb25zdCBwbD1wYXlNYXAmJnBheU1hcC5nZXQoci5yYWNlSWQpO2lmKHBsKXtzdC5wYisrO2NvbnN0IGhpdD1wbC5maW5kKHg9PngubnVtYmVyPT09aC5udW0pO2lmKGhpdClzdC5wYXkrPWhpdC55ZW59fTsKIGZvcihjb25zdCByIG9mIHRlc3QpewogIGNvbnN0IHY9bm9ybVN1bShyLmgubWFwKGg9PnByZWRMb2dpdChtb2RlbCx4ZihoKSkpLDMpLGhzPVtdOwogIHIuaC5mb3JFYWNoKChoLGopPT57aWYoIWguaG9sZSlyZXR1cm47aHMucHVzaCh7aCxwOnZbal19KTtiZXQodGFiW2dyYWRlKHZbal0pXSxyLGgpO25Ib2xlKys7a0hvbGUrPWgueTtwSG9sZS5wdXNoKHZbal0pO3lIb2xlLnB1c2goaC55KX0pOwogIGNvbnN0IGJ5PShmKT0+aHMuc2xpY2UoKS5zb3J0KGYpOwogIGNvbnN0IG9yZGVycz17bmV3OmJ5KChhLGIpPT5iLnAtYS5wKSxwUDpieSgoYSxiKT0+Yi5oLnBQLWEuaC5wUCksbWt0OmJ5KChhLGIpPT5hLmgucG9wLWIuaC5wb3ApfTsKICBmb3IoY29uc3QgayBvZiBPYmplY3Qua2V5cyhvcmRlcnMpKXtvcmRlcnNba10uc2xpY2UoMCwxKS5mb3JFYWNoKHo9PmJldChya1trXS50MSxyLHouaCkpO29yZGVyc1trXS5zbGljZSgwLDIpLmZvckVhY2goej0+YmV0KHJrW2tdLnQyLHIsei5oKSl9CiB9CiBjb25zdCBmaW49c3Q9Pntjb25zdCB3PXdpbHNvbihzdC5rLHN0Lm4pO3JldHVybntuOnN0Lm4sazpzdC5rLHJhdGU6c3Qubj9zdC5rL3N0Lm46MCxsbzp3WzBdLGhpOndbMV0scGVyRGF5OnRlc3REYXlzP3N0Lm4vdGVzdERheXM6MCxyb2k6c3QucGI/c3QucGF5LygxMDAqc3QucGIpOm51bGwscGI6c3QucGJ9fTsKIGNvbnN0IHRhYkY9e307Zm9yKGNvbnN0IGcgb2YgWyJTIiwiQSIsIkIiLCJDIl0pdGFiRltnXT1maW4odGFiW2ddKTsKIGNvbnN0IHJrRj17fTtmb3IoY29uc3QgayBvZiBPYmplY3Qua2V5cyhyaykpcmtGW2tdPXt0MTpmaW4ocmtba10udDEpLHQyOmZpbihya1trXS50Mil9OwogcmV0dXJue2N1dHMsdGFiOnRhYkYscmFuazpya0YsbkhvbGUsYmFzZVJhdGU6bkhvbGU/a0hvbGUvbkhvbGU6MCxhdWM6YXVjT2YocEhvbGUseUhvbGUpfTsKfQpjb25zdCBncmFkZUhvbGU9KGN1dHMscCk9PnA+PWN1dHMuUz8iUyI6cD49Y3V0cy5BPyJBIjpwPj1jdXRzLkI/IkIiOiJDIjsKCi8qIC0tLS0tLS0tLS0g5qSc6Ki844Go5YaN5qCh5q2j44Gu5pys5L2TIC0tLS0tLS0tLS0gKi8KYXN5bmMgZnVuY3Rpb24gcnVuUGxhY2VGaXQob3B0cyl7CiBvcHRzPW9wdHN8fHt9OwogY29uc3QgU1RBUlQ9b3B0cy5zdGFydHx8IjIwMTktMDEtMDEiLFRFU1Q9b3B0cy50ZXN0U3RhcnR8fE1PREVMX1RSQUlOX0VORDsKIGJ1c3kodHJ1ZSwi5oiQ57i+44KS6Kqt44G/6L6844G/5Lit4oCmIik7CiBjb25zdCBwYXlNYXA9b3B0cy5wYXlNYXB8fGF3YWl0IGxvYWRQYXlNYXAoKTsKIGNvbnN0IG1hcD1uZXcgTWFwKCk7CiBhd2FpdCBmb3JFYWNoUm93KHI9PntpZighci5kYXRlfHwhci5yYWNlSWQpcmV0dXJuO2NvbnN0IGs9ci5kYXRlKyJ8IityLnJhY2VJZDtsZXQgeD1tYXAuZ2V0KGspO2lmKCF4KW1hcC5zZXQoayx4PXtpZDpyLnJhY2VJZCxkYXRlOnIuZGF0ZSxyb3dzOltdfSk7eC5yb3dzLnB1c2gocil9KTsKIGNvbnN0IHJhY2VzPVsuLi5tYXAudmFsdWVzKCldLnNvcnQoKGEsYik9PmEuZGF0ZTxiLmRhdGU/LTE6YS5kYXRlPmIuZGF0ZT8xOmEuaWQ8Yi5pZD8tMToxKTsKIGlmKHJhY2VzLmxlbmd0aDw1MDApe2J1c3koZmFsc2UpO3JldHVybntlcnJvcjoi6YGO5Y6744OH44O844K/44GM5bCR44Gq44GZ44GO44G+44GZ77yIIityYWNlcy5sZW5ndGgrIuODrOODvOOCue+8ieOAguWFiOOBq+mBjuWOu+ODrOODvOOCueOCkuWPluW+l+OBl+OBpuOBj+OBoOOBleOBhOOAgiJ9fQogd2ZTeW5jKHJhY2VzKTsKIGNvbnN0IHN0b3JlPW5ldyBVRS5TdG9yZSgpLHByaT1uZXcgUG9wUHJpKCksUlM9W10sZHJhd1A9bmV3IERyYXdQcmkoKSxzaXJlUD1uZXcgU2lyZVByaSgpLHRyTT1uZXcgTWFwKCk7CiBjb25zdCBjb3Y9e3JhY2VzOjAsZ29pbmdSYWNlczowLGhvcnNlczowLHRyYWluZXI6MCxzaXJlOjB9OwogZm9yKGxldCBpPTA7aTxyYWNlcy5sZW5ndGg7aSsrKXsKICBjb25zdCByYz1yYWNlc1tpXSxSPXJjLnJvd3MuZmlsdGVyKHI9PnIuaG9yc2UmJnIuZmluaXNoIT1udWxsKS5zb3J0KChhLGIpPT4oYS5udW18fDApLShiLm51bXx8MCkpLE49Ui5sZW5ndGg7CiAgY29uc3QgdmFsaWQ9Tj49OCYmUi5ldmVyeShyPT5yLnBvcD4wKSYmUi5zb21lKHI9PnIuZmluaXNoPT09MSk7CiAgaWYodmFsaWQmJnJjLmRhdGU+PVNUQVJUJiYhL+manOWusy8udGVzdChTdHJpbmcoUlswXS5yYWNlTmFtZXx8IiIpKSl7CiAgIGNvbnN0IG9kPVIuZXZlcnkocj0+ci5vZGRzPjEpP1IubWFwKHI9PnIub2Rkcyk6bnVsbDsKICAgY29uc3QgcmFjZT17ZGF0ZTpyYy5kYXRlLHN1cmY6UlswXS5zdXJmLGRpc3Q6UlswXS5kaXN0LGx2bDpSWzBdLmx2bHx8MCxncmQ6UlswXS5ncmR8fDAscnVubmVyczpSfTsKICAgdHJ5ewogICAgY29uc3Qgd2M9d2ZHZXQocmMucm93c1swXS5yYWNlSWQpOyAgIC8vIOazouS5seW6puOBruaknOiovOOBqOWFseaciQogICAgaWYoIXdjLm5QKXdjLm5QPVVFLmF4aXNQcm9icyhyYWNlLHN0b3JlLG51bGwpLnBQOwogICAgaWYob2QmJiF3Yy5vUCl3Yy5vUD1VRS5heGlzUHJvYnMocmFjZSxzdG9yZSxvZCkucE87CiAgICBjb25zdCBhcD17cFA6d2MublB9LGFwTz1vZD97cE86d2Mub1B9Om51bGwscms9cmFua0ZyYWNzKGFwLnBQKTsKICAgIGNvbnN0IGN1dEg9TWF0aC5tYXgoNSxNYXRoLmNlaWwoTiouNCkpLHJjST17Z2M6UlswXS5nY3x8MCx2OnZlbnVlRnJvbUlkKHJjLnJvd3NbMF0ucmFjZUlkKSxzdXJmOnJhY2Uuc3VyZixkaXN0OnJhY2UuZGlzdCxOfSxjdHg9e2RyYXc6ZHJhd1AsdHI6dHJNLHNpcmU6c2lyZVAscGVkOlBFRH0sYmI9TWF0aC5taW4oLjUsMy9OKTsKICAgIGNvdi5yYWNlcysrO2lmKHJjSS5nYz4wKWNvdi5nb2luZ1JhY2VzKys7CiAgICBSUy5wdXNoKHtkYXRlOnJjLmRhdGUscmFjZUlkOnJjLnJvd3NbMF0ucmFjZUlkLE4saDpSLm1hcCgocixqKT0+e2NvbnN0IGU9ZXh0RmVhdEhvcnNlKHIsc3RvcmUuaC5nZXQoci5ob3JzZSkscmNJLGN0eCxiYik7Y292LmhvcnNlcysrO2lmKGVbNF0pY292LnRyYWluZXIrKztpZihlWzZdfHxlWzhdKWNvdi5zaXJlKys7cmV0dXJue3g6cGxhY2VYKGFwLnBQW2pdLHIucG9wLE4scHJpLHJrW2pdKSxlLHk6ci5maW5pc2g8PTM/MTowLHBQOmFwLnBQW2pdLHByOnByaS5yYXRlKHIucG9wLE4pLHBPOmFwTz9hcE8ucE9bal06bnVsbCxudW06ci5udW0scG9wOnIucG9wLGhvbGU6ci5wb3A+PWN1dEh9fSl9KTsKICAgfWNhdGNoKGUpe30KICB9CiAgaWYodmFsaWQpcHJpLmFkZChSLm1hcChyPT5bci5wb3Asci5maW5pc2hdKSxOKTsKICBpZihOPj04KXtjb25zdCB2dj12ZW51ZUZyb21JZChyYy5yb3dzWzBdLnJhY2VJZCk7Zm9yKGNvbnN0IHIgb2YgUil7Y29uc3QgdDM9ci5maW5pc2g8PTM/MTowO2RyYXdQLmFkZCh2dixSWzBdLnN1cmYsUlswXS5kaXN0LHIubnVtLE4sdDMpO3NpcmVQLmFkZChQRURbci5ob3JzZV0sUlswXS5zdXJmLFJbMF0uZGlzdCx0MyxOKTtpZihyLnRyYWluZXIpe2xldCB0PXRyTS5nZXQoci50cmFpbmVyKTtpZighdCl0ck0uc2V0KHIudHJhaW5lcix0PXtuOjAsdDM6MH0pO3QubisrO3QudDMrPXQzfX19CiAgZm9yKGNvbnN0IHIgb2YgcmMucm93cyl7ci5jZj1jb3JuZXJGcmFjKHIuY29ybmVyLHJjLnJvd3MubGVuZ3RoKTtzdG9yZS5hZGQocik7ZXhBZGQoc3RvcmUscil9CiAgcmMucm93cz1udWxsOyAgIC8vIOS9v+OBhOe1guOBiOOBn+ihjOOCkuino+aUvu+8iOODoeODouODquevgOe0hO+8iQogIGlmKGklMzA9PT0yOSl7YnVzeSh0cnVlLGDmmYLns7vliJfjgavlho3nj77jgZfjgabmpJzoqLzkuK3igKYgJHtpKzF9LyR7cmFjZXMubGVuZ3RofeODrOODvOOCuWApO2F3YWl0IHNsZWVwKDApfQogfQogYnVzeSh0cnVlLCLjg6Ljg4fjg6vjgpLmr5TovIPkuK3igKYiKTthd2FpdCBzbGVlcCgwKTsKIGNvbnN0IHRyYWluPVJTLmZpbHRlcihyPT5yLmRhdGU8VEVTVCksdGVzdD1SUy5maWx0ZXIocj0+ci5kYXRlPj1URVNUKTsKIGNvbnN0IHJlcz17blRyYWluOnRyYWluLmxlbmd0aCxuVGVzdDp0ZXN0Lmxlbmd0aCxzdGFydDpTVEFSVCx0ZXN0U3RhcnQ6VEVTVH07CiBpZih0cmFpbi5sZW5ndGg8MTUwMHx8dGVzdC5sZW5ndGg8MzAwKXtidXN5KGZhbHNlKTtyZXR1cm57Li4ucmVzLGVycm9yOmDmpJzoqLzjgavkvb/jgYjjgovjg6zjg7zjgrnjgYzotrPjgorjgb7jgZvjgpPvvIjlrabnv5LlgbQke3RyYWluLmxlbmd0aH3jg7vmpJzoqLzlgbQke3Rlc3QubGVuZ3Rofe+8ieOAguaknOiovOOBrumWi+Wni+aXpeOCkuaXqeOCgeOCi+OBi+OAgeODh+ODvOOCv+OCkuWil+OChOOBl+OBpuOBj+OBoOOBleOBhOOAgmB9fQogLy8g5paw44Oi44OH44Or77ya5a2m57+S5YG044Gu44G/44Gn5L2c44KL44CC44CM6L+95Yqg44Gu5p2h5Lu277yI6aas5aC044O75p6g6aCG44O76Kq/5pWZ5bir44O76KGA57Wx77yJ44GC44KK44CN44Go44CM44Gq44GX44CN44GuMumAmuOCiuOCkuavlOOBueOCiwogY29uc3QgeT1bXSxYYj1bXSxYZT1bXTtmb3IoY29uc3QgciBvZiB0cmFpbilmb3IoY29uc3QgaCBvZiByLmgpe3kucHVzaChoLnkpO1hiLnB1c2goaC54KTtYZS5wdXNoKFsuLi5oLngsLi4uaC5lXSl9CiBjb25zdCBtb2RlbEI9Zml0TG9naXQoWGIseSw1KSxtb2RlbEU9Zml0TG9naXQoWGUseSw1KTsKIGNvbnN0IGZsYXQ9Zj0+e2NvbnN0IHA9W10seXk9W107Zm9yKGNvbnN0IHIgb2YgdGVzdCl7Y29uc3Qgdj1mKHIpO3IuaC5mb3JFYWNoKChoLGopPT57cC5wdXNoKHZbal0pO3l5LnB1c2goaC55KX0pfXJldHVybntwLHk6eXl9fTsKIGNvbnN0IHhCPWg9PmgueCx4RT1oPT5bLi4uaC54LC4uLmguZV07CiBjb25zdCBldmFsTT0obSx4Zik9Pntjb25zdCBkPWZsYXQocj0+bm9ybVN1bShyLmgubWFwKGg9PnByZWRMb2dpdChtLHhmKGgpKSksMykpO3JldHVybntkLG1ldDptZXRyaWNzT2YoZC5wLGQueSl9fTsKIGNvbnN0IEVCPWV2YWxNKG1vZGVsQix4QiksRUU9ZXZhbE0obW9kZWxFLHhFKTsKIGNvbnN0IHVzZUV4dD1FRS5tZXQubGw8PUVCLm1ldC5sbC0uMDAxOyAgIC8vIOi/veWKoOOBruadoeS7tuOBp+OAgeWvvuaVsOaQjeWkseOBjDAuMDAx5Lul5LiK6Imv44GP44Gq44Gj44Gf44Go44GN44Gg44GR5L2/44GGCiBsZXQgbW9kZWw9dXNlRXh0P21vZGVsRTptb2RlbEIseGY9dXNlRXh0P3hFOnhCLGROZXc9dXNlRXh0P0VFLmQ6RUIuZDsKIC8vIOWLvumFjeODluODvOOCueODhuOCo+ODs+OCsO+8iOacqOOBruepjeOBv+mHjeOBre+8ie+8muWtpue/kuWBtOOCkuaZguezu+WIl+OBp+OAgTg1Je+8iOacqOOCkuS9nOOCi++8ie+8jzE1Je+8iOaXqeacn+e1guS6huOBqOi8g+ato++8ieOBq+WIhuOBkeOCiwogbGV0IHVzZUdibT1mYWxzZTsKIHRyeXsKICBjb25zdCBjODU9TWF0aC5mbG9vcih0cmFpbi5sZW5ndGgqLjg1KSxmaXRSPXRyYWluLnNsaWNlKDAsYzg1KSxjYWxSPXRyYWluLnNsaWNlKGM4NSksc3RyaWRlPU1hdGgubWF4KDEsTWF0aC5jZWlsKGZpdFIubGVuZ3RoKjE0LzE1MDAwMCkpOwogIGNvbnN0IFhnPVtdLHlnPVtdO2ZpdFIuZm9yRWFjaCgocixyaSk9PntpZihyaSVzdHJpZGUpcmV0dXJuO2Zvcihjb25zdCBoIG9mIHIuaCl7WGcucHVzaCh4RShoKSk7eWcucHVzaChoLnkpfX0pOwogIGNvbnN0IFhjPVtdLHljPVtdO2Zvcihjb25zdCByIG9mIGNhbFIpZm9yKGNvbnN0IGggb2Ygci5oKXtYYy5wdXNoKHhFKGgpKTt5Yy5wdXNoKGgueSl9CiAgYnVzeSh0cnVlLCLli77phY3jg5bjg7zjgrnjg4bjgqPjg7PjgrDjgpLlrabnv5LkuK3igKYiKTsKICBjb25zdCBnbT1hd2FpdCBnYm1GaXQoWGcseWcse3JvdW5kczo5MCxkZXB0aDo0LGxyOi4wOSx2YWxYOlhjLHZhbFk6eWMscHJvZ3Jlc3M6YXN5bmMoYSxiMik9PntidXN5KHRydWUsYOWLvumFjeODluODvOOCueODhuOCo+ODs+OCsOOCkuWtpue/kuS4reKApiAke2F9LyR7YjJ9YCk7YXdhaXQgc2xlZXAoMCl9fSk7CiAgZ2JtQ2FsaWJyYXRlKGdtLFhjLHljKTsKICBjb25zdCBFRz1ldmFsTShnbSx4RSk7cmVzLm1HYm09RUcubWV0O3Jlcy5uR2JtVHJlZXM9Z20udHJlZXMubGVuZ3RoOwogIGlmKEVHLm1ldC5sbDw9TWF0aC5taW4oRUIubWV0LmxsLEVFLm1ldC5sbCktLjAwMSl7dXNlR2JtPXRydWU7bW9kZWw9Z207eGY9eEU7ZE5ldz1FRy5kfQogfWNhdGNoKGUpe3Jlcy5nYm1FcnJvcj1TdHJpbmcoZSYmZS5tZXNzYWdlfHxlKX0KIHJlcy51c2VHYm09dXNlR2JtOwogcmVzLm1CYXNlPUVCLm1ldDtyZXMubUV4dD1FRS5tZXQ7cmVzLnVzZUV4dD11c2VFeHQ7cmVzLmNvdj17Li4uY292LGdvaW5nU2hhcmU6Y292LnJhY2VzP2Nvdi5nb2luZ1JhY2VzL2Nvdi5yYWNlczowLHRyYWluZXJTaGFyZTpjb3YuaG9yc2VzP2Nvdi50cmFpbmVyL2Nvdi5ob3JzZXM6MCxzaXJlU2hhcmU6Y292LmhvcnNlcz9jb3Yuc2lyZS9jb3YuaG9yc2VzOjAscGVkSG9yc2VzOk9iamVjdC5rZXlzKFBFRCkubGVuZ3RofTsKIGNvbnN0IGRQUD1mbGF0KHI9Pm5vcm1TdW0oci5oLm1hcChoPT5sZ3QoaC5wUCkpLDMpKTsKIGNvbnN0IGRNaz1mbGF0KHI9Pm5vcm1TdW0oci5oLm1hcChoPT5sZ3QoaC5wcikpLDMpKTsKIHJlcy5tTmV3PW1ldHJpY3NPZihkTmV3LnAsZE5ldy55KTtyZXMubVBQPW1ldHJpY3NPZihkUFAucCxkUFAueSk7cmVzLm1Naz1tZXRyaWNzT2YoZE1rLnAsZE1rLnkpOwogLy8g54++6KGM44Gu44Kq44OD44K66L6844G/56K6546HKHBPKeOBr+OAgeOCquODg+OCuuOBpOOBjeOBruaIkOe4vuOBjOOBguOCi+acn+mWk+OBoOOBkeavlOOBueOCieOCjOOCiwogY29uc3Qgc3ViPXRlc3QuZmlsdGVyKHI9PnIuaC5ldmVyeShoPT5oLnBPIT1udWxsKSk7CiByZXMubk9kZHNUZXN0PXN1Yi5sZW5ndGg7CiBpZihzdWIubGVuZ3RoPj0xNTApewogIGNvbnN0IHBuPVtdLHBvPVtdLHl5PVtdO2Zvcihjb25zdCByIG9mIHN1Yil7Y29uc3Qgdj1ub3JtU3VtKHIuaC5tYXAoaD0+cHJlZExvZ2l0KG1vZGVsLHhmKGgpKSksMyk7ci5oLmZvckVhY2goKGgsaik9Pntwbi5wdXNoKHZbal0pO3BvLnB1c2goaC5wTyk7eXkucHVzaChoLnkpfSl9CiAgcmVzLm1OZXdPZGRzPW1ldHJpY3NPZihwbix5eSk7cmVzLm1PZGRzPW1ldHJpY3NPZihwbyx5eSk7CiB9CiAvLyDmjqHnlKjjga7liKTmlq0KIGNvbnN0IG09cmVzLm1OZXc7CiBsZXQgYWRvcHQ9bS5sbDxyZXMubVBQLmxsLS4wMDMmJm0ubGw8cmVzLm1Nay5sbC0uMDAzOwogaWYoYWRvcHQmJnJlcy5tT2RkcylhZG9wdD1yZXMubU5ld09kZHMubGw8PXJlcy5tT2Rkcy5sbC0uMDAwNTsKIHJlcy5hZG9wdD1hZG9wdDtyZXMudnNPZGRzPXJlcy5tT2Rkcz8i5q+U6LyD5riI44G/Ijoi5pyq5q+U6LyDIjsKIC8vIOS/oemgvOaAp++8muS6iOa4rOOBruWMuumWk+OBlOOBqOOBruWun+mam+OBrueahOS4reeOhwogcmVzLmJpbnM9cmVsaWFiaWxpdHlCaW5zKGROZXcucCxkTmV3LnksMTApOwogcmVzLnRlc3REYXlzPW5ldyBTZXQodGVzdC5tYXAocj0+ci5kYXRlKSkuc2l6ZTsKIHJlcy5ob2xlPWhvbGVFdmFsKG1vZGVsLHhmLHRyYWluLHRlc3QscGF5TWFwLHJlcy50ZXN0RGF5cyk7CiByZXMudGhyPVsuNSwuNywuOCwuODUsLjg4LC45LC45MiwuOTMsLjk1LC45N10ubWFwKHQ9PnRocmVzaG9sZFJvdyhkTmV3LnAsZE5ldy55LHQpKTsKIHJlcy5iaW5zUFA9cmVsaWFiaWxpdHlCaW5zKGRQUC5wLGRQUC55LDEwKTsKIC8vIOi2hemJhOadv++8neS6iOa4rDk1JeS7peS4iuOBrummrO+8iOS9lemgreOBp+OCgu+8ieOAguaknOiovOWBtOOBp+OAgeWun+mam+OBq+OBqeOCjOOBoOOBkeW9k+OBn+OBo+OBn+OBi+OCkuiomOmMsuOBmeOCiwogbGV0IGlyb249bnVsbDsKIHtjb25zdCByb3c9dGhyZXNob2xkUm93KGROZXcucCxkTmV3LnksLjk1KSxkYXlzPW5ldyBTZXQodGVzdC5tYXAocj0+ci5kYXRlKSkuc2l6ZTsKICBpZihyb3cubj4wKWlyb249e2N1dDouOTUscmF0ZTpyb3cucmF0ZSxsbzpyb3cubG8sbjpyb3cubixwZXJEYXk6ZGF5cz9yb3cubi9kYXlzOjAsbG93Tjpyb3cubjwxMDB9O30KIHJlcy5pcm9uPWlyb247CiByZXMubW9kZWw9YWRvcHQ/e3ZlcjoyLGtpbmQ6Im5ldyIsZXh0Oih1c2VFeHR8fHVzZUdibSksZ2JtOnVzZUdibSxtb2RlbCxpcm9uLGF0Om5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKSxuVHJhaW46dHJhaW4ubGVuZ3RoLG5UZXN0OnRlc3QubGVuZ3RoLHRlc3REYXlzOnJlcy50ZXN0RGF5cyx0ZXN0U3RhcnQ6VEVTVCxob2xlQ3V0czpyZXMuaG9sZS5jdXRzLGhvbGVTdGF0czp7dGFiOnJlcy5ob2xlLnRhYixyYW5rOnJlcy5ob2xlLnJhbmssYmFzZVJhdGU6cmVzLmhvbGUuYmFzZVJhdGV9LAogIG1OZXc6cmVzLm1OZXcsbVBQOnJlcy5tUFAsbU1rOnJlcy5tTWssbU9kZHM6cmVzLm1PZGRzfHxudWxsLG1OZXdPZGRzOnJlcy5tTmV3T2Rkc3x8bnVsbCx0aHI6cmVzLnRocn06bnVsbDsKIGJ1c3koZmFsc2UpO3JldHVybiByZXM7Cn0KCmZ1bmN0aW9uIHBsYWNlUmVwb3J0KHIpewogaWYoci5lcnJvcilyZXR1cm5gPHNwYW4gY2xhc3M9ImJhZCI+JHtlc2Moci5lcnJvcil9PC9zcGFuPmA7CiBjb25zdCBmPXg9PngudG9GaXhlZCg0KSxyb3c9KGwsbSk9PmA8dHI+PHRkPiR7bH08L3RkPjx0ZD4ke2YobS5sbCl9PC90ZD48dGQ+JHtmKG0uYnJpZXIpfTwvdGQ+PHRkPiR7bS5hdWMudG9GaXhlZCgzKX08L3RkPjx0ZD4keyhtLmVjZSoxMDApLnRvRml4ZWQoMSl9JTwvdGQ+PC90cj5gOwogbGV0IGg9YDxkaXYgY2xhc3M9InNtYWxsIj7lrabnv5LlgbQgJHtyLm5UcmFpbn3jg6zjg7zjgrnvvI/mpJzoqLzlgbQgJHtyLm5UZXN0feODrOODvOOCue+8iCR7ZXNjKHIudGVzdFN0YXJ0KX3ku6XpmY3vvJ3nj77ooYzjg6Ljg4fjg6vjgYzlrabnv5Ljgavkvb/jgaPjgabjgYTjgarjgYTmnJ/plpPvvInjgIIx6aCt44GU44Go44Gr44CMM+edgOS7peWGheOAjeOCkuW9k+OBpuOBn+aIkOe4vuOBp+OBme+8iDjpoK3ku6XkuIrjga7jg6zjg7zjgrnvvInjgII8L2Rpdj4KIDxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7norrnjofjga7jgoLjgajvvIjmpJzoqLzlgbTvvIk8L3RoPjx0aD7lr77mlbDmkI3lpLHihpM8L3RoPjx0aD7oqqTlt67ihpM8L3RoPjx0aD5BVUPihpE8L3RoPjx0aD7ovIPmraPoqqTlt67ihpM8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+CiAke3Jvdygi6YGO5Y675oiQ57i+44Oi44OH44Or44Gu44G/IixyLm1QUCl9JHtyb3coIuS6uuawl+mghuS9jeOBruWun+e4vuOBruOBvyIsci5tTWspfSR7cm93KCI8Yj7mlrDvvIjkuKHmlrnjgpLntYTjgb/lkIjjgo/jgZvvvIk8L2I+IixyLm1OZXcpfTwvdGJvZHk+PC90YWJsZT48L2Rpdj5gOwogaWYoci5tT2RkcyloKz1gPGRpdiBjbGFzcz0ic21hbGwiPuOCquODg+OCuuOBpOOBjeOBruaknOiovOODh+ODvOOCvyAke3Iubk9kZHNUZXN0feODrOODvOOCueOBp+OBruebtOaOpeavlOi8g++8muePvuihjO+8iOOCquODg+OCuui+vOOBv++8ieOBruWvvuaVsOaQjeWksSAke2Yoci5tT2Rkcy5sbCl9IO+8jyDmlrAgJHtmKHIubU5ld09kZHMubGwpfTwvZGl2PmA7CiBlbHNlIGgrPWA8ZGl2IGNsYXNzPSJzbWFsbCB3YXJuIj7jgqrjg4PjgrrjgaTjgY3jga7mpJzoqLzjg4fjg7zjgr/jgYzlsJHjgarjgYTjgZ/jgoHjgIHnj77ooYzjga7jgIzjgqrjg4Pjgrrovrzjgb/jga7norrnjofjgI3jgajjga7nm7TmjqXmr5TovIPjga/jgafjgY3jgabjgYTjgb7jgZvjgpPvvIjkurrmsJfpoIbkvY3jga/jgIHjgqrjg4Pjgrrlj5blvpflvozjgavmsbrjgb7jgovlgKTjgpLkvb/jgaPjgabjgYTjgb7jgZnvvInjgII8L2Rpdj5gOwogaCs9YDxkaXYgY2xhc3M9ImJhbm5lciAke3IuYWRvcHQ/Im9rIjoid24ifSI+PGI+57WQ5p6c77yaJHtyLmFkb3B0PyLmlrDjg6Ljg4fjg6vjgpLmjqHnlKjvvIjpgLHmnKvjga7kuojmg7Pjga7norrnjofjgavlj43mmKDvvIkiOiLnj77ooYzjga7jgb7jgb7vvIjmlrDjg6Ljg4fjg6vjga/mmI7norrjgavjga/oia/jgY/jgarjgonjgarjgYvjgaPjgZ/vvIkifTwvYj48YnI+PHNwYW4gY2xhc3M9InNtYWxsIj7mjqHnlKjmnaHku7bvvJrpgY7ljrvmiJDnuL7jg6Ljg4fjg6vjga7jgb/jg7vkurrmsJfpoIbkvY3jga7jgb/jga7kuKHmlrnjgojjgorjgIHlr77mlbDmkI3lpLHjgYwwLjAwM+S7peS4iuiJr+OBhOOBk+OBqOOAgiR7ci5tT2Rkcz8i44GV44KJ44Gr54++6KGM77yI44Kq44OD44K66L6844G/77yJ44KI44KK6Imv44GE44GT44Go44CCIjoiIn08L3NwYW4+PC9kaXY+YDsKIGgrPWV4dFJlcG9ydChyKTsKIGgrPWhvbGVSZXBvcnQocik7CiBoKz1gPGRpdiBjbGFzcz0ic21hbGwiPuS6iOa4rOOBruWMuumWk+OBlOOBqOOBrjxiPuWun+mam+OBrueahOS4reeOhzwvYj7vvIjmpJzoqLzlgbTjgILkuojmuKzjgajlrp/pmpvjgYzov5HjgYTjgbvjganmraPnorrvvIk8L2Rpdj48ZGl2IGNsYXNzPSJ3cmFwIj48dGFibGU+PHRoZWFkPjx0cj48dGg+5LqI5ris44Gu56+E5ZuyPC90aD48dGg+6aCt5pWwPC90aD48dGg+5LqI5ris44Gu5bmz5Z2HPC90aD48dGg+5a6f6ZqbPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PmA7CiBmb3IoY29uc3QgYiBvZiByLmJpbnMpaCs9YDx0cj48dGQ+JHtwY3QoYi5sbyl944CcJHtwY3QoYi5oaSl9PC90ZD48dGQ+JHtiLm59PC90ZD48dGQ+JHtwY3QoYi5tZWFuLDEpfTwvdGQ+PHRkPjxiPiR7cGN0KGIuYWN0LDEpfTwvYj48L3RkPjwvdHI+YDsKIGgrPWA8L3Rib2R5PjwvdGFibGU+PC9kaXY+PGRpdiBjbGFzcz0ic21hbGwiPumrmOOBhOS6iOa4rOOBruWun+e4vu+8iOaknOiovOWBtO+8iTwvZGl2PjxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7kuojmuKw8L3RoPjx0aD7poK3mlbA8L3RoPjx0aD4x5pel44GC44Gf44KKPC90aD48dGg+5a6f6Zqb44Gu55qE5Lit546HPC90aD48dGg+OTUl44Gu5bmFPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PmA7CiBmb3IoY29uc3QgdCBvZiByLnRociloKz1gPHRyPjx0ZD4ke3BjdCh0LnQpfeS7peS4ijwvdGQ+PHRkPiR7dC5ufTwvdGQ+PHRkPiR7ci50ZXN0RGF5cz8odC5uL3IudGVzdERheXMpLnRvRml4ZWQoMik6Ii0ifemgrTwvdGQ+PHRkPjxiPiR7cGN0KHQucmF0ZSwxKX08L2I+PC90ZD48dGQ+JHtwY3QodC5sbywxKX3jgJwke3BjdCh0LmhpLDEpfTwvdGQ+PC90cj5gOwogaCs9IjwvdGJvZHk+PC90YWJsZT48L2Rpdj4iOwogaWYoci5pcm9uKWgrPWA8ZGl2IGNsYXNzPSJzbWFsbCI+PGI+6LaF6YmE5p2/77yI5LqI5risOTUl5Lul5LiK44O76aCt5pWw44Gu5Yi26ZmQ44Gq44GX77yJ77yaPC9iPuaknOiovOWBtOOBp+OAgeWun+mam+OBqyR7cGN0KHIuaXJvbi5yYXRlLDEpfeOBjDPnnYDku6XlhoXvvIgke3IuaXJvbi5ufemgreOAgTk1JeOBruW5hSAke3BjdChyLmlyb24ubG8sMSl944CcJHtwY3Qoci5pcm9uLmhpLDEpfeOAgTHml6XjgYLjgZ/jgorntIQke3IuaXJvbi5wZXJEYXkudG9GaXhlZCgyKX3poK0ke3IuaXJvbi5sb3dOPyLjgILpoK3mlbDjgYzlsJHjgarjgoHjgafluYXjgYzluoPjgYQiOiIife+8ieOAgiR7ci5pcm9uLnJhdGU+PS45NT8iIjoiPHNwYW4gY2xhc3M9XCJ3YXJuXCI+OTUl44Gr44Gv5bGK44GE44Gm44GE44G+44Gb44KT44CCPC9zcGFuPiJ9PC9kaXY+YDsKIGVsc2UgaCs9JzxkaXYgY2xhc3M9InNtYWxsIHdhcm4iPuaknOiovOWBtOOBq+OAgeS6iOa4rDk1JeS7peS4iuOBrummrOOBr+OBhOOBvuOBm+OCk+OBp+OBl+OBn++8iOi2hemJhOadv+OBr+WHuuOBquOBhOOAgeOBvuOBn+OBr+WHuuOBpuOCguOBlOOBj+WwkeaVsOOBp+OBme+8ieOAgjwvZGl2Pic7CiByZXR1cm4gaDsKfQpmdW5jdGlvbiBleHRSZXBvcnQocil7CiBpZighci5tRXh0KXJldHVybiIiOwogY29uc3QgZj14PT54LnRvRml4ZWQoNCksY3Y9ci5jb3Z8fHt9OwogbGV0IGg9YDxoMz7ov73liqDjga7mnaHku7bvvIjppqzloLTnirbmhYvjg7vmnqDpoIbjg7voqr/mlZnluKvjg7vooYDntbHvvInjga7lirnmnpw8L2gzPjxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7norrnjofjga7jgoLjgajvvIjmpJzoqLzlgbTvvIk8L3RoPjx0aD7lr77mlbDmkI3lpLHihpM8L3RoPjx0aD5BVUPihpE8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+PHRyPjx0ZD7ov73liqDjga7mnaHku7bjgarjgZc8L3RkPjx0ZD4ke2Yoci5tQmFzZS5sbCl9PC90ZD48dGQ+JHtyLm1CYXNlLmF1Yy50b0ZpeGVkKDMpfTwvdGQ+PC90cj48dHI+PHRkPui/veWKoOOBruadoeS7tuOBguOCijwvdGQ+PHRkPiR7ZihyLm1FeHQubGwpfTwvdGQ+PHRkPiR7ci5tRXh0LmF1Yy50b0ZpeGVkKDMpfTwvdGQ+PC90cj4ke3IubUdibT9gPHRyPjx0ZD7ov73liqDjga7mnaHku7bjgYLjgorvvIvmnKjjga7nqY3jgb/ph43jga08L3RkPjx0ZD4ke2Yoci5tR2JtLmxsKX08L3RkPjx0ZD4ke3IubUdibS5hdWMudG9GaXhlZCgzKX08L3RkPjwvdHI+YDoiIn08L3Rib2R5PjwvdGFibGU+PC9kaXY+YDsKIGgrPXIubUdibT9gPGRpdiBjbGFzcz0ic21hbGwiPuacqOOBruepjeOBv+mHjeOBre+8iOWLvumFjeODluODvOOCueODhuOCo+ODs+OCsO+8ie+8miR7ci51c2VHYm0/IjxiPue1hOOBv+WQiOOCj+OBm+OBruWKueaenOOCkuaLvuOBiOOBpuOAgeaYjueiuuOBq+iJr+OBj+OBquOBo+OBn+OBn+OCgeaOoeeUqOOBl+OBvuOBl+OBn+OAgjwvYj4iOiLmmI7norrjgarmlLnlloTjgYzjgarjgYvjgaPjgZ/jgZ/jgoHjgIHmjqHnlKjjgZfjgabjgYTjgb7jgZvjgpPjgIIife+8iOacqCAke3IubkdibVRyZWVzfeacrO+8iTwvZGl2PmA6IiI7CiBoKz1gPGRpdiBjbGFzcz0iYmFubmVyICR7ci51c2VFeHQ/Im9rIjoid24ifSI+PGI+JHtyLnVzZUV4dD8i6L+95Yqg44Gu5p2h5Lu244KS5L2/44GG44Go5piO56K644Gr6Imv44GP44Gq44Gj44Gf44Gf44KB44CB5o6h55So44GX44G+44GX44Gf44CCIjoi6L+95Yqg44Gu5p2h5Lu244KS5Yqg44GI44Gm44KC44CB5piO56K644Gq5pS55ZaE77yI5a++5pWw5pCN5aSxMC4wMDHku6XkuIrvvInjga/jgarjgYvjgaPjgZ/jgZ/jgoHjgIHkvb/jgaPjgabjgYTjgb7jgZvjgpPjgIIifTwvYj48L2Rpdj5gOwogaCs9YDxkaXYgY2xhc3M9InNtYWxsIj7jg4fjg7zjgr/jga7lhYXotrPnjofvvIjlrabnv5Ljg7vmpJzoqLzlhajkvZPvvInvvJrppqzloLTnirbmhYvjgYzliIbjgYvjgovjg6zjg7zjgrkgJHtwY3QoY3YuZ29pbmdTaGFyZXx8MCwwKX3vvI/oqr/mlZnluKvjgYzliIbjgYvjgovppqwgJHtwY3QoY3YudHJhaW5lclNoYXJlfHwwLDApfe+8j+ihgOe1seOBjOWIhuOBi+OCi+mmrCAke3BjdChjdi5zaXJlU2hhcmV8fDAsMCl977yI6JOE56mN44GX44Gf6KGA57WxICR7Y3YucGVkSG9yc2VzfHwwfemgre+8ie+8j+WQjOOBmOODrOODvOOCueOBjENTVuOBqOWPluW+l+ODh+ODvOOCv+OBruS4oeaWueOBq+OBguOBo+OBnyAke0ZFX0RVUFN944Os44O844K544Gv44CB6YeN6KSH44KS6Zmk5aSW44GX44G+44GX44Gf44CCJHsoY3YuZ29pbmdTaGFyZXx8MCk8LjM/IummrOWgtOeKtuaFi+OBr+OAgeioreWumuOBruOAjOODqeODg+ODl+ODu+mAmumBjumghuS9jeOBruWPluOCiuebtOOBl+OAjeOBp+OAgemBjuWOu+OBruaIkOe4vuOCkuWPluOCiuebtOOBmeOBqOWil+OBiOOBvuOBmeOAgiI6IiJ9JHsoY3Yuc2lyZVNoYXJlfHwwKTwuMz8iIOihgOe1seOBr+OAgeavjumAseOBruOAjOS7iumAseacq+OBruODrOODvOOCueOCkuWPluW+l+OAjeOBp+WHuummrOihqOOBi+OCieWwkeOBl+OBmuOBpOiThOepjeOBleOCjOOBvuOBmeOAgiI6IiJ9PC9kaXY+YDsKIHJldHVybiBoOwp9CmZ1bmN0aW9uIGhvbGVSZXBvcnQocil7CiBjb25zdCBIPXIuaG9sZTtpZighSHx8IUgubkhvbGUpcmV0dXJuIiI7CiBjb25zdCByb2k9eD0+eC5yb2k9PW51bGw/Ii0iOnBjdCh4LnJvaSwwKTsKIGxldCBoPWA8aDM+56m06aas77yI5Lq65rCX44Gu5LiL5L2N77yJ44Gn44Gu5oiQ57i+77yI5qSc6Ki85YG077yJPC9oMz48ZGl2IGNsYXNzPSJzbWFsbCI+56m06aas77yd5Lq65rCX6aCG5L2N44GMIG1heCg1LCDpoK3mlbDjga40MCUp5Lul5LiL44Gu6aas44CC5qSc6Ki85YG044Gu56m06aasICR7SC5uSG9sZX3poK3jga7lubPlnYfnmoTkuK3njofjga8gJHtwY3QoSC5iYXNlUmF0ZSwxKX3jgIHmlrDjg6Ljg4fjg6vjga7kuojmuKzjga7orZjliKXlipvvvIhBVUPvvInjga8gJHtILmF1Yy50b0ZpeGVkKDMpfeOAguipleS+oeOBr+OAgeWtpue/kuWBtOOBrueptOmmrOOBruS6iOa4rOeiuueOh+OBruS4iuS9jTQl77ydU+OAgTEyJe+8nUHjgIEzMCXvvJ1C44CB44Gd44KM5Lul5aSW77ydQyDjgafljLrliIfjgorjgb7jgZfjgZ/vvIhT77ya5LqI5risJHtwY3QoSC5jdXRzLlMsMSl95Lul5LiK44CBQe+8miR7cGN0KEguY3V0cy5BLDEpfeS7peS4iuOAgULvvJoke3BjdChILmN1dHMuQiwxKX3ku6XkuIrvvInjgII8L2Rpdj4KIDxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7oqZXkvqE8L3RoPjx0aD7poK3mlbA8L3RoPjx0aD4x5pel44GC44Gf44KKPC90aD48dGg+5a6f6Zqb44Gu55qE5Lit546HPC90aD48dGg+OTUl44Gu5bmFPC90aD48dGg+6KSH5Yud5Zue5Y+O546HPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PmA7CiBmb3IoY29uc3QgZyBvZiBbIlMiLCJBIiwiQiIsIkMiXSl7Y29uc3QgeD1ILnRhYltnXTtoKz1gPHRyPjx0ZD48Yj4ke2d9PC9iPjwvdGQ+PHRkPiR7eC5ufTwvdGQ+PHRkPiR7eC5wZXJEYXkudG9GaXhlZCgxKX3poK08L3RkPjx0ZD48Yj4ke3BjdCh4LnJhdGUsMSl9PC9iPjwvdGQ+PHRkPiR7cGN0KHgubG8sMSl944CcJHtwY3QoeC5oaSwxKX08L3RkPjx0ZD4ke3JvaSh4KX08L3RkPjwvdHI+YH0KIGgrPWA8L3Rib2R5PjwvdGFibGU+PC9kaXY+PGRpdiBjbGFzcz0ic21hbGwiPuODrOODvOOCueOBlOOBqOOBq+OAgeeptOmmrOOBruS4reOBi+OCieS4iuS9jeOCkumBuOOCk+OBoOOBqOOBjeOBruaIkOe4vu+8iOeahOS4reeOh++8j+ikh+WLneWbnuWPjueOh++8ieOAguOAjOaWsOODouODh+ODq+OAjeOBjOOAgeS7luOBrumBuOOBs+aWueOCiOOCiumrmOOBhOOBi+OCkuimi+OBpuOBj+OBoOOBleOBhOOAgjwvZGl2PgogPGRpdiBjbGFzcz0id3JhcCI+PHRhYmxlPjx0aGVhZD48dHI+PHRoPumBuOOBs+aWuTwvdGg+PHRoPjHpoK3jgaDjgZE8L3RoPjx0aD7kuIrkvY0y6aCtPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PmA7CiBmb3IoY29uc3QgW2ssbF0gb2YgW1sibmV3Iiwi5paw44Oi44OH44Or44Gu56K6546H44GM6auY44GE6aCGIl0sWyJwUCIsIumBjuWOu+aIkOe4vuODouODh+ODq+OBruOBvyJdLFsibWt0Iiwi5Lq65rCX44GM6auY44GE6aCG77yI5biC5aC077yJIl1dKXtjb25zdCBhPUgucmFua1trXS50MSxiPUgucmFua1trXS50MjtoKz1gPHRyPjx0ZD4ke2x9PC90ZD48dGQ+JHtwY3QoYS5yYXRlLDEpfSDvvI8gJHtyb2koYSl9PC90ZD48dGQ+JHtwY3QoYi5yYXRlLDEpfSDvvI8gJHtyb2koYil9PC90ZD48L3RyPmB9CiBoKz1gPC90Ym9keT48L3RhYmxlPjwvZGl2PiR7SC50YWIuUy5wYj09PTA/JzxkaXYgY2xhc3M9InNtYWxsIHdhcm4iPuaJleaIu+ODh+ODvOOCv+OBjOWPluW+l+OBp+OBjeOBpuOBhOOBquOBhOOBn+OCgeOAgeWbnuWPjueOh+OBr+WHuuOBm+OBpuOBhOOBvuOBm+OCk++8iOOAjOmBjuWOu+ODrOODvOOCueOCkuWPluW+l+OAjeOBp+aJleaIu+OCguWPluW+l+OBleOCjOOBvuOBme+8ieOAgjwvZGl2Pic6JzxkaXYgY2xhc3M9InNtYWxsIj7lm57lj47njofjga/jgIExMDDlhobjgZrjgaTopIfli53jgpLosrfjgaPjgZ/loLTlkIjjgafjgZnjgIIxMDAl44KS6LaF44GI44KL6LK344GE5pa544Gv44CB44G+44Gg56K66KqN44Gn44GN44Gm44GE44G+44Gb44KT44CCPC9kaXY+J31gOwogcmV0dXJuIGg7Cn0KZnVuY3Rpb24gcGxhY2VTdGF0dXNMaW5lKCl7CiBjb25zdCBNPWdldFBsYWNlTW9kZWwoKTsKIGlmKCFNKXJldHVybic8ZGl2IGNsYXNzPSJzbWFsbCI+5aW96LWw546H77ya5qiZ5rqW44Oi44OH44Or44Gu5pWw5a2X44Gn44GZ44CC44CM5qSc6Ki844CN44K/44OW44Gn44CB6Ieq5YiG44Gu44OH44O844K/44Gn44Gu5qSc6Ki844O75YaN5qCh5q2j44GM44Gn44GN44G+44GZ44CCPC9kaXY+JzsKIHJldHVybmA8ZGl2IGNsYXNzPSJzbWFsbCI+5aW96LWw546H77yaPGI+5YaN5qCh5q2j44GX44Gf5paw44Oi44OH44OrPC9iPuOBp+ihqOekuuS4re+8iOaknOiovOaXpSAke2VzYyhNLmF0KX3vvI/mpJzoqLwgJHtNLm5UZXN0feODrOODvOOCueOAgeWun+mam+OBrueahOS4reeOh+OBq+WQiOOCj+OBm+OBpuOBguOCiuOBvuOBme+8ieOAgjwvZGl2PmA7Cn0KCi8qID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQogKiDjg6Ljg4fjg6vjga7nirbmhYvjga7opovjgYjjgovljJbjgajjgIHmk43kvZzjga7jgb7jgajjgoEKICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpsZXQgREFUQV9MQVNUPSIiOwphc3luYyBmdW5jdGlvbiByZWZyZXNoRGF0YUxhc3QoKXt0cnl7Y29uc3QgZnM9YXdhaXQgaWRiQWxsKCk7bGV0IG09IiI7Zm9yKGNvbnN0IGYgb2YgZnMpaWYoZi5saXZlJiYoZi5yb3dzfHxbXSkubGVuZ3RoJiZmLmRhdGU+bSltPWYuZGF0ZTtEQVRBX0xBU1Q9bX1jYXRjaChlKXt9fQpjb25zdCBkYXlzQmV0d2Vlbj0oYSxiKT0+TWF0aC5yb3VuZCgobmV3IERhdGUoYisiVDAwOjAwOjAwWiIpLW5ldyBEYXRlKGErIlQwMDowMDowMFoiKSkvODY0ZTUpOwpjb25zdCBLSU5EX05BTUU9e29sZDoi5qiZ5rqW44Oi44OH44Or44Gu44G+44G+IixuZXc6IuWGjeagoeato+OBl+OBn+aWsOODouODh+ODqyIsYmxlbmQ6Iuaomea6luOBqOaWsOODouODh+ODq+OBruW5s+WdhyJ9OwovKiDku4rkvb/jgaPjgabjgYTjgovjg6Ljg4fjg6vjgajjgIHlho3mpJzoqLzjga7nm67lronvvIjmpJzoqLzjgYvjgokzNeaXpeS7peS4iuOAgeOBvuOBn+OBr+aknOiovOW+jOOBq+aIkOe4vuOBjDE05pel5YiG5Lul5LiK5aKX44GI44Gf44KJ5o+Q5qGI77yJICovCmZ1bmN0aW9uIG1vZGVsU3RhdHVzSHRtbCgpewogY29uc3QgdG9kYXk9anN0VG9kYXkoKSxQTT1nZXRQbGFjZU1vZGVsKCksVU09Z2V0VXBzZXRNb2RlbCgpLEc9Z2V0R2F0ZSgpOwogY29uc3Qgcm93PShuYW1lLHN0YXRlLGRldGFpbCxhZHZpY2UpPT5gPHRyPjx0ZD48Yj4ke25hbWV9PC9iPjwvdGQ+PHRkPiR7c3RhdGV9PC90ZD48dGQgY2xhc3M9InNtYWxsIj4ke2RldGFpbH0ke2FkdmljZT9gPGJyPjxzcGFuIGNsYXNzPSJ3YXJuIj4ke2FkdmljZX08L3NwYW4+YDoiIn08L3RkPjwvdHI+YDsKIGNvbnN0IHN0YWxlPShhdCk9PntpZighYXQpcmV0dXJuIiI7Y29uc3QgZD1kYXlzQmV0d2VlbihhdCx0b2RheSksZ2FwPURBVEFfTEFTVD9kYXlzQmV0d2VlbihhdCxEQVRBX0xBU1QpOjA7cmV0dXJuKGQ+PTM1fHxnYXA+PTE0KT9g5qSc6Ki844GL44KJJHtkfeaXpe+8iOOBneOBruW+jOOBruaIkOe4viDntIQke01hdGgubWF4KDAsZ2FwKX3ml6XliIbvvInjgILlho3mpJzoqLzjgpLjgYrjgZnjgZnjgoHjgZfjgb7jgZnjgIJgOiIifTsKIGNvbnN0IHJvd3M9W107CiByb3dzLnB1c2gocm93KCLlpb3otbDnjociLFBNP2Dlho3moKHmraPmuIjjgb8ke1BNLmV4dD8i77yI6L+95Yqg44Gu5p2h5Lu244GC44KK77yJIjoiIn1gOiLmqJnmupYiLFBNP2DmpJzoqLzml6UgJHtlc2MoUE0uYXQpfe+8j+aknOiovCAke1BNLm5UZXN0feODrOODvOOCue+8j+WvvuaVsOaQjeWksSAke1BNLm1QUD9QTS5tUFAubGwudG9GaXhlZCg0KToiLSJ977yI6YGO5Y675oiQ57i+44Gu44G/77yJ4oaSICR7UE0ubU5ldz9QTS5tTmV3LmxsLnRvRml4ZWQoNCk6Ii0ife+8iOaWsO+8iWA6IuOAjOaknOiovOOAjeOCv+ODluOBruOAjOWlvei1sOeOh+OCkuaknOiovOODu+WGjeagoeato+OAjeOBp+OAgeWun+mam+OBrueahOS4reeOh+OBq+WQiOOCj+OBm+OCieOCjOOBvuOBmeOAgiIsUE0/c3RhbGUoUE0uYXQpOiIiKSk7CiByb3dzLnB1c2gocm93KCLms6LkubHluqYiLFVNP2Ake0tJTkRfTkFNRVtVTS5raW5kXXx8VU0ua2luZH0ke1VNLnNpbT8i77yI5biC5aC06L6844G/77yJIjoiIn0ke1VNLnBhY2U/Iu+8iOODmuODvOOCuei+vOOBv++8iSI6IiJ9YDoi5qiZ5rqWIixVTT9g5qSc6Ki85pelICR7ZXNjKFVNLmF0KX3vvI/mpJzoqLwgJHtVTS5uVGVzdH3jg6zjg7zjgrnvvI/lr77mlbDmkI3lpLEgJHtVTS5tMD9VTS5tMC5sbC50b0ZpeGVkKDQpOiItIn3vvIjmqJnmupbvvInihpIgJHtVTS5raW5kPT09Im9sZCI/KFVNLm0wP1VNLm0wLmxsLnRvRml4ZWQoNCk6Ii0iKTooVU0ubU4/VU0ubU4ubGwudG9GaXhlZCg0KToiLSIpfWA6IuOAjOaknOiovOOAjeOCv+ODluOBruOAjOazouS5seW6puOCkuaknOiovOODu+WGjeagoeato+OAjeOBp+OAgeWun+mam+OBruazouS5seeOh+OBq+WQiOOCj+OBm+OCieOCjOOBvuOBmeOAgiIsVU0/c3RhbGUoVU0uYXQpOiIiKSk7CiBjb25zdCBvaz1HJiZHLml0ZW1zLmZpbHRlcih4PT54Lmxvdz49MSYmeC5iZXRzPj0zMDApOwogcm93cy5wdXNoKHJvdygi5Zue5Y+O546HIixHPyhvayYmb2subGVuZ3RoPyIxMDAl6LaF44Gu6LK344GE5pa544GC44KKIjoiMTAwJei2heOBr+acqueiuuiqjSIpOiLmnKrmpJzoqLwiLEc/YOacgOe1guaknOiovCAke2VzYyhHLmF0KX0ke29rJiZvay5sZW5ndGg/Iu+8miIrb2subWFwKHg9PmVzYyh4LmxhYmVsKSkuam9pbigi44CBIik6IiJ9YDoi44CM5qSc6Ki844KS5a6f6KGM44CN44Gn44CB6LK344GE5pa544GU44Go44Gu6KSH5Yud5Zue5Y+O546H44KS56K66KqN44Gn44GN44G+44GZ44CCIixHP3N0YWxlKEcuYXQpOiIiKSk7CiBjb25zdCBnYXA9REFUQV9MQVNUP2RheXNCZXR3ZWVuKERBVEFfTEFTVCx0b2RheSk6bnVsbDsKIHJvd3MucHVzaChyb3coIuODh+ODvOOCvyIsREFUQV9MQVNUP2DmiJDnuL7jga7mnIDntYLml6UgJHtlc2MoREFUQV9MQVNUKX1gOiLmnKrlj5blvpciLGDok4TnqY3jgZfjgZ/ooYDntbEgJHtPYmplY3Qua2V5cyhQRUQpLmxlbmd0aH3poK1gLGdhcCE9bnVsbCYmZ2FwPjEwP2DmnIDmlrDjga7miJDnuL7jgYwke2dhcH3ml6XliIblhaXjgaPjgabjgYTjgb7jgZvjgpPjgILjgIzikaEg6YGO5Y6744Os44O844K544KS5Y+W5b6X44GZ44KL44CN44KS5oq844GX44Gm44GP44Gg44GV44GE44CCYDoiIikpOwogcmV0dXJuYDx0YWJsZT48dGhlYWQ+PHRyPjx0aD7poIXnm648L3RoPjx0aD7nirbmhYs8L3RoPjx0aD7oqbPntLA8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+JHtyb3dzLmpvaW4oIiIpfTwvdGJvZHk+PC90YWJsZT5gOwp9CmZ1bmN0aW9uIHJlbmRlck1vZGVsU3RhdHVzKCl7Y29uc3QgZWw9JCgibXN0YXQiKTtpZihlbCllbC5pbm5lckhUTUw9bW9kZWxTdGF0dXNIdG1sKCl9CgovKiDikaMg44Gc44KT44G244GK44G+44GL44Gb77ya6YGO5Y6744Os44O844K544Gu5pu05pawIOKGkiDku4rpgLHmnKvjga7lj5blvpfjgajkuojmg7Mg4oaSIOODkOODg+OCr+OCouODg+ODlyAqLwphc3luYyBmdW5jdGlvbiBhbGxJbk9uZSgpewogY29uc3QgbXNnPXQ9PnskKCJhbGxTdGF0dXMiKS50ZXh0Q29udGVudD10fSx0MD1EYXRlLm5vdygpOwogJCgiYWxsR28iKS5kaXNhYmxlZD10cnVlOwogdHJ5ewogIFNTVE9QPWZhbHNlO21zZygiMS8zIOmBjuWOu+ODrOODvOOCueOCkuabtOaWsOS4reKApu+8iOKRoe+8iSIpO2F3YWl0IFByb21pc2UucmVzb2x2ZSgkKCJzeW5jR28iKS5vbmNsaWNrKCkpOwogIGlmKFNTVE9QKXttc2coIuKRoeOBjOWBnOatouOBleOCjOOBn+OBn+OCgeOAgeS4reaWreOBl+OBvuOBl+OBn+OAgiIpO3JldHVybn0KICBtc2coIjEuNS8zIOmBjuWOu+OBruaIkOe4vuOCkuWPluOCiuebtOOBl+S4reKApu+8iOmmrOWgtOeKtuaFi+ODu+mAmumBjumghuS9jeODu+iqv+aVmeW4q+OCkui2s+OBmeOAguavjuWbnuOAgeaWsOOBl+OBhOaXpeOBi+OCiTEy5pel44G244KT77yJIik7dHJ5e2F3YWl0IGxhcFJlZmV0Y2gobnVsbCx7bGltaXQ6MTJ9KX1jYXRjaChlKXt9CiAgaWYoU1NUT1Ape21zZygi5Y+W44KK55u044GX44GM5YGc5q2i44GV44KM44Gf44Gf44KB44CB5Lit5pat44GX44G+44GX44Gf44CCIik7cmV0dXJufQogIG1zZygiMi8zIOS7iumAseacq+OBruODrOODvOOCueOCkuWPluW+l+OBl+OBpuS6iOaDs+S4reKApu+8iOKRoO+8iSIpO2F3YWl0IHdlZWtlbmRHbygpOwogIGxldCBia05vdGU9IiI7CiAgaWYoQksucGFzcyYmQksucGFzcy5sZW5ndGg+PTgpe21zZygiMy8zIOODkOODg+OCr+OCouODg+ODl+S4reKApu+8iOKRou+8iSIpO2F3YWl0IHJ1bkJhY2t1cChmYWxzZSl9CiAgZWxzZSBia05vdGU9IuODkOODg+OCr+OCouODg+ODl+OBr+OAgeODkeOCueODleODrOODvOOCuuOBjOacquioreWumuOBruOBn+OCgeihjOOBo+OBpuOBhOOBvuOBm+OCk++8iOioreWumuOCv+ODluOBp+ioreWumuOBp+OBjeOBvuOBme+8ieOAgiI7CiAgYXdhaXQgcmVmcmVzaERhdGFMYXN0KCk7cmVuZGVyTW9kZWxTdGF0dXMoKTsKICBjb25zdCBzPU1hdGgucm91bmQoKERhdGUubm93KCktdDApLzEwMDApOwogIG1zZyhg5a6M5LqG77yIJHtNYXRoLmZsb29yKHMvNjApfeWIhiR7cyU2MH3np5LvvInjgIIke2JrTm90ZX1gKTsKIH1jYXRjaChlKXttc2coIuOCqOODqeODvO+8miIrKGUubWVzc2FnZXx8ZSkpfQogZmluYWxseXskKCJhbGxHbyIpLmRpc2FibGVkPWZhbHNlfQp9Ci8qIOaknOiovOOCkuOBvuOBqOOCgeOBpuWun+ihjO+8muWlvei1sOeOhyDihpIg5rOi5Lmx5bqmIOKGkiDlm57lj47njofvvIjlhbHmnInjgq3jg6Pjg4Pjgrfjg6Xjgacy44Gk55uu5Lul6ZmN44Gv6YCf44GE77yJICovCmFzeW5jIGZ1bmN0aW9uIGFsbEZpdCgpewogY29uc3QgbXNnPXQ9PnskKCJhbGxGaXRTdGF0dXMiKS50ZXh0Q29udGVudD10fTsKICQoImFsbEZpdCIpLmRpc2FibGVkPXRydWU7CiB0cnl7CiAgbXNnKCIxLzMg5aW96LWw546H44KS5qSc6Ki844O75YaN5qCh5q2j5Lit4oCmIik7YXdhaXQgUHJvbWlzZS5yZXNvbHZlKCQoInBsUnVuIikub25jbGljaygpKTsKICBtc2coIjIvMyDms6LkubHluqbjgpLmpJzoqLzjg7vlho3moKHmraPkuK3igKYiKTthd2FpdCBQcm9taXNlLnJlc29sdmUoJCgidXBSdW4iKS5vbmNsaWNrKCkpOwogIG1zZygiMy8zIOWbnuWPjueOh+OCkuaknOiovOS4reKApiIpO2F3YWl0IFByb21pc2UucmVzb2x2ZSgkKCJidFJ1biIpLm9uY2xpY2soKSk7CiAgYXdhaXQgcmVmcmVzaERhdGFMYXN0KCk7cmVuZGVyTW9kZWxTdGF0dXMoKTttc2coIuWujOS6huOBl+OBvuOBl+OBn+OAguS4i+OBruWQhOe1kOaenOOCkueiuuiqjeOBl+OBpuOBj+OBoOOBleOBhOOAgiIpOwogfWNhdGNoKGUpe21zZygi44Ko44Op44O877yaIisoZS5tZXNzYWdlfHxlKSl9CiBmaW5hbGx5eyQoImFsbEZpdCIpLmRpc2FibGVkPWZhbHNlfQp9CgovKiDlho3moKHmraPjga7ntZDmnpzvvIhsb2NhbFN0b3JhZ2XvvInjgpLjgIHjg5Djg4Pjgq/jgqLjg4Pjg5flr77osaHjga7kv53lrZjpoJjln5/vvIjjg6Hjgr/vvInjgavjgoLlhpnjgZfjgabjgYrjgY/jgILjg5bjg6njgqbjgrbjga7jg4fjg7zjgr/jgpLmtojjgZfjgabjgoLjgIHjg5Djg4Pjgq/jgqLjg4Pjg5fjgYvjgonmiLvjgZvjgosgKi8KYXN5bmMgZnVuY3Rpb24gbW9kZWxzVG9NZXRhKGRlcHMpewogY29uc3QgRD1PYmplY3QuYXNzaWduKHttZXRhUHV0fSxkZXBzfHx7fSk7CiB0cnl7YXdhaXQgRC5tZXRhUHV0KCJtb2RlbHMiLHtwbDpsb2NhbFN0b3JhZ2UuZ2V0SXRlbShQTEtFWSksdXA6bG9jYWxTdG9yYWdlLmdldEl0ZW0oVVBLRVkpLGdhdGU6bG9jYWxTdG9yYWdlLmdldEl0ZW0oR0FURV9LRVkpfSl9Y2F0Y2goZSl7fQp9CmFzeW5jIGZ1bmN0aW9uIG1vZGVsc0Zyb21NZXRhKGRlcHMpewogY29uc3QgRD1PYmplY3QuYXNzaWduKHttZXRhR2V0fSxkZXBzfHx7fSk7CiB0cnl7Y29uc3QgbT1hd2FpdCBELm1ldGFHZXQoIm1vZGVscyIpO2lmKCFtKXJldHVybiAwO2xldCBuPTA7CiAgZm9yKGNvbnN0IFtrLGtleV0gb2YgW1sicGwiLFBMS0VZXSxbInVwIixVUEtFWV0sWyJnYXRlIixHQVRFX0tFWV1dKWlmKG1ba10mJiFsb2NhbFN0b3JhZ2UuZ2V0SXRlbShrZXkpKXtsb2NhbFN0b3JhZ2Uuc2V0SXRlbShrZXksbVtrXSk7bisrfQogIHJldHVybiBufWNhdGNoKGUpe3JldHVybiAwfQp9CgoKLyogLS0tLS0tLS0tLSDkv53lrZjjg4fjg7zjgr/jga7nirbms4EgLS0tLS0tLS0tLSAqLwphc3luYyBmdW5jdGlvbiBzaG93U3RhdGUoKXsKIHRyeXtjb25zdCBmcz1hd2FpdCBpZGJBbGwoKSxwcz1hd2FpdCBwYXlBbGwoKTsKICBjb25zdCBiYXNlPWZzLmZpbHRlcihmPT4hZi5saXZlKSxsaXZlPWZzLmZpbHRlcihmPT5mLmxpdmUmJihmLnJvd3N8fFtdKS5sZW5ndGgpOwogIGlmKCFmcy5sZW5ndGgmJiFwcy5sZW5ndGgpeyQoImRhdGFTdGF0dXMiKS5pbm5lckhUTUw9JzxzcGFuIGNsYXNzPSJ3YXJuIj7pgY7ljrvjg4fjg7zjgr/jga/mnKrlj5blvpfjgafjgZnjgILjgIzikaEg6YGO5Y6744Os44O844K544KS5Y+W5b6X44GZ44KL44CN44KS5oq844GZ44GL44CB6Kit5a6a44GL44KJ44OQ44OD44Kv44Ki44OD44OX44KS5b6p5YWD44GX44Gm44GP44Gg44GV44GE44CCPC9zcGFuPic7cmV0dXJufQogIGNvbnN0IGxkPWxpdmUubWFwKGY9PmYuZGF0ZSkuc29ydCgpLG5SYWNlcz1saXZlLnJlZHVjZSgocyxmKT0+cytuZXcgU2V0KGYucm93cy5tYXAocj0+ci5yYWNlSWQpKS5zaXplLDApOwogIGxldCBuQWxsPTAsblRyPTA7Zm9yKGNvbnN0IGYgb2YgbGl2ZSlmb3IoY29uc3QgciBvZiBmLnJvd3Mpe25BbGwrKztpZihyLnRyYWluZXIpblRyKyt9CiAgbGV0IGg9IiI7CiAgaWYobGl2ZS5sZW5ndGgpaCs9YDxzcGFuIGNsYXNzPSJnb29kIj7lj5blvpfmuIjjgb/jga7miJDnuL7vvJoke2xpdmUubGVuZ3RofeaXpe+8jyR7blJhY2VzLnRvTG9jYWxlU3RyaW5nKCl944Os44O844K577yIJHtsZFswXX3jgJwke2xkW2xkLmxlbmd0aC0xXX3vvIk8L3NwYW4+YDsKICBpZihiYXNlLmxlbmd0aCl7Y29uc3QgeXM9Wy4uLm5ldyBTZXQoYmFzZS5tYXAoZj0+Zi55ZWFyKSldLnNvcnQoKTtoKz0oaD8iXG4iOiIiKStgPHNwYW4gY2xhc3M9Imdvb2QiPuODkOODg+OCr+OCouODg+ODl0NTVu+8miR7YmFzZS5sZW5ndGh944OV44Kh44Kk44Or77yIJHt5c1swXXx8Ii0ifeOAnCR7eXNbeXMubGVuZ3RoLTFdfHwiLSJ95bm077yJPC9zcGFuPmB9CiAgY29uc3QgcHI9cHMucmVkdWNlKChzLHApPT5zKyhwLnJhY2VzfHxbXSkubGVuZ3RoLDApOwogIGgrPShoPyJcbiI6IiIpKyhwcy5sZW5ndGg/YDxzcGFuIGNsYXNzPSJnb29kIj7miZXmiLvvvJoke3BzLmxlbmd0aH3ml6XvvI8ke3ByLnRvTG9jYWxlU3RyaW5nKCl944Os44O844K5PC9zcGFuPmA6JzxzcGFuIGNsYXNzPSJ3YXJuIj7miZXmiLvvvJrmnKrlj5blvpc8L3NwYW4+Jyk7CiAgaWYobkFsbCloKz1gXG7oqr/mlZnluKvjgaTjgY3jga7miJDnuL7vvJoke01hdGgucm91bmQoblRyL25BbGwqMTAwKX0lJHtuVHI9PT0wPyLvvIjjgZPjgozjgYvjgonlj5blvpfjgZnjgovmiJDnuL7jgavlhaXjgorjgb7jgZnvvIkiOiIifWA7CiAgJCgiZGF0YVN0YXR1cyIpLmlubmVySFRNTD1oOwogfWNhdGNoKGUpeyQoImRhdGFTdGF0dXMiKS5pbm5lckhUTUw9YDxzcGFuIGNsYXNzPSJ3YXJuIj7norroqo3jgqjjg6njg7zvvJoke2VzYyhlLm1lc3NhZ2UpfTwvc3Bhbj5gfQp9CgovKiAtLS0tLS0tLS0tIOWPluW+l+OBl+OBn+ihjCDihpIg5YaF6YOo44Gu6KGM77yI6Kq/5pWZ5bir44O744Kw44Os44O844OJ5LuY44GN77yJIC0tLS0tLS0tLS0gKi8KZnVuY3Rpb24gbGl2ZVJvdyh4KXtjb25zdCBmPXBhcnNlRmxvYXQoU3RyaW5nKHguZmluaXNoPz8iIikucmVwbGFjZSgvW15cZC5dL2csIiIpKTsKIHJldHVybntyYWNlSWQ6U3RyaW5nKHgucmFjZUlkfHwiIiksZGF0ZTpVRS5wYXJzZURhdGUoeC5kYXRlKSxuYW1lOlN0cmluZyh4LmhvcnNlfHwiIikudHJpbSgpLGhvcnNlOlVFLm5uKHguaG9yc2UpLGpvY2tleTpVRS5qbm4oeC5qb2NrZXkpLAogIGZpbmlzaDpOdW1iZXIuaXNGaW5pdGUoZikmJmY+MD9mOm51bGwsZGlzdDpOdW1iZXIoeC5kaXN0YW5jZSl8fDAsc3VyZjpVRS5zdXJmQ29kZSh4LnN1cmZhY2UpLGFnZTpOdW1iZXIoeC5hZ2UpfHxudWxsLG51bTpOdW1iZXIoeC5udW1iZXIpfHxudWxsLAogIHBvcDpOdW1iZXIoeC5wb3ApPjA/TnVtYmVyKHgucG9wKTpudWxsLG9kZHM6bnVsbCxqbmFtZTpTdHJpbmcoeC5qb2NrZXl8fCIiKS50cmltKCksdHJhaW5lcjpVRS5jbGVhblRyKHgudHJhaW5lciksCiAgcmFjZU5hbWU6U3RyaW5nKHgucmFjZU5hbWV8fCIiKSxnYzpnb2luZ0NhdChnb2luZ0NvZGUoeC5nb2luZykpLHZlbnVlOnZlbnVlRnJvbUlkKHgucmFjZUlkKSwKICBsdmw6KHgudmVudWVDb2RlJiYhL14oMFsxLTldfDEwKSQvLnRlc3QoU3RyaW5nKHgudmVudWVDb2RlKSkpPy0xOihVRS5sZXZlbE9mTGFiZWwoeC5jbHMpfHxVRS5sZXZlbE9mUHJpemUoeC5wcml6ZSkpLAogIGdyZDpVRS5ncmFkZVRpZXIoKHguY2xzfHwiIikrIiAiKyh4LmdyYWRlfHwiIikseC5wcml6ZSxmYWxzZSksCiAgY29ybmVyOkFycmF5LmlzQXJyYXkoeC5jb3JuZXIpJiZ4LmNvcm5lci5sZW5ndGg/eC5jb3JuZXI6bnVsbCxsYXA6QXJyYXkuaXNBcnJheSh4LmxhcCkmJngubGFwLmxlbmd0aD94LmxhcDpudWxsfX0KCi8qIOWvvuixoeaXpeOCiOOCiuWJjeOBruWxpeattOOBoOOBkeOBp+OCueODiOOCouOCkuS9nOOCi++8iOmojuaJi+ODu+iqv+aVmeW4q+OBruaIkOe4vuOCguWQjOaZguOBq+mbhuioiO+8iSAqLwphc3luYyBmdW5jdGlvbiBidWlsZFN0b3JlKHRhcmdldCl7CiBpZihTVE9SRSYmU1RPUkVfS0VZPT09dGFyZ2V0KXJldHVybiBTVE9SRTsKIGNvbnN0IGZzPWZpbGVPcmRlcihhd2FpdCBpZGJBbGwoKSk7aWYoIWZzLmxlbmd0aCl0aHJvdyBuZXcgRXJyb3IoIumBjuWOu+ODh+ODvOOCv+OBjOacqueZu+mMsuOBp+OBmeOAguWFiOOBq+OAjOKRoSDpgY7ljrvjg6zjg7zjgrnjgpLlj5blvpfjgZnjgovjgI3jgpLmirzjgZnjgYvjgIHoqK3lrprjgafjg5Djg4Pjgq/jgqLjg4Pjg5fjgpLlvqnlhYPjgZfjgabjgY/jgaDjgZXjgYTjgIIiKTsKIGNvbnN0IHN0PW5ldyBVRS5TdG9yZSgpO3N0LnRyPW5ldyBNYXAoKTtsZXQgdXNlZD0wO2NvbnN0IEFHPW5ldyBNYXAoKSxkcmF3PW5ldyBEcmF3UHJpKCksc2lyZT1uZXcgU2lyZVByaSgpOwogY29uc3QgdGFrZT1yPT57aWYoIXIuZGF0ZXx8ci5kYXRlPj10YXJnZXR8fCFyLmhvcnNlKXJldHVybjthZ2dBZGQoQUcscik7c3QuYWRkKHIpO3VzZWQrKztiYWJhQWRkKHN0LHIpO2V4QWRkKHN0LHIpO2lmKHIuZGF0ZT4oc3QubGFzdERhdGV8fCIiKSlzdC5sYXN0RGF0ZT1yLmRhdGU7CiAgY29uc3QgdDM9ci5maW5pc2ghPW51bGwmJnIuZmluaXNoPD0zPzE6MDsKICBpZihyLnRyYWluZXImJnIuZmluaXNoIT1udWxsKXtsZXQgdD1zdC50ci5nZXQoci50cmFpbmVyKTtpZighdClzdC50ci5zZXQoci50cmFpbmVyLHQ9e246MCx0MzowfSk7dC5uKys7dC50Mys9dDN9CiAgaWYoci5maW5pc2ghPW51bGwmJnIuTil7Y29uc3Qgdj1yLnZlbnVlfHx2ZW51ZUZyb21JZChyLnJhY2VJZCk7ZHJhdy5hZGQodixyLnN1cmYsci5kaXN0LHIubnVtLHIuTix0Myk7c2lyZS5hZGQoUEVEW3IuaG9yc2VdLHIuc3VyZixyLmRpc3QsdDMsci5OKX19OwogY29uc3QgZGQ9bmV3IFJhY2VEZWR1cGUoKTsKIGNvbnN0IHByZXA9cm93cz0+e3Jvd3M9cm93cy5maWx0ZXIocj0+IWRkLnNraXAocikpO2NvbnN0IGNudD17fTtmb3IoY29uc3QgciBvZiByb3dzKWlmKHIuZmluaXNoIT1udWxsKWNudFtyLnJhY2VJZF09KGNudFtyLnJhY2VJZF18fDApKzE7Zm9yKGNvbnN0IHIgb2Ygcm93cyl7ci5OPWNudFtyLnJhY2VJZF18fDA7ci5jZj1jb3JuZXJGcmFjKHIuY29ybmVyLHIuTik7dGFrZShyKX19OwogZm9yKGxldCBpPTA7aTxmcy5sZW5ndGg7aSsrKXsKICBidXN5KHRydWUsYOmBjuWOu+ODh+ODvOOCv+OCkumbhuioiOS4reKApiAke2krMX0vJHtmcy5sZW5ndGh9XG7vvIgke3RhcmdldH3jgojjgorliY3jga7jgb/kvb/nlKjvvIlgKTsKICBpZihmc1tpXS5saXZlKXByZXAoKGZzW2ldLnJvd3N8fFtdKS5tYXAobGl2ZVJvdykpOwogIGVsc2UgcHJlcChVRS5jc3ZSb3dzKGZzW2ldLmNzdikubWFwKFVFLnRvUm93KSk7CiAgYXdhaXQgc2xlZXAoMCk7CiB9CiBjb25zdCBwcmk9bmV3IFVwUHJpKCkscHA9bmV3IFBvcFByaSgpO2Zvcihjb25zdCBhIG9mIEFHLnZhbHVlcygpKXtwcmkuYWRkKGFnZ0luZm8oYSkpO2lmKGEuTj49NiYmYS5wZi5sZW5ndGg9PT1hLk4mJiFhLmp1bXApcHAuYWRkKGEucGYsYS5OKX1zdC51cD1wcmk7c3QucHA9cHA7c3QuZHJhdz1kcmF3O3N0LnNpcmU9c2lyZTtzdC5kdXBSYWNlcz1kZC5kdXBzLnNpemU7CiBidXN5KGZhbHNlKTtTVE9SRT1zdDtTVE9SRV9LRVk9dGFyZ2V0O3N0LmNvdW50PXVzZWQ7cmV0dXJuIHN0Owp9CgovKiDlh7rppqzooajjga4x44Os44O844K5IOKGkiDop6PmnpDnlKjjga7jg6zjg7zjgrkgKi8KZnVuY3Rpb24gbWtSYWNlKGMsZCl7CiBjb25zdCBocz1jLmhvcnNlc3x8Yy5ydW5uZXJzfHxbXTsKIGNvbnN0IGd0PShjLmNsYXNzTmFtZXx8IiIpKyIgIisoYy5ncmFkZXx8IiIpKyIgIisoYy5yYWNlTmFtZXx8IiIpOwogY29uc3QgZ3JkPVVFLmdyYWRlVGllcihndCxjLnByaXplLHRydWUpOwogcmV0dXJue2RhdGU6ZCxzdXJmOlVFLnN1cmZDb2RlKGMuc3VyZmFjZSksZGlzdDpOdW1iZXIoYy5kaXN0YW5jZSl8fDAsCiAgbHZsOlVFLmxldmVsT2ZMYWJlbChjLmNsYXNzTmFtZSl8fFVFLmxldmVsT2ZMYWJlbChjLnJhY2VOYW1lKXx8KGdyZD49MT81OjApLGdyZCwKICBydW5uZXJzOmhzLm1hcCgoaCxpKT0+e2NvbnN0IG5hbWU9aC5ob3JzZU5hbWV8fGguaG9yc2V8fGgubmFtZXx8IiI7CiAgIHJldHVybntuYW1lLGhvcnNlOlVFLm5uKG5hbWUpLGpvY2tleTpVRS5qbm4oaC5qb2NrZXl8fCIiKSxqbmFtZTpTdHJpbmcoaC5qb2NrZXl8fCIiKS50cmltKCksdHJhaW5lcjpVRS5jbGVhblRyKGgudHJhaW5lcnx8IiIpLGFnZTpoLmFnZXx8bnVsbCxudW06aC5ob3JzZU51bWJlcnx8aC5udW1iZXJ8fGkrMX19KQogICAuc29ydCgoeCx5KT0+KHgubnVtfHwwKS0oeS5udW18fDApKX07Cn0KCi8qID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQogKiDku4rpgLHmnKvjga7lj5blvpcKICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpjb25zdCBXSz17ZGF0ZXM6W10sY2FyZHM6e30sb2Rkczp7fSxvZGRzTm90ZXM6e30sZGlhZzpbXSxjYWxjOnt9LGF0OiIiLHN0b3JlSW5mbzpudWxsfTsKY29uc3QgcmtleT0oZCxjKT0+YCR7ZH18JHtTdHJpbmcoYy52ZW51ZUNvZGV8fCIiKS5wYWRTdGFydCgyLCIwIil9LSR7TnVtYmVyKGMucmFjZU51bWJlcil8fDB9YDsKY29uc3Qgd2tNc2c9dD0+eyQoIndrU3RhdHVzIikudGV4dENvbnRlbnQ9dH07CmNvbnN0IGJhc2VVcmw9KCk9PiQoInd1cmwiKS52YWx1ZS5yZXBsYWNlKC9cLyQvLCIiKTsKZnVuY3Rpb24gbmV4dFdlZWtlbmQodG9kYXkpe2NvbnN0IG91dD1bXTtjb25zdCB0PW5ldyBEYXRlKHRvZGF5KyJUMDA6MDA6MDBaIikuZ2V0VGltZSgpOwogZm9yKGxldCBpPTA7aTw4JiZvdXQubGVuZ3RoPDI7aSsrKXtjb25zdCBkPW5ldyBEYXRlKHQraSo4NjRlNSksdz1kLmdldFVUQ0RheSgpO2lmKHc9PT02fHx3PT09MClvdXQucHVzaChkLnRvSVNPU3RyaW5nKCkuc2xpY2UoMCwxMCkpfXJldHVybiBvdXR9Cgphc3luYyBmdW5jdGlvbiBmZXRjaENhcmRzKGJhc2UsZCx2ZW51ZUNvZGUpewogY29uc3QgcT12ZW51ZUNvZGU/YCZ2ZW51ZT0ke2VuY29kZVVSSUNvbXBvbmVudCh2ZW51ZUNvZGUpfWA6IiI7bGV0IGVycj0iIjsKIGZvcihsZXQgdD0wO3Q8Mzt0KyspewogIHRyeXtjb25zdCByPWF3YWl0IGZldGNoKGAke2Jhc2V9L3JhY2UtY2FyZHM/ZGF0ZT0ke2VuY29kZVVSSUNvbXBvbmVudChkKX0ke3F9YCk7CiAgIGlmKCFyLm9rKXtsZXQgbT0iIjt0cnl7bT0oYXdhaXQgci5qc29uKCkpLmVycm9yfHwiIn1jYXRjaHt9dGhyb3cgbmV3IEVycm9yKGBIVFRQICR7ci5zdGF0dXN9ICR7bX1gLnRyaW0oKSl9CiAgIGNvbnN0IHg9YXdhaXQgci5qc29uKCk7cmV0dXJue3JhY2VzOkFycmF5LmlzQXJyYXkoeCk/eDooeC5yYWNlc3x8W10pfX0KICBjYXRjaChlKXtlcnI9ZS5tZXNzYWdlO2F3YWl0IHNsZWVwKDEyMDAqKHQrMSkpfQogfQogdGhyb3cgbmV3IEVycm9yKGVycnx8IuWPluW+l+OBp+OBjeOBvuOBm+OCkyIpOwp9CgovKiAx6ZaL5YKs5aC044G244KT44Gu5Ye66aas6KGo44CC5qyg44GR44O75aSx5pWX44GM44GC44KM44Gw44CB6Ieq5YuV44GnMeWbnuOBoOOBkeOChOOCiuebtOOBmSAqLwphc3luYyBmdW5jdGlvbiBsb2FkVmVudWVJbnRvKGJhc2UsZCx2LGlzUmV0cnkpewogY29uc3QgY29kZT1TdHJpbmcodi52ZW51ZUNvZGUpOwogV0suY2FyZHNbZF09KFdLLmNhcmRzW2RdfHxbXSkuZmlsdGVyKGM9PlN0cmluZyhjLnZlbnVlQ29kZSkhPT1jb2RlKTsKIFdLLmRpYWc9V0suZGlhZy5maWx0ZXIoeD0+ISh4LmQ9PT1kJiZ4LmNvZGU9PT1jb2RlKSk7CiB0cnl7CiAgY29uc3Qge3JhY2VzfT1hd2FpdCBmZXRjaENhcmRzKGJhc2UsZCxjb2RlKTsKICBjb25zdCBvaz1yYWNlcy5maWx0ZXIoYT0+KGEuaG9yc2VzfHxhLnJ1bm5lcnN8fFtdKS5sZW5ndGgpLGJhZD1yYWNlcy5sZW5ndGgtb2subGVuZ3RoOwogIFdLLmNhcmRzW2RdLnB1c2goLi4ub2spOwogIGNvbnN0IGlzc3Vlcz1vay5maWx0ZXIoYz0+Yy5xdWFsaXR5JiYhYy5xdWFsaXR5Lm9rKS5tYXAoYz0+YCR7Yy5yYWNlTnVtYmVyfVLvvJoke2MucXVhbGl0eS5pc3N1ZXMuam9pbigi44O7Iil9YCk7CiAgV0suZGlhZy5wdXNoKHtkLGNvZGUsbmFtZTp2LnZlbnVlTmFtZXx8VkVOVUVbY29kZV18fGNvZGUscmFjZXM6cmFjZXMubGVuZ3RoLG9rOm9rLmxlbmd0aCxiYWQsaXNzdWVzLGVycjohcmFjZXMubGVuZ3RoPyLjg6zjg7zjgrnjgYzopovjgaTjgYvjgorjgb7jgZvjgpMiOiIifSk7CiAgaWYoKGJhZD4wfHxvay5sZW5ndGg8OCkmJiFpc1JldHJ5KXthd2FpdCBzbGVlcCg4MDApO3JldHVybiBsb2FkVmVudWVJbnRvKGJhc2UsZCx2LHRydWUpfQogfWNhdGNoKGUpewogIFdLLmRpYWcucHVzaCh7ZCxjb2RlLG5hbWU6di52ZW51ZU5hbWV8fFZFTlVFW2NvZGVdfHxjb2RlLHJhY2VzOjAsb2s6MCxiYWQ6MCxpc3N1ZXM6W10sZXJyOmUubWVzc2FnZX0pOwogIGlmKCFpc1JldHJ5KXthd2FpdCBzbGVlcCgxMjAwKTtyZXR1cm4gbG9hZFZlbnVlSW50byhiYXNlLGQsdix0cnVlKX0KIH0KfQoKLyog44Kq44OD44K677yI5Y2Y5Yud77yL6KSH5Yud77yJ44CC5Ye66aas6KGo44Gu44Oq44Oz44Kv44GL44KJ55u05o6lIOKGkiDlj5bjgozjgarjgYvjgaPjgZ/jg6zjg7zjgrnjga/jgIHml6Xku5jjg7vplovlgqzloLTjga7jg6Hjg4vjg6Xjg7zntYznlLHjgafoo5zjgYYgKi8KYXN5bmMgZnVuY3Rpb24gZmV0Y2hPZGRzRGF0ZShiYXNlLGQpewogY29uc3QgY2FyZHM9V0suY2FyZHNbZF18fFtdLG5vdGVzPVtdO1dLLm9kZHNOb3Rlcz1XSy5vZGRzTm90ZXN8fHt9O1dLLm9kZHNXaHk9V0sub2Rkc1doeXx8e307CiBpZighY2FyZHMubGVuZ3RoKXtXSy5vZGRzTm90ZXNbZF09bm90ZXM7cmV0dXJue246MCxub3Rlc319CiBjb25zdCBuYW1lPXI9PmAke3IudmVudWVOYW1lfHxWRU5VRVtTdHJpbmcoci52ZW51ZUNvZGV8fCIiKS5wYWRTdGFydCgyLCIwIildfHwiIn0ke3IucmFjZU51bWJlcn1SYDsKIGNvbnN0IHB1dD0ocixpdCk9PntXSy5vZGRzW3JrZXkoZCxyKV09e3RhbjppdC5vZGRzfHx7fSxwbGFjZTppdC5wbGFjZXx8e30sYXQ6RGF0ZS5ub3coKX07ZGVsZXRlIFdLLm9kZHNXaHlbcmtleShkLHIpXX07CiBjb25zdCB3aHk9KHIsdCk9PntXSy5vZGRzV2h5W3JrZXkoZCxyKV09dH07CiAvLyDlh7rppqzooajjga7jg6rjg7Pjgq/jgYzjgIHliKXjga7jg6zjg7zjgrnjgajph43opIfjgZfjgabjgYTjgovvvIjliKXjga7jg6zjg7zjgrnjga7jg6rjg7Pjgq/jgpLmi77jgaPjgabjgYTjgovvvInjgoLjga7jga/jgIHkvb/jgo/jgarjgYQKIGNvbnN0IGNudD1uZXcgTWFwKCk7Zm9yKGNvbnN0IHIgb2YgY2FyZHMpaWYoci5vZGRzQ25hbWUpY250LnNldChyLm9kZHNDbmFtZSwoY250LmdldChyLm9kZHNDbmFtZSl8fDApKzEpOwogY29uc3QgZHVwPWNhcmRzLmZpbHRlcihyPT5yLm9kZHNDbmFtZSYmY250LmdldChyLm9kZHNDbmFtZSk+MSk7CiBpZihkdXAubGVuZ3RoKW5vdGVzLnB1c2goYOWHuummrOihqOOBruODquODs+OCr+OBjOS7luOBruODrOODvOOCueOBqOmHjeikh++8miR7ZHVwLm1hcChuYW1lKS5qb2luKCLjgIEiKX3vvIjkvb/jgo/jgZrjgIHjg6Hjg4vjg6Xjg7zntYznlLHjgaflj5bjgorjgb7jgZnvvIlgKTsKIGNvbnN0IHdpdGhMaW5rPWNhcmRzLmZpbHRlcihyPT5yLm9kZHNDbmFtZSYmY250LmdldChyLm9kZHNDbmFtZSk9PT0xKSxieUM9bmV3IE1hcCh3aXRoTGluay5tYXAocj0+W3Iub2Rkc0NuYW1lLHJdKSk7CiBjb25zdCBjaHVua3M9W107Zm9yKGxldCBpPTA7aTx3aXRoTGluay5sZW5ndGg7aSs9MyljaHVua3MucHVzaCh3aXRoTGluay5zbGljZShpLGkrMykubWFwKHI9PnIub2Rkc0NuYW1lKSk7CiBsZXQgY2k9MCxmYWlsTj0wO2NvbnN0IHJlYXNvbnM9e307CiBjb25zdCB3b3JrZXI9YXN5bmMoKT0+e3doaWxlKGNpPGNodW5rcy5sZW5ndGgpe2NvbnN0IGs9Y2krKzsKICB0cnl7Y29uc3QgeD1hd2FpdCBmZXRjaEpTT04oYCR7YmFzZX0vanJhLW9kZHM/Y25hbWVzPSR7Y2h1bmtzW2tdLm1hcChlbmNvZGVVUklDb21wb25lbnQpLmpvaW4oIiwiKX1gLFsxNTAwXSk7CiAgIGZvcihjb25zdCBpdCBvZiAoeC5pdGVtc3x8W10pKXtjb25zdCByPWJ5Qy5nZXQoaXQuY25hbWUpO2lmKHIpcHV0KHIsaXQpfQogICBmb3IoY29uc3QgZiBvZiAoeC5mYWlsZWR8fFtdKSl7ZmFpbE4rKztjb25zdCBtPVN0cmluZyhmLnJlYXNvbnx8IiIpLnNsaWNlKDAsNzApO3JlYXNvbnNbbV09KHJlYXNvbnNbbV18fDApKzE7Y29uc3Qgcj1ieUMuZ2V0KGYuY25hbWUpO2lmKHIpd2h5KHIsYOWHuummrOihqOOBruODquODs+OCr+OBp+WPluW+l+WkseaVl++8miR7bX1gKX0KICB9Y2F0Y2goZSl7ZmFpbE4rPWNodW5rc1trXS5sZW5ndGg7Y29uc3QgbT1TdHJpbmcoZS5tZXNzYWdlfHxlKS5zbGljZSgwLDcwKTtyZWFzb25zW21dPShyZWFzb25zW21dfHwwKSsxO2Zvcihjb25zdCBjIG9mIGNodW5rc1trXSl7Y29uc3Qgcj1ieUMuZ2V0KGMpO2lmKHIpd2h5KHIsYOWHuummrOihqOOBruODquODs+OCr+OBp+WPluW+l+OCqOODqeODvO+8miR7bX1gKX19fX07CiBhd2FpdCBQcm9taXNlLmFsbChbd29ya2VyKCksd29ya2VyKCldKTsKIGNvbnN0IGRpcmVjdD1jYXJkcy5maWx0ZXIocj0+V0sub2Rkc1tya2V5KGQscildKS5sZW5ndGg7CiBub3Rlcy5wdXNoKGDlh7rppqzooajjga7jg6rjg7Pjgq/jgYvjgonnm7TmjqXvvJoke2RpcmVjdH0vJHtjYXJkcy5sZW5ndGh944Os44O844K577yI44Oq44Oz44Kv44GC44KKICR7d2l0aExpbmsubGVuZ3RofeOAgeWkseaVlyAke2ZhaWxOfe+8iWApOwogZm9yKGNvbnN0IFttLGNdIG9mIE9iamVjdC5lbnRyaWVzKHJlYXNvbnMpKW5vdGVzLnB1c2goYOOAgOWkseaVl+OBrueQhueUse+8miR7bX3vvIgke2N977yJYCk7CiAvLyDjg6Hjg4vjg6Xjg7zvvIjjgqrjg4PjgrrnlLvpnaLvvInntYznlLHvvJrjg6rjg7Pjgq/jgaDjgZHjgpLou73jgY/oqr/jgbnjgabjgIHlsJHjgZfjgZrjgaTlj5bjgosKIGNvbnN0IGxpbmtPZj1uZXcgTWFwKCk7CiBjb25zdCBtaXNzaW5nPWNhcmRzLmZpbHRlcihyPT4hV0sub2Rkc1tya2V5KGQscildKTsKIGlmKG1pc3NpbmcubGVuZ3RoKXsKICBmb3IoY29uc3QgdiBvZiBbLi4ubmV3IFNldChtaXNzaW5nLm1hcChyPT5TdHJpbmcoci52ZW51ZUNvZGV8fCIiKS5wYWRTdGFydCgyLCIwIikpKV0uZmlsdGVyKEJvb2xlYW4pKXsKICAgY29uc3QgbmVlZD1uZXcgU2V0KG1pc3NpbmcuZmlsdGVyKHI9PlN0cmluZyhyLnZlbnVlQ29kZXx8IiIpLnBhZFN0YXJ0KDIsIjAiKT09PXYpLm1hcChyPT5OdW1iZXIoci5yYWNlTnVtYmVyKSkpOwogICB0cnl7CiAgICBjb25zdCBMPWF3YWl0IGZldGNoSlNPTihgJHtiYXNlfS9qcmEtb2Rkcy1saW5rcz9kYXRlPSR7ZH0mdmVudWU9JHt2fWAsWzE1MDBdKTsKICAgIGNvbnN0IGFsbD1MLmxpbmtzfHxbXSxsaW5rcz1hbGwuZmlsdGVyKHg9Pm5lZWQuaGFzKHgucmFjZU5vKSk7CiAgICBub3Rlcy5wdXNoKGDjg6Hjg4vjg6Xjg7zntYznlLEgJHtWRU5VRVt2XXx8dn3vvJrjgqrjg4PjgrrnlLvpnaLjgYzjgYLjgovjg6zjg7zjgrkgJHthbGwubWFwKHg9PngucmFjZU5vKS5qb2luKCIsIil8fCLjgarjgZcife+8iOacquWPluW+lyR7bmVlZC5zaXplfeODrOODvOOCueOBruOBhuOBoSR7bGlua3MubGVuZ3RofeODrOODvOOCue+8iWApOwogICAgaWYoIWFsbC5sZW5ndGgpbm90ZXMucHVzaChg44CA55m65aOy5YmN44Gu5Y+v6IO95oCn44GM44GC44KK44G+44GZ44CC6Ki65pat77yaJHtKU09OLnN0cmluZ2lmeSgoTC5kaWFnfHxbXSkubWFwKHg9Pih7czp4LnN0ZXAsbGVuOnguaHRtbExlbmd0aCxuOnguY25hbWVzLGs6eC5raW5kcyxtOngubWVudXMsZTp4LmVycm9yfSkpKS5zbGljZSgwLDM2MCl9YCk7CiAgICBmb3IoY29uc3QgeCBvZiBhbGwpbGlua09mLnNldChgJHtkfXwke3Z9LSR7eC5yYWNlTm99YCx4LmNuYW1lKTsKICAgIGNvbnN0IGJ5Tj1uZXcgTWFwKGxpbmtzLm1hcCh4PT5beC5jbmFtZSx4LnJhY2VOb10pKTsKICAgIGZvcihsZXQgaT0wO2k8bGlua3MubGVuZ3RoO2krPTMpewogICAgIGNvbnN0IGNoPWxpbmtzLnNsaWNlKGksaSszKS5tYXAoeD0+eC5jbmFtZSk7CiAgICAgdHJ5ewogICAgICBjb25zdCB4PWF3YWl0IGZldGNoSlNPTihgJHtiYXNlfS9qcmEtb2Rkcz9jbmFtZXM9JHtjaC5tYXAoZW5jb2RlVVJJQ29tcG9uZW50KS5qb2luKCIsIil9YCxbMTUwMF0pOwogICAgICBmb3IoY29uc3QgaXQgb2YgKHguaXRlbXN8fFtdKSl7Y29uc3Qgbm89YnlOLmdldChpdC5jbmFtZSk7aWYobm8pV0sub2Rkc1tgJHtkfXwke3Z9LSR7bm99YF09e3RhbjppdC5vZGRzfHx7fSxwbGFjZTppdC5wbGFjZXx8e30sYXQ6RGF0ZS5ub3coKX19CiAgICAgIGZvcihjb25zdCBmIG9mICh4LmZhaWxlZHx8W10pKW5vdGVzLnB1c2goYOOAgOiqreOBv+WPluOCjOOBquOBi+OBo+OBn++8miR7VkVOVUVbdl18fHZ9JHtieU4uZ2V0KGYuY25hbWUpfVLvvIgke1N0cmluZyhmLnJlYXNvbnx8IiIpLnNsaWNlKDAsNzApfe+8iWApOwogICAgIH1jYXRjaChlKXtub3Rlcy5wdXNoKGDjgIDlj5blvpfjgqjjg6njg7wgJHtWRU5VRVt2XXx8dn3vvJoke1N0cmluZyhlLm1lc3NhZ2V8fGUpLnNsaWNlKDAsNzApfWApfQogICAgfQogICB9Y2F0Y2goZSl7bm90ZXMucHVzaChg44Oh44OL44Ol44O857WM55SxICR7VkVOVUVbdl18fHZ977ya5aSx5pWX77yIJHtTdHJpbmcoZS5tZXNzYWdlfHxlKS5zbGljZSgwLDEwMCl977yJYCl9CiAgfQogfQogLy8g44Gd44KM44Gn44KC5Y+W44KM44Gq44GE44Os44O844K544Gv44CBMeODrOODvOOCueOBmuOBpO+8iOacgOWkpzPlm57jgIHplpPpmpTjgpLjgYLjgZHjgabvvInlj5bjgornm7TjgZnvvJrmt7fpm5Hjg7vkuIDmmYLnmoTjgarlpLHmlZfjgoTjgIHjgb7jgajjgoHjgablj5bjgovjgajlpLHmlZfjgZnjgovjg6zjg7zjgrnjgpLnorrlrp/jgavmi77jgYYKIGNvbnN0IGxlZnQ9Y2FyZHMuZmlsdGVyKHI9PiFXSy5vZGRzW3JrZXkoZCxyKV0pOwogZm9yKGNvbnN0IHIgb2YgbGVmdCl7CiAgY29uc3Qga2V5PXJrZXkoZCxyKSxjbj1saW5rT2YuZ2V0KGtleSl8fChyLm9kZHNDbmFtZSYmY250LmdldChyLm9kZHNDbmFtZSk9PT0xP3Iub2Rkc0NuYW1lOiIiKTsKICBpZighY24pe3doeShyLGAke1dLLm9kZHNXaHlba2V5XT9XSy5vZGRzV2h5W2tleV0rIu+8jyI6IiJ944Kq44OD44K655S76Z2i44Gr44CB44GT44Gu44Os44O844K544Gu44Oq44Oz44Kv44GM44GC44KK44G+44Gb44KT77yI55m65aOy5YmN44Gu5Y+v6IO95oCn77yJYCk7Y29udGludWV9CiAgbGV0IGxhc3Q9IiI7CiAgZm9yKGxldCB0PTA7dDwzJiYhV0sub2Rkc1trZXldO3QrKyl7CiAgIHRyeXsKICAgIGlmKHQpYXdhaXQgc2xlZXAoNzAwKnQpOwogICAgY29uc3QgeD1hd2FpdCBmZXRjaEpTT04oYCR7YmFzZX0vanJhLW9kZHM/Y25hbWVzPSR7ZW5jb2RlVVJJQ29tcG9uZW50KGNuKX1gLFsxNTAwXSk7CiAgICBjb25zdCBpdD0oeC5pdGVtc3x8W10pWzBdOwogICAgaWYoaXQpcHV0KHIsaXQpO2Vsc2UgbGFzdD0oKHguZmFpbGVkfHxbXSlbMF18fHt9KS5yZWFzb258fCLoqq3jgb/lj5bjgozjgb7jgZvjgpMiOwogICB9Y2F0Y2goZSl7bGFzdD1TdHJpbmcoZS5tZXNzYWdlfHxlKX0KICB9CiAgaWYoIVdLLm9kZHNba2V5XSl3aHkocixg44Oq44Oz44Kv44Gv44GC44KK44G+44GZ44GM5Y+W5b6X44Gn44GN44G+44Gb44KT77yaJHtTdHJpbmcobGFzdCkuc2xpY2UoMCw5MCl9YCk7CiAgZWxzZSBub3Rlcy5wdXNoKGDlgIvliKXjga7lj5bjgornm7TjgZfjgaflj5blvpfjgafjgY3jgb7jgZfjgZ/vvJoke25hbWUocil9YCk7CiB9CiBjb25zdCBzdGlsbD1jYXJkcy5maWx0ZXIocj0+IVdLLm9kZHNbcmtleShkLHIpXSk7CiBpZihzdGlsbC5sZW5ndGgpewogIG5vdGVzLnB1c2goYOOCquODg+OCuuacquWPluW+lyAke3N0aWxsLmxlbmd0aH3jg6zjg7zjgrnvvJpgKTsKICBmb3IoY29uc3QgciBvZiBzdGlsbClub3Rlcy5wdXNoKGDjgIAke25hbWUocil977yaJHtXSy5vZGRzV2h5W3JrZXkoZCxyKV18fCLnkIbnlLHkuI3mmI7vvIjnmbrlo7LliY3jgIHjgb7jgZ/jga/oqq3jgb/lj5bjgozjgabjgYTjgb7jgZvjgpPvvIkifWApOwogfQogV0sub2Rkc05vdGVzW2RdPW5vdGVzOwogcmV0dXJue246Y2FyZHMuZmlsdGVyKHI9PldLLm9kZHNbcmtleShkLHIpXSkubGVuZ3RoLG5vdGVzfTsKfQoKbGV0IE9ERFNfVElNRVI9bnVsbCxPRERTX1RSSUVTPTA7CmZ1bmN0aW9uIG9kZHNNaXNzaW5nKCl7bGV0IG09MCx0PTA7Zm9yKGNvbnN0IGQgb2YgV0suZGF0ZXMpZm9yKGNvbnN0IGMgb2YgV0suY2FyZHNbZF18fFtdKXt0Kys7aWYoIVdLLm9kZHNbcmtleShkLGMpXSltKyt9cmV0dXJue20sdH19Ci8qIOOCquODg+OCuuOBruacquWPluW+l+OBjOaui+OBo+OBpuOBhOOBpuOAgeW9k+aXpeOBruacneOAnOWkleaWueOBquOCieOAgTXliIbjgZTjgajjgavoh6rli5Xjgaflj5bjgornm7TjgZnvvIhKUkHjga/pgJrluLjjga7jg6zjg7zjgrnjgpLlvZPml6XmnJ3jgavnmbrlo7Lplovlp4vjgZnjgovjgZ/jgoHvvIkgKi8KZnVuY3Rpb24gc2NoZWR1bGVPZGRzUmV0cnkoKXsKIGlmKE9ERFNfVElNRVIpe2NsZWFyVGltZW91dChPRERTX1RJTUVSKTtPRERTX1RJTUVSPW51bGx9CiBjb25zdCB7bX09b2Rkc01pc3NpbmcoKSxoPW5ldyBEYXRlKERhdGUubm93KCkrOSozNjAwZTMpLmdldFVUQ0hvdXJzKCk7CiBpZighbXx8T0REU19UUklFUz49MzZ8fGg8Nnx8aD49MTd8fCFXSy5kYXRlcy5pbmNsdWRlcyhqc3RUb2RheSgpKSlyZXR1cm4gZmFsc2U7CiBPRERTX1RSSUVTKys7T0REU19USU1FUj1zZXRUaW1lb3V0KCgpPT57T0REU19USU1FUj1udWxsO2lmKCEkKCJ3a0dvIikuZGlzYWJsZWQpb2Rkc09ubHkoKX0sNSo2MGUzKTtyZXR1cm4gdHJ1ZTsKfQpjb25zdCBvZGRzSGludD0oKT0+e2NvbnN0IHttfT1vZGRzTWlzc2luZygpO2lmKCFtKXJldHVybiIiO2NvbnN0IHNjaD1zY2hlZHVsZU9kZHNSZXRyeSgpO3JldHVybmBcbuacquWPluW+lyAke21944Os44O844K577ya55m65aOy5YmN44Gu5Y+v6IO95oCn44GM44GC44KK44G+44GZ77yISlJB44Gv6YCa5bi444Gu44Os44O844K544Gu44Kq44OD44K644KS5b2T5pel5pyd44Gr55m65aOy6ZaL5aeL77yJ44CCJHtzY2g/IjXliIbjgZTjgajjgavoh6rli5Xjgaflj5bjgornm7TjgZfjgb7jgZnjgIIiOiLnmbrlo7Lplovlp4vlvozjgavjgIzjgqrjg4PjgrrjgaDjgZHmm7TmlrDjgI3jgpLmirzjgZfjgabjgY/jgaDjgZXjgYTjgIIifWB9Owphc3luYyBmdW5jdGlvbiB3ZWVrZW5kR28oKXtPRERTX1RSSUVTPTA7CiBjb25zdCBiYXNlPWJhc2VVcmwoKTskKCJ3a0dvIikuZGlzYWJsZWQ9dHJ1ZTskKCJ3a09kZHMiKS5kaXNhYmxlZD10cnVlOwogV0suZGF0ZXM9W107V0suY2FyZHM9e307V0sub2Rkcz17fTtXSy5kaWFnPVtdO1dLLmNhbGM9e307CiB0cnl7CiAgd2tNc2coIumWi+WCrOaXpeOCkueiuuiqjeS4reKApiIpOwogIGNvbnN0IHRvZGF5PWpzdFRvZGF5KCk7bGV0IGRhdGVzPVtdOwogIHRyeXtjb25zdCB4PWF3YWl0IGZldGNoSlNPTihgJHtiYXNlfS9yYWNlLWNhcmRzP2RhdGU9JHt0b2RheX0mbGlzdD0xYCxbMTUwMF0pO2RhdGVzPSh4LmF2YWlsYWJsZURhdGVzfHxbXSkuZmlsdGVyKGQ9PmQ+PXRvZGF5KX1jYXRjaChlKXt9CiAgaWYoIWRhdGVzLmxlbmd0aClkYXRlcz1uZXh0V2Vla2VuZCh0b2RheSk7CiAgZGF0ZXM9Wy4uLm5ldyBTZXQoZGF0ZXMpXS5zb3J0KCkuc2xpY2UoMCwzKTsKICBmb3IoY29uc3QgZCBvZiBkYXRlcyl7CiAgIHdrTXNnKGAke2R9IOmWi+WCrOWgtOOCkueiuuiqjeS4reKApmApOwogICBsZXQgdmVudWVzPVtdOwogICB0cnl7dmVudWVzPShhd2FpdCBmZXRjaEpTT04oYCR7YmFzZX0vcmFjZS1jYXJkcz9kYXRlPSR7ZH0mbGlzdD0xYCxbMTUwMF0pKS52ZW51ZXN8fFtdfQogICBjYXRjaChlKXtXSy5kaWFnLnB1c2goe2QsY29kZToiIixuYW1lOiIo6ZaL5YKs5aC05LiA6KanKSIscmFjZXM6MCxvazowLGJhZDowLGlzc3VlczpbXSxlcnI6ZS5tZXNzYWdlfSk7Y29udGludWV9CiAgIGlmKCF2ZW51ZXMubGVuZ3RoKXtXSy5kaWFnLnB1c2goe2QsY29kZToiIixuYW1lOiIo6ZaL5YKs44Gq44GXKSIscmFjZXM6MCxvazowLGJhZDowLGlzc3VlczpbXSxlcnI6IuOBk+OBruaXpeOBruWHuummrOihqOOBr+acquWFrOmWi+OAgeOBvuOBn+OBr+mWi+WCrOOBjOOBguOCiuOBvuOBm+OCkyJ9KTtjb250aW51ZX0KICAgV0suY2FyZHNbZF09W107CiAgIGZvcihjb25zdCB2IG9mIHZlbnVlcyl7d2tNc2coYCR7ZH0gJHt2LnZlbnVlTmFtZXx8di52ZW51ZUNvZGV9IOOBruWHuummrOihqOOCkuWPluW+l+S4reKApu+8iCR7KFdLLmNhcmRzW2RdfHxbXSkubGVuZ3RofeODrOODvOOCueWPluW+l+a4iOOBv++8iWApO2F3YWl0IGxvYWRWZW51ZUludG8oYmFzZSxkLHYpfQogICBpZigoV0suY2FyZHNbZF18fFtdKS5sZW5ndGgpV0suZGF0ZXMucHVzaChkKTsKICB9CiAgaWYoIVdLLmRhdGVzLmxlbmd0aCl0aHJvdyBuZXcgRXJyb3IoIuWHuummrOihqOOCkuWPluW+l+OBp+OBjeOBvuOBm+OCk+OBp+OBl+OBn+OAguOAjOWPluOCiui+vOOBv+eKtuazgeOAjeOCv+ODluOCkueiuuiqjeOBl+OBpuOBj+OBoOOBleOBhOOAgiIpOwogIGxldCBvZGRzTj0wLHRvdGFsPTA7CiAgZm9yKGNvbnN0IGQgb2YgV0suZGF0ZXMpe3drTXNnKGAke2R9IOOCquODg+OCuuOCkuWPluW+l+S4reKApmApO29kZHNOKz0oYXdhaXQgZmV0Y2hPZGRzRGF0ZShiYXNlLGQpKS5uO3RvdGFsKz1XSy5jYXJkc1tkXS5sZW5ndGh9CiAgdHJ5e1dLLnBlZD1hd2FpdCBwZWRpZ3JlZVVwZGF0ZShXSy5jYXJkcyl9Y2F0Y2goZSl7V0sucGVkPW51bGx9CiAgd2tNc2coIumBjuWOu+ODh+ODvOOCv+OBqOeFp+WQiOOBl+OBpuOAgeWFqOODrOODvOOCueOCkuino+aekOS4reKApiIpOwogIGF3YWl0IGNhbGNXZWVrZW5kKCk7V0suYXQ9bmV3IERhdGUoRGF0ZS5ub3coKSs5KjM2MDBlMykudG9JU09TdHJpbmcoKS5zbGljZSgxMSwxNik7CiAgcmVuZGVyQWxsKCk7CiAgY29uc3QgbnI9V0suZGF0ZXMucmVkdWNlKChzLGQpPT5zK1dLLmNhcmRzW2RdLmxlbmd0aCwwKTsKICB3a01zZyhg5a6M5LqG77yIJHtXSy5hdH3vvInvvJoke1dLLmRhdGVzLmpvaW4oIuOAgSIpfe+8jyR7bnJ944Os44O844K577yP44Kq44OD44K6ICR7b2Rkc05944Os44O844K5JHtvZGRzSGludCgpfWApOwogICQoIndrT2RkcyIpLmRpc2FibGVkPWZhbHNlO3Nob3dUYWIoInZBeGlzIik7CiB9Y2F0Y2goZSl7d2tNc2coIuOCqOODqeODvO+8miIrZS5tZXNzYWdlKTtidXN5KGZhbHNlKTtyZW5kZXJBbGwoKX0KIGZpbmFsbHl7JCgid2tHbyIpLmRpc2FibGVkPWZhbHNlfQp9CmFzeW5jIGZ1bmN0aW9uIG9kZHNPbmx5KCl7CiBpZighV0suZGF0ZXMubGVuZ3RoKXJldHVybjskKCJ3a09kZHMiKS5kaXNhYmxlZD10cnVlOwogdHJ5e2xldCBuPTA7Zm9yKGNvbnN0IGQgb2YgV0suZGF0ZXMpe3drTXNnKGAke2R9IOOCquODg+OCuuOCkuabtOaWsOS4reKApmApO24rPShhd2FpdCBmZXRjaE9kZHNEYXRlKGJhc2VVcmwoKSxkKSkubn0KICBhd2FpdCBjYWxjV2Vla2VuZCgpO1dLLmF0PW5ldyBEYXRlKERhdGUubm93KCkrOSozNjAwZTMpLnRvSVNPU3RyaW5nKCkuc2xpY2UoMTEsMTYpO3JlbmRlckFsbCgpO3drTXNnKGDjgqrjg4Pjgrrmm7TmlrDvvIgke1dLLmF0fe+8ie+8miR7bn3jg6zjg7zjgrnliIYke29kZHNIaW50KCl9YCl9CiBjYXRjaChlKXt3a01zZygi5pu05paw44Ko44Op44O877yaIitlLm1lc3NhZ2UpfWZpbmFsbHl7JCgid2tPZGRzIikuZGlzYWJsZWQ9ZmFsc2V9Cn0KCi8qID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQogKiDop6PmnpDvvIgx44Os44O844K577yJ77ya6KSH5Yud56K6546HIMOXIOikh+WLneOCquODg+OCuiA9IOacn+W+heWApOOAgeazouS5seW6puOAgemJhOadvwogKiAg6KSH5Yud56K6546H77ya44Kq44OD44K644GC44KK4oaS5biC5aC05oOF5aCx44KC5L2/44GG5a2m57+S5riI44G/44Oi44OH44OrKHBPKe+8j+OBquOBl+KGkumBjuWOu+aIkOe4vuOBruOBv+OBruODouODh+ODqyhwUCkKICogIOikh+WLneOCquODg+OCuu+8mkpSQeOBruikh+WLneOCquODg+OCuu+8iOS4i+mZkOOAnOS4iumZkO+8ieOAguiqreOCgeOBquOBhOOBqOOBjeOBr+WNmOWLneOBi+OCieaOqOWumu+8iMOX6KGo56S677yJCiAqID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0gKi8KZnVuY3Rpb24gY2FsY1JhY2UoZCxjLHN0b3JlKXsKIGNvbnN0IHJhY2U9bWtSYWNlKGMsZCk7cmFjZS5nYz1nb2luZ0NhdChnb2luZ0NvZGUoYy5nb2luZykpO2xldCBuPXJhY2UucnVubmVycy5sZW5ndGg7Y29uc3Qgc2NyYXRjaGVkPVtdOwoge2NvbnN0IG8wPVdLLm9kZHNbcmtleShkLGMpXTsKICBpZihvMCl7Y29uc3QgbWlzcz1yYWNlLnJ1bm5lcnMuZmlsdGVyKHI9PiEobzAudGFuW3IubnVtXT4xKSksaGF2ZT1yYWNlLnJ1bm5lcnMubGVuZ3RoLW1pc3MubGVuZ3RoOwogICAvLyDkuIDpg6jjga7ppqzjgaDjgZHjgqrjg4PjgrrjgYznhKHjgYTvvJ3lj5bmtojjg7vpmaTlpJbjga7lj6/og73mgKfjgYzpq5jjgYTjgILlpJbjgZfjgabjgIHjgqrjg4Pjgrrovrzjgb/jgafop6PmnpDjgZnjgovvvIjlpKfljYrjgYzmrKDjgZHjgabjgYTjgovjgarjgonlpJbjgZXjgarjgYTvvIkKICAgaWYobWlzcy5sZW5ndGgmJmhhdmU+PTYmJm1pc3MubGVuZ3RoPD1NYXRoLm1heCgzLE1hdGguZmxvb3IocmFjZS5ydW5uZXJzLmxlbmd0aCouMikpKXtzY3JhdGNoZWQucHVzaCguLi5taXNzLm1hcChyPT5yLm51bSkpO3JhY2UucnVubmVycz1yYWNlLnJ1bm5lcnMuZmlsdGVyKHI9Pm8wLnRhbltyLm51bV0+MSk7bj1yYWNlLnJ1bm5lcnMubGVuZ3RofX19CiBjb25zdCBiYXNlPXtkLGNhcmQ6YyxyYWNlLG4sc2NyYXRjaGVkLGtleTpya2V5KGQsYyksdmVudWU6Yy52ZW51ZU5hbWV8fGMudmVudWV8fCIiLG5vOk51bWJlcihjLnJhY2VOdW1iZXIpfHwwLAogIGxhYmVsOmAke2MudmVudWVOYW1lfHxjLnZlbnVlfHwiIn0ke2MucmFjZU51bWJlcnx8IiJ9UiAkeyhjLnJhY2VOYW1lJiZjLnJhY2VOYW1lIT09IuWHuummrOihqCIpP2MucmFjZU5hbWU6KGMuY2xhc3NOYW1lfHwiIil9YCxjb3Vyc2U6Yy5zdXJmYWNlJiZjLmRpc3RhbmNlP2Ake2Muc3VyZmFjZX0ke2MuZGlzdGFuY2V9bWA6IuOCs+ODvOOCueS4jeaYjiJ9OwogaWYoL+manOWusy8udGVzdCgoYy5yYWNlTmFtZXx8IiIpKyhjLmNsYXNzTmFtZXx8IiIpKSlyZXR1cm57Li4uYmFzZSxza2lwOiLpmpzlrrPjg6zjg7zjgrnjga/lr77osaHlpJbvvIjlubPlnLDnlKjjga7jg6Ljg4fjg6vjga7jgZ/jgoHvvIkifTsKIGlmKG48NilyZXR1cm57Li4uYmFzZSxza2lwOiI26aCt5pyq5rqAIn07CiBjb25zdCBvPVdLLm9kZHNbYmFzZS5rZXldLG9kZHM9bz9yYWNlLnJ1bm5lcnMubWFwKHI9Pm8udGFuW3IubnVtXSk6bnVsbCxoYXNPZGRzPSEhKG9kZHMmJm9kZHMuZXZlcnkoeD0+eD4xKSk7CiBjb25zdCBvZD1oYXNPZGRzP29kZHM6bnVsbDsKIGNvbnN0IHJlcz1VRS5hbmFseXplKHJhY2Usc3RvcmUsb2QpLGFwPVVFLmF4aXNQcm9icyhyYWNlLHN0b3JlLG9kKTtsZXQgdWc9VUUudXBzZXRHcmFkZShyYWNlLHN0b3JlLG9kLGFwKTsKIGNvbnN0IFVNPWdldFVwc2V0TW9kZWwoKTsKIGlmKFVNJiZzdG9yZS51cCl7dHJ5e2NvbnN0IHU9VUUudXBzZXRGZWF0dXJlcyhyYWNlLHN0b3JlLG9kLGFwKSxpbmY9e3Y6U3RyaW5nKGMudmVudWVDb2RlfHwiIikucGFkU3RhcnQoMiwiMCIpLG5vOk51bWJlcihjLnJhY2VOdW1iZXIpfHwwLGdjOnJhY2UuZ2Msc3VyZjpyYWNlLnN1cmYsZGlzdDpyYWNlLmRpc3QsbHZsOnJhY2UubHZsLGdyZDpyYWNlLmdyZCxOOm59LHNpbT0oaGFzT2RkcyYmc3RvcmUucHAmJm4+PTYpPygoKT0+e2NvbnN0IHBvcHM9cG9wc0Zyb21PZGRzKG9kKTtyZXR1cm4gc2ltRmVhdChhcC5wUCxwb3BzLG4sc3RvcmUucHApfSkoKTpudWxsLG1kPVN0cmluZyhjLm1lZXRpbmdEYXRlfHwiIiksZXg9ZXhGZWF0KHN0b3JlLHJhY2UucnVubmVycyxhcC5wUCx7Z2M6cmFjZS5nYyxkaXN0OnJhY2UuZGlzdCxzdXJmOnJhY2Uuc3VyZixkYXRlOmQsZGF5Om1kLmxlbmd0aD09PTg/TnVtYmVyKG1kLnNsaWNlKDYpKTowLG5hbWU6KGMucmFjZU5hbWV8fCIiKSsoYy5jbGFzc05hbWV8fCIiKX0pLGN1PXVwc2V0Q3VzdG9tKFVNLHUsc3RvcmUudXAuZmVhdChpbmYpLHBhY2VGZWF0KHJhY2UucnVubmVycyxzdG9yZSksc2ltLGV4KTtpZihjdSl1Zz17Li4udWcsLi4uY3UsbW9kZTp1Lm1vZGUsY3VzdG9tOnRydWV9fWNhdGNoKGUpe319CiBjb25zdCBQTT1nZXRQbGFjZU1vZGVsKCk7bGV0IHBOZXc9bnVsbDsKIHJhY2UuZ2M9Z29pbmdDYXQoZ29pbmdDb2RlKGMuZ29pbmcpKTsKIGlmKFBNJiZoYXNPZGRzJiZuPj04JiZzdG9yZS5wcCl7dHJ5ewogIGNvbnN0IHBvcHM9cG9wc0Zyb21PZGRzKG9kKSxyaz1yYW5rRnJhY3MoYXAucFApLHJjST17Z2M6cmFjZS5nYyx2OlN0cmluZyhjLnZlbnVlQ29kZXx8IiIpLnBhZFN0YXJ0KDIsIjAiKSxzdXJmOnJhY2Uuc3VyZixkaXN0OnJhY2UuZGlzdCxOOm59LGN0eD17ZHJhdzpzdG9yZS5kcmF3LHRyOnN0b3JlLnRyLHNpcmU6c3RvcmUuc2lyZSxwZWQ6UEVEfSxiPU1hdGgubWluKC41LDMvbik7CiAgcE5ldz1ub3JtU3VtKHJhY2UucnVubmVycy5tYXAoKHIsaSk9PntsZXQgeD1wbGFjZVgoYXAucFBbaV0scG9wc1tpXSxuLHN0b3JlLnBwLHJrW2ldKTtpZihQTS5leHQpeD1bLi4ueCwuLi5leHRGZWF0SG9yc2UocixzdG9yZS5oLmdldChyLmhvcnNlKSxyY0ksY3R4LGIpXTtyZXR1cm4gcHJlZExvZ2l0KFBNLm1vZGVsLHgpfSksMyl9Y2F0Y2goZSl7cE5ldz1udWxsfX0KIGxldCBheGlzPWhhc09kZHM/VUUuYXhpc1BpY2tzKHJhY2Usc3RvcmUsb2QsYXApOm51bGw7CiBpZihoYXNPZGRzKXsKICBjb25zdCBwYT1wTmV3fHxhcC5wTyxpcm9uUmF0ZT0ocE5ldyYmUE0uaXJvbiYmUE0uaXJvbi5uPjApP1BNLmlyb24ucmF0ZTpVRS5BWElTLmJhbmRzWyLpiYTmnb8iXS5yYXRlOwogIGNvbnN0IGlyb249cGEubWFwKChwLGkpPT4oe2kscCx0aWVyOiLpiYTmnb8iLHJhdGU6aXJvblJhdGV9KSkuZmlsdGVyKHg9PngucD49SVJPTl9QKTsKICBjb25zdCBpc0lyb249bmV3IFNldChpcm9uLm1hcCh4PT54LmkpKSxyZWY9KGF4aXN8fFtdKS5maWx0ZXIoeD0+IWlzSXJvbi5oYXMoeC5pKSYmeC50aWVyIT09IumJhOadvyIpLm1hcCh4PT4oey4uLngscDpwYVt4LmldfSkpOwogIGF4aXM9Wy4uLmlyb24sLi4ucmVmXTsKIH0KIGNvbnN0IG0zPWhhc09kZHM/VUUudG9wM0Zyb21XaW4ob2QubWFwKHg9PjEveCkpOm51bGw7CiBjb25zdCBob3JzZXM9cmFjZS5ydW5uZXJzLm1hcCgocixpKT0+ewogIGNvbnN0IHA9cE5ldz9wTmV3W2ldOihoYXNPZGRzP2FwLnBPW2ldOmFwLnBQW2ldKSxwbD1vJiZvLnBsYWNlJiZvLnBsYWNlW3IubnVtXTsKICBsZXQgbG89bnVsbCxoaT1udWxsLHNyYz1udWxsOwogIGlmKHBsJiZwbC5sZW5ndGg9PT0yJiZwbFswXT49MSl7bG89cGxbMF07aGk9cGxbMV07c3JjPSLlrp8ifQogIGVsc2UgaWYobTMpe2xvPU1hdGgubWF4KDEsMC44L01hdGgubWF4KG0zW2ldLC4wMikpO2hpPWxvO3NyYz0i5o6o5a6aIn0KICBjb25zdCB0cj1zdG9yZS50ciYmci50cmFpbmVyP3N0b3JlLnRyLmdldChyLnRyYWluZXIpOm51bGwseD1yZXNbaV07CiAgcmV0dXJue2ksbm86ci5udW0sbmFtZTpyLm5hbWUsam5hbWU6ci5qbmFtZSx0cmFpbmVyOnIudHJhaW5lcix0ck46dHI/dHIubjowLHRyUmF0ZTp0ciYmdHIubj90ci50My90ci5uOm51bGwsam46eC5qbiwKICAgcCxwU3JjOnBOZXc/IuWGjeagoeatoyI6bnVsbCxwT2xkOmhhc09kZHM/YXAucE9baV06YXAucFBbaV0sbG8saGksc3JjLGV2OmxvP3AqbG86bnVsbCxldk1pZDpsbz9wKihsbytoaSkvMjpudWxsLHdpbjpoYXNPZGRzP29kW2ldOm51bGwscG9wOngucG9wLGhvbGU6eC5ob2xlLHBjOngucGMsbW9kZTp4Lm1vZGUsbjp4Lm4sCiAgIGNhcmVlcjp4LmNhcmVlcixyZWNlbnQ6eC5yZWNlbnQsdGFnczp4LnRhZ3MscmF0aW5nOihwTmV3JiZQTS5ob2xlQ3V0cyYmeC5ob2xlKT9ncmFkZUhvbGUoUE0uaG9sZUN1dHMscCk6VUUucmF0aW5nKHgucGMseC5tb2RlLHgubikseH19KTsKIHJldHVybnsuLi5iYXNlLGhhc09kZHMscmVzLGFwLHVnLGF4aXMsaG9yc2VzLGhvbGVOZXc6ISEocE5ldyYmUE0uaG9sZUN1dHMpLHBsYWNlUmVhbDpob3JzZXMuZmlsdGVyKGg9Pmguc3JjPT09IuWunyIpLmxlbmd0aH07Cn0KYXN5bmMgZnVuY3Rpb24gY2FsY1dlZWtlbmQoKXsKIFdLLmNhbGM9e307CiBjb25zdCBzdG9yZT1hd2FpdCBidWlsZFN0b3JlKFdLLmRhdGVzWzBdKTsKIFdLLmJhYmE9c3RvcmUuYmFiYTtXSy5zdG9yZUluZm89e2xhc3Q6c3RvcmUubGFzdERhdGV8fCIiLGNvdW50OnN0b3JlLmNvdW50LGR1cHM6c3RvcmUuZHVwUmFjZXN8fDB9OwogZm9yKGNvbnN0IGQgb2YgV0suZGF0ZXMpewogIGNvbnN0IGNzPVsuLi5XSy5jYXJkc1tkXV0uc29ydCgoYSxiKT0+U3RyaW5nKGEudmVudWVDb2RlKS5sb2NhbGVDb21wYXJlKFN0cmluZyhiLnZlbnVlQ29kZSkpfHwoYS5yYWNlTnVtYmVyfHwwKS0oYi5yYWNlTnVtYmVyfHwwKSk7CiAgV0suY2FsY1tkXT17cmFjZXM6W119OwogIGZvcihsZXQgaT0wO2k8Y3MubGVuZ3RoO2krKyl7CiAgIHRyeXtXSy5jYWxjW2RdLnJhY2VzLnB1c2goY2FsY1JhY2UoZCxjc1tpXSxzdG9yZSkpfQogICBjYXRjaChlKXtXSy5jYWxjW2RdLnJhY2VzLnB1c2goe2QsY2FyZDpjc1tpXSxza2lwOiLop6PmnpDjgqjjg6njg7zvvJoiK2UubWVzc2FnZSxsYWJlbDpgJHtjc1tpXS52ZW51ZU5hbWV8fCIifSR7Y3NbaV0ucmFjZU51bWJlcnx8IiJ9UmAsdmVudWU6Y3NbaV0udmVudWVOYW1lfHwiIixubzpjc1tpXS5yYWNlTnVtYmVyfHwwLGhvcnNlczpbXX0pfQogICBpZihpJTQ9PT0zKWF3YWl0IHNsZWVwKDApOwogIH0KIH0KfQoKLyogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAqIOaknOiovOOCsuODvOODiO+8muWtpue/kuOBq+S9v+OBo+OBpuOBhOOBquOBhOacn+mWk+OBp+OAgeiqpOW3ruOCkuW8leOBhOOBpuOCguWbnuWPjueOhzEwMCXku6XkuIrjga7osrfjgYTmlrnjgaDjgZHjgIzmpJzoqLzmuIjjgb/jgI0KICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpjb25zdCBHQVRFX0tFWT0ia2VpYmFfZ2F0ZV92MiI7CmNvbnN0IGdldEdhdGU9KCk9Pnt0cnl7cmV0dXJuIEpTT04ucGFyc2UobG9jYWxTdG9yYWdlLmdldEl0ZW0oR0FURV9LRVkpfHwibnVsbCIpfWNhdGNoKGUpe3JldHVybiBudWxsfX07CmNvbnN0IFNUUkFUPXtmb2N1czoi56m06aas77yI4peO55qE5Lit546H6YeN6KaW77yJIix0b3AxOiLnqbTppqwx5L2NIix0b3AyOiLnqbTppqzkuIrkvY0y6aCtIix2YWx1ZToi5aaZ5ZGzMS4z5YCN5Lul5LiKIixheGlzOiLpiYTmnb/ou7gifTsKZnVuY3Rpb24gc2V0R2F0ZShvdXQsb3V0UCl7CiBjb25zdCBpdGVtcz1bXTsKIGZvcihjb25zdCBbc3JjLG9dIG9mIFtbIuOCquODg+OCuuOBguOCiiIsb3V0XSxbIuOCquODg+OCuuOBquOBlyIsb3V0UF1dKXsKICBmb3IoY29uc3QgayBvZiBPYmplY3Qua2V5cyhTVFJBVCkpewogICBjb25zdCB2PW8uc3RhdHNba107aWYoIXYpY29udGludWU7CiAgIGNvbnN0IHNlZz0odi5DJiZ2LkMuYmV0cz49MzAwKT92LkM6di5hbGw7aWYoIXNlZ3x8IXNlZy5iZXRzKWNvbnRpbnVlOwogICBjb25zdCBsb3c9c2VnLnJvaS0xLjk2KnNlZy5zZTsKICAgaXRlbXMucHVzaCh7a2V5OmssbGFiZWw6U1RSQVRba10rIu+8iCIrc3JjKyLvvIkiLHJvaTpzZWcucm9pLGxvdyxiZXRzOnNlZy5iZXRzLGhpdDpzZWcuaGl0UmF0ZSxzZWc6c2VnPT09di5DPyLlrabnv5LlvowiOiLlhajmnJ/plpMifSk7CiAgfQogfQogbG9jYWxTdG9yYWdlLnNldEl0ZW0oR0FURV9LRVksSlNPTi5zdHJpbmdpZnkoe2F0Om5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKSxpdGVtc30pKTsKIG1vZGVsc1RvTWV0YSgpOwogcmVuZGVyR2F0ZSgpOwp9CmNvbnN0IHN0cmF0T2s9a2V5PT57Y29uc3QgZz1nZXRHYXRlKCk7cmV0dXJuICEhKGcmJmcuaXRlbXMuc29tZSh4PT54LmtleT09PWtleSYmeC5sb3c+PTEmJnguYmV0cz49MzAwKSl9Owpjb25zdCBzdHJhdENoaXA9a2V5PT5zdHJhdE9rKGtleSk/JzxzcGFuIGNsYXNzPSJjaGlwIGIiPuaknOiovOa4iOOBv++8iOWbnuWPjueOhzEwMCXotoXvvIk8L3NwYW4+JzonPHNwYW4gY2xhc3M9ImNoaXAgciI+5Zue5Y+O546HMTAwJei2heOBr+acqueiuuiqjTwvc3Bhbj4nOwpmdW5jdGlvbiByZW5kZXJHYXRlKCl7CiB0cnl7cmVuZGVyTW9kZWxTdGF0dXMoKX1jYXRjaChlKXt9CiBjb25zdCBnPWdldEdhdGUoKSxlbD0kKCJnYXRlIik7CiBpZighZyl7ZWwuaW5uZXJIVE1MPSc8ZGl2IGNsYXNzPSJiYW5uZXIgd24iPjxiPuWbnuWPjueOh++8muacquaknOiovDwvYj7jgIDjgIzmpJzoqLzjgI3jgr/jg5bjgpLlrp/ooYzjgZnjgovjgb7jgafjgIHjganjga7osrfjgYTmlrnjgoLjgIwxMDAl6LaF44CN44Go44Gv6KiA44GI44G+44Gb44KT44CC77yI5Lul5YmN44Gu5qSc6Ki844Gn44Gv44CB56m06aasMeS9jeOBruikh+WLneWbnuWPjueOh+OBr+e0hDcy44CcNzcl44Gn44GX44Gf77yJPC9kaXY+JztyZXR1cm59CiBjb25zdCBvaz1nLml0ZW1zLmZpbHRlcih4PT54Lmxvdz49MSYmeC5iZXRzPj0zMDApLGJlc3Q9Zy5pdGVtcy5zbGljZSgpLnNvcnQoKGEsYik9PmIucm9pLWEucm9pKVswXTsKIGlmKG9rLmxlbmd0aCllbC5pbm5lckhUTUw9YDxkaXYgY2xhc3M9ImJhbm5lciBvayI+PGI+5qSc6Ki85riI44G/77yI5Zue5Y+O546HMTAwJei2he+8ie+8mjwvYj4ke29rLm1hcCh4PT5gJHtlc2MoeC5sYWJlbCl9ICR7cGN0KHgucm9pKX3vvIjkuIvpmZAke3BjdCh4Lmxvdyl944O7JHt4LmJldHMudG9Mb2NhbGVTdHJpbmcoKX3lm57jg7ske3guc2Vnfe+8iWApLmpvaW4oIu+8jyIpfTxicj48c3BhbiBjbGFzcz0ic21hbGwiPuaknOiovOaXpSAke2VzYyhnLmF0KX3jgILpgY7ljrvjga7miJDnuL7jgafjga7ntZDmnpzjgafjgIHku4rlvozjgoLntprjgY/kv53oqLzjga/jgYLjgorjgb7jgZvjgpPjgII8L3NwYW4+PC9kaXY+YDsKIGVsc2UgZWwuaW5uZXJIVE1MPWA8ZGl2IGNsYXNzPSJiYW5uZXIgbmciPjxiPuWbnuWPjueOhzEwMCXotoXjgpLnorroqo3jgafjgY3jgZ/osrfjgYTmlrnjga/jgIHjgb7jgaDjgYLjgorjgb7jgZvjgpPjgII8L2I+JHtiZXN0P2DmnIDpq5jjgafjgoIgJHtlc2MoYmVzdC5sYWJlbCl9IOOBriAke3BjdChiZXN0LnJvaSl977yI6Kqk5beu44KS5byV44GP44GoJHtwY3QoYmVzdC5sb3cpfeODuyR7YmVzdC5iZXRzLnRvTG9jYWxlU3RyaW5nKCl95Zue44O7JHtiZXN0LnNlZ33vvInjgIJgOiIifTxicj48c3BhbiBjbGFzcz0ic21hbGwiPuaknOiovOaXpSAke2VzYyhnLmF0KX3jgILkuIvjga7lgJnoo5zjga/jgIzlvZPjgZ/jgorjgoTjgZnjgZXjg7vmnJ/lvoXlgKTjga7nm67lronjgI3jgajjgZfjgabkvb/jgaPjgabjgY/jgaDjgZXjgYTjgII8L3NwYW4+PC9kaXY+YDsKfQoKLyogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAqIOihqOekugogKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09ICovCmNvbnN0IElST05fUD0wLjk1OyAgIC8vIOi2hemJhOadv++8neikh+WLneWcj+WGheOBq+WFpeOCi+eiuueOh+OBjDk1JeS7peS4iuOBrummrO+8iOmgreaVsOOBruWItumZkOOBquOBl++8iQpjb25zdCBHUkFERV9PUkRFUj1bIlNTUyIsIlNTIiwiUyIsIkEiLCJCIiwiQyJdLEdSQURFX0NPTE9SPXtTU1M6IiNiNDIzMTgiLFNTOiIjZDkyZDIwIixTOiIjZjc5MDA5IixBOiIjMTY2N2Q5IixCOiIjNjY3MDg1IixDOiIjOThhMmIzIn07CmNvbnN0IGRheUxhYmVsPWQ9Pntjb25zdCB3PSLml6XmnIjngavmsLTmnKjph5HlnJ8iW25ldyBEYXRlKGQrIlQwMDowMDowMFoiKS5nZXRVVENEYXkoKV07cmV0dXJuIGAke2Quc2xpY2UoNSkucmVwbGFjZSgiLSIsIi8iKX0oJHt3fSlgfTsKY29uc3QgY2FsY1JhY2VzPWQ9PihXSy5jYWxjW2RdJiZXSy5jYWxjW2RdLnJhY2VzKXx8W107CmNvbnN0IGFsbFJhY2VzPSgpPT5XSy5kYXRlcy5mbGF0TWFwKGQ9PmNhbGNSYWNlcyhkKSk7CmNvbnN0IG5vRGF0YT1tc2c9PmA8ZGl2IGNsYXNzPSJzbWFsbCI+JHttc2d8fCLjgIzikaAg5LuK6YCx5pyr44Gu44Os44O844K544KS5Y+W5b6X44GX44Gm5LqI5oOz44GZ44KL44CN44KS5oq844GZ44Go6KGo56S644GV44KM44G+44GZ44CCIn08L2Rpdj5gOwoKZnVuY3Rpb24gcmVuZGVyQWxsKCl7cmVuZGVyR2F0ZSgpO3JlbmRlckF4aXMoKTtyZW5kZXJFdigpO3JlbmRlclVwc2V0KCk7cmVuZGVySG9sZSgpO3JlbmRlclJhY2VzKCk7cmVuZGVyQmFiYSgpO3JlbmRlclN1bSgpfQoKLyogLS0tIOi2hemJhOadv++8iOikh+WLneWcj+WGheOBrueiuueOh+OBjOmrmOOBhOi7uOmmrO+8ie+8muWfuua6lu+8iOeiuueOh+OBruS4i+mZkO+8ieOCkumBuOOBueOCiyAtLS0gKi8KY29uc3QgSVJPTl9LRVk9ImtlaWJhX2lyb25fY3V0IjsKLyog5Z+65rqW44GU44Go44Gu6YGO5Y6744Gu5a6f57i+6KGo77ya5YaN5qCh5q2j5b6M44Gv5qSc6Ki85pyf6ZaT44Gu5a6f57i+44CB44Gq44GR44KM44Gw5qiZ5rqW44Oi44OH44Or44Gu5qSc6Ki857WQ5p6c77yI5Yy65YiG44KS56mN44G/5LiK44GS77yJICovCmZ1bmN0aW9uIGlyb25UYWJsZSgpewogY29uc3QgUE14PWdldFBsYWNlTW9kZWwoKTsKIGlmKFBNeCYmUE14LnRociYmUE14LnRlc3REYXlzKXsKICByZXR1cm57c3JjOmDlho3moKHmraPlvozjga7mpJzoqLzmnJ/plpPvvIgke1BNeC50ZXN0RGF5c33plovlgqzml6XvvInjgafjga7lrp/nuL5gLHJvd3M6UE14LnRoci5maWx0ZXIodD0+dC50Pj0uODUmJnQubj4wKS5tYXAodD0+KHtjdXQ6dC50LHJhdGU6dC5yYXRlLGxvOnQubG8sbjp0Lm4scGVyRGF5OnQubi9QTXgudGVzdERheXN9KSkuc29ydCgoYSxiKT0+Yi5jdXQtYS5jdXQpfTsKIH0KIGNvbnN0IEI9VUUuQVhJUy5iYW5kcyxyb3dzPVtdO2xldCBuPTAsaz0wLHBkPTA7CiBmb3IoY29uc3QgW25tLGN1dF0gb2YgW1si6YmE5p2/IiwuOTJdLFsi5rqW6YmE5p2/IiwuODhdLFsi5aCF6Lu4IiwuODRdXSl7Y29uc3QgYj1CW25tXTtuKz1iLm47ays9Yi5uKmIucmF0ZTtwZCs9Yi5wZXJEYXk7Y29uc3Qgdz13aWxzb24oTWF0aC5yb3VuZChrKSxuKTtyb3dzLnB1c2goe2N1dCxyYXRlOmsvbixsbzp3WzBdLG4scGVyRGF5OnBkfSl9CiByZXR1cm57c3JjOiLmqJnmupbjg6Ljg4fjg6vjga7mpJzoqLzntZDmnpzvvIgyMDI05bm05Lul6ZmN77yJIixyb3dzOnJvd3Muc29ydCgoYSxiKT0+Yi5jdXQtYS5jdXQpfTsKfQpjb25zdCBpcm9uU3RhdD0ocm93cyxwKT0+cm93cy5maW5kKHg9PnguY3V0PD1wKzFlLTkpfHxudWxsOwpmdW5jdGlvbiByZW5kZXJBeGlzKCl7CiBjb25zdCBlbD0kKCJ2QXhpcyIpO2lmKCFXSy5kYXRlcy5sZW5ndGgpe2VsLmlubmVySFRNTD1ub0RhdGEoKTtyZXR1cm59CiBjb25zdCB0Yj1pcm9uVGFibGUoKSxjdXRzPXRiLnJvd3MubWFwKHI9PnIuY3V0KTsKIGxldCBjdXQ9KCQoImlyb25DdXQiKSYmTnVtYmVyKCQoImlyb25DdXQiKS52YWx1ZSkpfHwwOwogaWYoIWN1dCl7dHJ5e2N1dD1OdW1iZXIobG9jYWxTdG9yYWdlLmdldEl0ZW0oSVJPTl9LRVkpKXx8MH1jYXRjaChlKXt9fQogaWYoIWN1dHx8IWN1dHMubGVuZ3RoKWN1dD1jdXRzLmluY2x1ZGVzKC45NSk/Ljk1OihjdXRzWzBdfHwuOTIpOwogY3V0PWN1dHMucmVkdWNlKChiLGMpPT5NYXRoLmFicyhjLWN1dCk8TWF0aC5hYnMoYi1jdXQpP2M6YixjdXRzWzBdfHxjdXQpOyAgIC8vIOihqOOBq+OBguOCi+Wfuua6luOBruOBhuOBoeOAgeOBhOOBoeOBsOOCk+i/keOBhOOCguOBrgogdHJ5e2xvY2FsU3RvcmFnZS5zZXRJdGVtKElST05fS0VZLFN0cmluZyhjdXQpKX1jYXRjaChlKXt9CiBjb25zdCBjdXI9aXJvblN0YXQodGIucm93cyxjdXQpOwogbGV0IGg9YDxoMj7otoXpiYTmnb/vvIjopIfli53lnI/lhoXjga7norrnjofjgYzpq5jjgYTou7jppqzvvIk8L2gyPiR7c3RyYXRDaGlwKCJheGlzIil9JHtwbGFjZVN0YXR1c0xpbmUoKX0KIDxkaXYgY2xhc3M9InJvdyBzbWFsbCI+5Z+65rqW77ya6KSH5Yud5ZyP5YaF44Gu56K6546H44GMIDxzZWxlY3QgaWQ9Imlyb25DdXQiPiR7Y3V0cy5tYXAoYz0+YDxvcHRpb24gdmFsdWU9IiR7Y30iPiR7cGN0KGMsMCl95Lul5LiKPC9vcHRpb24+YCkuam9pbigiIil9PC9zZWxlY3Q+IOOBrummrOOCkuOAgemgreaVsOOBruWItumZkOOBquOBl+OBp+WHuuOBl+OBvuOBmTwvZGl2PgogPGRpdiBjbGFzcz0ic21hbGwiPuOCquODg+OCuuOBjOWPluOCjOOBnzjpoK3ku6XkuIrjga7jg6zjg7zjgrnjgaDjgZHliKTlrprjgZfjgb7jgZnvvIg36aCt5Lul5LiL44Gv6KSH5Yud44GMMuedgOOBvuOBp+OBruOBn+OCgeWvvuixoeWklu+8ieOAgjxiPuWfuua6luOCkuS4i+OBkuOCi+OBqOmgreaVsOOBr+Wil+OBiOOBvuOBmeOBjOOAgeWun+mam+OBrueahOS4reeOh+OBr+S4i+OBjOOCiuOBvuOBmTwvYj7vvIgke2VzYyh0Yi5zcmMpfe+8ieOAgjwvZGl2PgogPGRpdiBjbGFzcz0id3JhcCI+PHRhYmxlPjx0aGVhZD48dHI+PHRoPuWfuua6ljwvdGg+PHRoPuWun+mam+OBrueahOS4reeOhzwvdGg+PHRoPjk1JeOBruW5hTwvdGg+PHRoPjHml6XjgYLjgZ/jgoo8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+JHt0Yi5yb3dzLm1hcChyPT5gPHRyJHtyLmN1dD09PWN1dD8nIHN0eWxlPSJmb250LXdlaWdodDo3MDAiJzoiIn0+PHRkPiR7cGN0KHIuY3V0LDApfeS7peS4ijwvdGQ+PHRkPiR7cGN0KHIucmF0ZSwxKX08L3RkPjx0ZD4ke3BjdChyLmxvLDEpfeOAnDwvdGQ+PHRkPiR7ci5wZXJEYXkudG9GaXhlZCgyKX3poK08L3RkPjwvdHI+YCkuam9pbigiIil9PC90Ym9keT48L3RhYmxlPjwvZGl2PmA7CiBpZihjdXIpaCs9YDxkaXYgY2xhc3M9InNtYWxsIj7pgbjmip7kuK3vvIgke3BjdChjdXQsMCl95Lul5LiK77yJ77ya6YGO5Y6744Gr5a6f6Zqb44GrPGI+JHtwY3QoY3VyLnJhdGUsMSl9PC9iPuOBjDPnnYDku6XlhoXjgIEx5pel44GC44Gf44KK57SEPGI+JHtjdXIucGVyRGF5LnRvRml4ZWQoMil96aCtPC9iPuOAgiR7Y3VyLnJhdGU8Ljk1Pyc8c3BhbiBjbGFzcz0id2FybiI+OTUl44Gr44Gv5bGK44GN44G+44Gb44KT44CCPC9zcGFuPic6IiJ9PC9kaXY+YDsKIGZvcihjb25zdCBkIG9mIFdLLmRhdGVzKXsKICBjb25zdCBycz1jYWxjUmFjZXMoZCkuZmlsdGVyKHI9PiFyLnNraXApLHBpY2tzPVtdLHJlZj1bXTsKICBmb3IoY29uc3QgciBvZiBycylpZihyLmhhc09kZHMmJnIubj49OClmb3IoY29uc3QgaGggb2Ygci5ob3JzZXMpeyAgIC8vIDfpoK3ku6XkuIvjga/opIfli53jgYwy552A44G+44Gn44Gu44Gf44KB44CBM+edgOWGheOBrueiuueOh+OBp+OBr+WIpOWumuOBl+OBquOBhAogICBpZihoaC5wPj1jdXQpcGlja3MucHVzaCh7cixoaCxzdDppcm9uU3RhdCh0Yi5yb3dzLGhoLnApfSk7CiAgIGVsc2UgaWYoaGgucD49KGN1dHNbY3V0cy5sZW5ndGgtMV18fC44NCkpcmVmLnB1c2goe3IsaGgsc3Q6aXJvblN0YXQodGIucm93cyxoaC5wKX0pOwogIH0KICBwaWNrcy5zb3J0KChhLGIpPT5iLmhoLnAtYS5oaC5wKTtyZWYuc29ydCgoYSxiKT0+Yi5oaC5wLWEuaGgucCk7CiAgY29uc3Qgbk9kZHM9cnMuZmlsdGVyKHI9PnIuaGFzT2RkcykubGVuZ3RoOwogIGgrPWA8aDM+JHtkYXlMYWJlbChkKX3jgIA8c3BhbiBjbGFzcz0ic21hbGwiPuOCquODg+OCuuWPluW+lyAke25PZGRzfS8ke3JzLmxlbmd0aH3jg6zjg7zjgrk8L3NwYW4+PC9oMz5gOwogIGlmKCFuT2Rkcyl7aCs9JzxkaXYgY2xhc3M9ImJhbm5lciB3biI+44Kq44OD44K644GM5pyq5Y+W5b6X44Gu44Gf44KB5Yik5a6a44Gn44GN44G+44Gb44KT77yI55m65aOy6ZaL5aeL5b6M44Gr44CM44Kq44OD44K644Gg44GR5pu05paw44CN44KS5oq844GX44Gm44GP44Gg44GV44GE77yJ44CCPC9kaXY+Jztjb250aW51ZX0KICBjb25zdCBjYXJkPSh6LHRhZyk9PmA8ZGl2IGNsYXNzPSJjYW5kIj48Yj4ke2VzYyh6LnIubGFiZWwpfTwvYj7jgIA8c3BhbiBjbGFzcz0ic21hbGwiPiR7ZXNjKHouci5jb3Vyc2UpfeODuyR7ei5yLm596aCtPC9zcGFuPjxicj48Yj4ke3ouaGgubm9955WqICR7ZXNjKHouaGgubmFtZSl9PC9iPiA8c3BhbiBjbGFzcz0icnQgckEiPiR7dGFnfTwvc3Bhbj7jgIDopIfli53lnI/lhoXjga7norrnjocgJHtwY3Qoei5oaC5wLDEpfTxicj4KICAgPHNwYW4gY2xhc3M9InNtYWxsIj7pqI7miYvvvJoke2VzYyh6LmhoLmpuYW1lfHwi5LiN5piOIil977yP6Kq/5pWZ5bir77yaJHtlc2Moei5oaC50cmFpbmVyfHwi5LiN5piOIil977yP5Y2Y5YudICR7ei5oaC53aW4/ei5oaC53aW4rIuWAjSI6Ii0ife+8j+ikh+WLnSAke3ouaGgubG8/ei5oaC5sby50b0ZpeGVkKDEpKyh6LmhoLmhpPnouaGgubG8/IuOAnCIrei5oaC5oaS50b0ZpeGVkKDEpOiIiKSsi5YCNIisoei5oaC5zcmM9PT0i5o6o5a6aIj8iKOaOqOWumikiOiIiKToiLSJ977yP44GT44Gu56K6546H5biv44Gu6YGO5Y675a6f57i+ICR7ei5zdD9wY3Qoei5zdC5yYXRlLDEpOiLpm4boqIjlpJYifTwvc3Bhbj48L2Rpdj5gOwogIGlmKHBpY2tzLmxlbmd0aCloKz1waWNrcy5tYXAoej0+Y2FyZCh6LHouaGgucD49Ljk1PyLotoXpiYTmnb8iOiLou7jlgJnoo5wiKSkuam9pbigiIik7CiAgZWxzZSBoKz1gPGRpdiBjbGFzcz0iYmFubmVyIHduIj7ln7rmupbvvIgke3BjdChjdXQsMCl95Lul5LiK77yJ44Gr6Kmy5b2T44GZ44KL6aas44Gv44GE44G+44Gb44KT44CC54Sh55CG44Gr6LK344KP44Gq44GE44Gu44KC5LiA44Gk44Gu5Yik5pat44Gn44GZ44CCPC9kaXY+YDsKICBpZighcGlja3MubGVuZ3RoJiZyZWYubGVuZ3RoKWgrPWA8ZGl2IGNsYXNzPSJzbWFsbCI+5Y+C6ICD77yI5Z+65rqW44Gr44Gv5bGK44GL44Gq44GE44CB44Gd44Gu5pel44Gu5pyA5pyJ5Yqb77yJ77yaPC9kaXY+YCtyZWYuc2xpY2UoMCwyKS5tYXAoej0+Y2FyZCh6LCLlj4LogIMiKSkuam9pbigiIik7CiB9CiBlbC5pbm5lckhUTUw9aDsKIGNvbnN0IHNlbD0kKCJpcm9uQ3V0Iik7c2VsLnZhbHVlPVN0cmluZyhjdXQpO3NlbC5vbmNoYW5nZT1yZW5kZXJBeGlzOwp9CgovKiAtLS0g5pyf5b6F5YCk77yI6KSH5Yud56K6546HIMOXIOikh+WLneOCquODg+OCuu+8iSAtLS0gKi8KZnVuY3Rpb24gcmVuZGVyRXYoKXsKIGNvbnN0IGVsPSQoInZFdiIpO2lmKCFXSy5kYXRlcy5sZW5ndGgpe2VsLmlubmVySFRNTD1ub0RhdGEoKTtyZXR1cm59CiBjb25zdCBldk1pbj1OdW1iZXIoJCgiZXZNaW4iKT8kKCJldk1pbiIpLnZhbHVlOjEuMDUpLHBNaW49TnVtYmVyKCQoImV2UCIpPyQoImV2UCIpLnZhbHVlOi4yNSk7CiBjb25zdCByb3dzPVtdOwogZm9yKGNvbnN0IHIgb2YgYWxsUmFjZXMoKSlpZighci5za2lwJiZyLm4+PTgpZm9yKGNvbnN0IGggb2Ygci5ob3JzZXMpaWYoaC5ldiE9bnVsbCYmaC5ldj49ZXZNaW4mJmgucD49cE1pbilyb3dzLnB1c2goe3IsaH0pOyAgIC8vIDfpoK3ku6XkuIvjga/opIfli53jgYwy552A44G+44Gn44Gu44Gf44KB5a++6LGh5aSWCiByb3dzLnNvcnQoKGEsYik9PmIuaC5ldi1hLmguZXYpOwogY29uc3Qgbk9kZHM9YWxsUmFjZXMoKS5maWx0ZXIocj0+ci5oYXNPZGRzKS5sZW5ndGg7CiBsZXQgaD1gPGgyPuacn+W+heWApO+8iOikh+WLneeiuueOhyDDlyDopIfli53jgqrjg4PjgrrvvIk8L2gyPiR7c3RyYXRDaGlwKCJ2YWx1ZSIpfQogPGRpdiBjbGFzcz0ic21hbGwiPuacn+W+heWApO+8neOBneOBrummrOOBjDPnnYDku6XlhoXjgavlhaXjgovnorrnjocgw5cg6KSH5Yud44Kq44OD44K644Gu5LiL6ZmQ44CCMS4w44KS6LaF44GI44KM44Gw44CB55CG6KuW5LiK44Gv6LK344GE57aa44GR44Gm44OX44Op44K544Gn44GZ44CC6KSH5Yud44GMMuedgOOBvuOBp+OBrjfpoK3ku6XkuIvjga7jg6zjg7zjgrnjga/jgIHlr77osaHlpJbjgafjgZnjgILopIfli53jgqrjg4Pjgrrjga88Yj7lrp88L2I+77ydSlJB44Gu5a6f44Kq44OD44K644CBPGI+5o6o5a6aPC9iPu+8neWNmOWLneOBi+OCieioiOeul+OBl+OBn+ebruWuieOAgueiuueOh+OBruimi+epjeOCguOCiumBleOBhOOBjOWkp+OBjeOBj+WKueOBj+OBn+OCgeOAgeOAjOaknOiovOOAjeOBpzEwMCXotoXjgYznorroqo3jgZXjgozjgovjgb7jgafjga/nm67lronjgajjgZfjgabkvb/jgaPjgabjgY/jgaDjgZXjgYTjgII8L2Rpdj4KIDxkaXYgY2xhc3M9InJvdyBzbWFsbCI+5pyf5b6F5YCkIDxzZWxlY3QgaWQ9ImV2TWluIj48b3B0aW9uIHZhbHVlPSIxIj4xLjAw5Lul5LiKPC9vcHRpb24+PG9wdGlvbiB2YWx1ZT0iMS4wNSI+MS4wNeS7peS4ijwvb3B0aW9uPjxvcHRpb24gdmFsdWU9IjEuMSI+MS4xMOS7peS4ijwvb3B0aW9uPjxvcHRpb24gdmFsdWU9IjEuMiI+MS4yMOS7peS4ijwvb3B0aW9uPjwvc2VsZWN0PiDopIfli53norrnjocgPHNlbGVjdCBpZD0iZXZQIj48b3B0aW9uIHZhbHVlPSIwLjE1Ij4xNSXku6XkuIo8L29wdGlvbj48b3B0aW9uIHZhbHVlPSIwLjI1Ij4yNSXku6XkuIo8L29wdGlvbj48b3B0aW9uIHZhbHVlPSIwLjQiPjQwJeS7peS4ijwvb3B0aW9uPjxvcHRpb24gdmFsdWU9IjAuNiI+NjAl5Lul5LiKPC9vcHRpb24+PC9zZWxlY3Q+PC9kaXY+YDsKIGlmKCFuT2Rkcyl7ZWwuaW5uZXJIVE1MPWgrJzxkaXYgY2xhc3M9ImJhbm5lciB3biI+44Kq44OD44K644GM5pyq5Y+W5b6X44Gu44Gf44KB44CB5pyf5b6F5YCk44Gv6KiI566X44Gn44GN44G+44Gb44KT77yI55m65aOy6ZaL5aeL5b6M44Gr44CM44Kq44OD44K644Gg44GR5pu05paw44CN77yJ44CCPC9kaXY+JztiaW5kRXYoZXZNaW4scE1pbik7cmV0dXJufQogaWYoIXJvd3MubGVuZ3RoKWgrPSc8ZGl2IGNsYXNzPSJiYW5uZXIgd24iPuadoeS7tuOBq+WQiOOBhummrOOBr+OBhOOBvuOBm+OCk+OAgjwvZGl2Pic7CiBlbHNlewogIGgrPWA8ZGl2IGNsYXNzPSJ3cmFwIj48dGFibGU+PHRoZWFkPjx0cj48dGg+6aasPC90aD48dGg+56K6546HPC90aD48dGg+6KSH5YudPC90aD48dGg+5pyf5b6F5YCkPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PmA7CiAgZm9yKGNvbnN0IHtyLGg6eH0gb2Ygcm93cy5zbGljZSgwLDQwKSloKz1gPHRyPjx0ZD4ke2VzYyhkYXlMYWJlbChyLmQpKX0gJHtlc2Moci5sYWJlbCl9PGJyPjxiPiR7eC5ub33nlaogJHtlc2MoeC5uYW1lKX08L2I+IDxzcGFuIGNsYXNzPSJzbWFsbCI+JHtlc2MoeC5qbmFtZXx8IiIpfTwvc3Bhbj48L3RkPjx0ZD4ke3BjdCh4LnApfTwvdGQ+PHRkPiR7eC5sby50b0ZpeGVkKDEpfSR7eC5oaT54LmxvPyLjgJwiK3guaGkudG9GaXhlZCgxKToiIn08c3BhbiBjbGFzcz0ic21hbGwiPiR7eC5zcmN9PC9zcGFuPjwvdGQ+PHRkPjxiPiR7eC5ldi50b0ZpeGVkKDIpfTwvYj48L3RkPjwvdHI+YDsKICBoKz0iPC90Ym9keT48L3RhYmxlPjwvZGl2PiI7CiB9CiBlbC5pbm5lckhUTUw9aDtiaW5kRXYoZXZNaW4scE1pbik7Cn0KZnVuY3Rpb24gYmluZEV2KGEsYil7Y29uc3QgZT0kKCJldk1pbiIpLHA9JCgiZXZQIik7aWYoIWUpcmV0dXJuO2UudmFsdWU9U3RyaW5nKGEpO3AudmFsdWU9U3RyaW5nKGIpO2Uub25jaGFuZ2U9cC5vbmNoYW5nZT1yZW5kZXJFdn0KCi8qIC0tLSDms6LkubHluqYgLS0tICovCi8qIOaknOiovOa4iOOBv+OBruODouODh+ODq+OBjOOBguOCjOOBsOOAgeOBneOBruetiee0muOBp+mBjuWOu+OBq+Wun+mam+OBq+WHuuOBn+aJleaIu++8iOWNmOWLneOBruS4reWkruWApOOAgTEwMDDlhobku6XkuIrjga7libLlkIjvvInjgpLooajnpLogKi8KY29uc3QgcGF5Q2VsbD1nPT57Y29uc3QgTT1nZXRVcHNldE1vZGVsKCkseD1NJiZNLnBheVRhYiYmTS5wYXlUYWJbZ107aWYoIXh8fCF4Lm5wfHx4Lm1lZFdpbj09bnVsbClyZXR1cm4iLSI7cmV0dXJuYOWNmOWLneOBruS4reWkruWApCAke01hdGgucm91bmQoeC5tZWRXaW4pLnRvTG9jYWxlU3RyaW5nKCl95YaGPGJyPjEwMDDlhobku6XkuIogJHtwY3QoeC5zaGFyZTEwMDAsMCl9YH07CmZ1bmN0aW9uIHJlbmRlclVwc2V0KCl7CiBjb25zdCBlbD0kKCJ2VXBzZXQiKTtpZighV0suZGF0ZXMubGVuZ3RoKXtlbC5pbm5lckhUTUw9bm9EYXRhKCk7cmV0dXJufQogbGV0IGg9YDxoMj7jg6zjg7zjgrnjga7ms6LkubHluqbvvIhTU1PjgJxD77yJPC9oMj48ZGl2IGNsYXNzPSJzbWFsbCI+44CMM+edgOS7peWGheOBruS6uuawl+OBruWQiOioiOOBjDE15Lul5LiK44CN44Gr44Gq44KL56K6546H44Gn562J57Sa44Gl44GR44GX44Gm44GE44G+44GZ77yI5YWo44Os44O844K55bmz5Z2HIOe0hDI4LjUl77yJ44CC44Kq44OD44K644GM5Y+W44KM44Gf44Os44O844K544Gv44CB44Kq44OD44K66L6844G/44Gu5Yik5a6a44Gr44Gq44KK44G+44GZ44CCPC9kaXY+JHt1cHNldFN0YXR1c0xpbmUoKX1gOwogZm9yKGNvbnN0IGQgb2YgV0suZGF0ZXMpewogIGNvbnN0IHJzPWNhbGNSYWNlcyhkKS5maWx0ZXIocj0+IXIuc2tpcCksY250PXt9O0dSQURFX09SREVSLmZvckVhY2goZz0+Y250W2ddPTApO3JzLmZvckVhY2gocj0+Y250W3IudWcuZ3JhZGVdKyspOwogIGgrPWA8aDM+JHtkYXlMYWJlbChkKX08L2gzPjxkaXYgY2xhc3M9InJvdyI+JHtHUkFERV9PUkRFUi5tYXAoZz0+YDxzcGFuIGNsYXNzPSJydCIgc3R5bGU9ImJhY2tncm91bmQ6JHtHUkFERV9DT0xPUltnXX0iPiR7Z30gJHtjbnRbZ119PC9zcGFuPmApLmpvaW4oIiAiKX08L2Rpdj5gOwogIGNvbnN0IHNvcnRlZD1ycy5zbGljZSgpLnNvcnQoKGEsYik9PkdSQURFX09SREVSLmluZGV4T2YoYS51Zy5ncmFkZSktR1JBREVfT1JERVIuaW5kZXhPZihiLnVnLmdyYWRlKXx8Yi51Zy5wLWEudWcucCk7CiAgaCs9YDxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7jg6zjg7zjgrk8L3RoPjx0aD7nrYnntJo8L3RoPjx0aD7kuojmuKw8L3RoPjx0aD7lrp/nuL7jga7ms6LkubHnjoc8L3RoPjx0aD7pgY7ljrvjga7miZXmiLvvvIjnrYnntJrliKXvvIk8L3RoPjx0aD7liKTlrpo8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+YDsKICBmb3IoY29uc3QgciBvZiBzb3J0ZWQpaCs9YDx0cj48dGQ+JHtlc2Moci5sYWJlbCl9PGJyPjxzcGFuIGNsYXNzPSJzbWFsbCI+JHtlc2Moci5jb3Vyc2UpfeODuyR7ci5ufemgrTwvc3Bhbj4ke3Iuc2NyYXRjaGVkJiZyLnNjcmF0Y2hlZC5sZW5ndGg/YCA8c3BhbiBjbGFzcz0iY2hpcCBvIj7pmaTlpJbmjqjlrpogJHtyLnNjcmF0Y2hlZC5qb2luKCIsIil955WqPC9zcGFuPmA6IiJ9JHtleHRyZW1lUmVjSW5saW5lKHIpfTwvdGQ+PHRkPjxzcGFuIGNsYXNzPSJydCIgc3R5bGU9ImJhY2tncm91bmQ6JHtHUkFERV9DT0xPUltyLnVnLmdyYWRlXX0iPiR7ci51Zy5ncmFkZX08L3NwYW4+PC90ZD48dGQ+JHtwY3Qoci51Zy5wKX08L3RkPjx0ZD4ke3IudWcuY3VzdG9tJiZyLnVnLnJhdGUhPW51bGw/YCR7cGN0KHIudWcucmF0ZSl9PGJyPjxzcGFuIGNsYXNzPSJzbWFsbCI+JHtwY3Qoci51Zy5sbyl944CcJHtwY3Qoci51Zy5oaSl944O7JHtyLnVnLm595Lu2PC9zcGFuPmA6TWF0aC5yb3VuZChyLnVnLnJhdGUqMTAwKSsiJSJ9PC90ZD48dGQgY2xhc3M9InNtYWxsIj4ke3BheUNlbGwoci51Zy5ncmFkZSl9PC90ZD48dGQgY2xhc3M9InNtYWxsIj4ke3IudWcubW9kZT09PSJvZGRzIj8i44Kq44OD44K66L6844G/Ijoi5o6o5a6aIn08L3RkPjwvdHI+YDsKICBoKz0iPC90Ym9keT48L3RhYmxlPjwvZGl2PiI7CiB9CiBlbC5pbm5lckhUTUw9aDsKfQoKLyogLS0tIOeptOmmrO+8iOWlvei1sOeOh+OBrumrmOOBhOeptOmmrOWAmeijnO+8iSAtLS0gKi8KLyog56m06aas44Gu5YCZ6KOc77ya5YaN5qCh5q2j5riI44G/77yI44Kq44OD44K65Y+W5b6X5b6M77yJ44Gq44KJ5paw44GX44GE56K6546H44Gn44CB44Gd44GG44Gn44Gq44GR44KM44Gw5b6T5p2l44Gu6KmV5L6h44Gn6YG444G2ICovCmZ1bmN0aW9uIHBpY2tIb2xlKHIsaG0pewogaWYoci5ob2xlTmV3KXsKICBjb25zdCBMPXIuaG9yc2VzLmZpbHRlcihoPT5oLmhvbGUmJmgubj49MyYmKGgud2luPT1udWxsfHxoLndpbjwzMCkpLnNvcnQoKGEsYik9PmIucC1hLnApOwogIGNvbnN0IHBrPWg9Pih7aTpoLmksbm86aC5ubyxuYW1lOmgubmFtZSxwYzpoLnAsb2RkOmgud2luLHBvcDpoLnBvcCx0YWdzOmgudGFnc3x8W119KTsKICBpZihobT09PSJTIilyZXR1cm4gTC5maWx0ZXIoaD0+aC5yYXRpbmc9PT0iUyIpLnNsaWNlKDAsMykubWFwKHBrKTsKICBpZihobT09PSJTQSIpcmV0dXJuIEwuZmlsdGVyKGg9PmgucmF0aW5nPT09IlMifHxoLnJhdGluZz09PSJBIikuc2xpY2UoMCwyKS5tYXAocGspOwogIHJldHVybiByLmhvcnNlcy5maWx0ZXIoaD0+aC5ob2xlJiZoLm4+PTMpLnNvcnQoKGEsYik9PmIucC1hLnApLnNsaWNlKDAsMikubWFwKHBrKTsKIH0KIHJldHVybiBobT09PSJTIj9VRS5waWNrRm9jdXMoci5yZXMsNikuZmlsdGVyKHg9PnIuaG9yc2VzW3guaV0ucmF0aW5nPT09IlMiKS5zbGljZSgwLDMpOmhtPT09IlNBIj9VRS5waWNrRm9jdXMoci5yZXMsMik6VUUucGljayhyLnJlcywyKTsKfQpmdW5jdGlvbiBob2xlUmF0aW5nVGV4dCgpewogY29uc3QgUE09Z2V0UGxhY2VNb2RlbCgpOwogaWYoUE0mJlBNLmhvbGVDdXRzJiZQTS5ob2xlU3RhdHMpe2NvbnN0IHQ9UE0uaG9sZVN0YXRzLnRhYixjPVBNLmhvbGVDdXRzO3JldHVybmDoqZXkvqHjga88Yj7lho3moKHmraPlvozjga7opIfli53norrnjoc8L2I+44Gn5rG644KB44Gm44GE44G+44GZ77yaU++8neS6iOa4rCR7cGN0KGMuUywxKX3ku6XkuIrvvIjmpJzoqLzmnJ/plpPjga7lrp/pmpvjga7nmoTkuK3njocgJHtwY3QodC5TLnJhdGUsMSl977yJ44CBQe+8nSR7cGN0KGMuQSwxKX3ku6XkuIrvvIgke3BjdCh0LkEucmF0ZSwxKX3vvInjgIFC77ydJHtwY3QoYy5CLDEpfeS7peS4iu+8iCR7cGN0KHQuQi5yYXRlLDEpfe+8ieOAgeOBneOCjOS7peWklu+8nUPvvIgke3BjdCh0LkMucmF0ZSwxKX3vvInjgILjgIxT44O7QeOAjeihqOekuuOBr+OAgei1sOaVsDPku6XkuIrjgafljZjli50zMOWAjeacqua6gOOBrummrOOBoOOBkeOBp+OBmeOAgmB9CiByZXR1cm5g6KmV5L6h44Gv44CB56m06aas44Gu5bmz5Z2H55qE44Gq5aW96LWw546H77yI44Kq44OD44K66L6844G/OS4xJe+8j+aOqOWumjExLjUl77yJ44Gr5a++44GZ44KL5YCN546H44Gn5rG644G+44KK44G+44GZ77yaU++8nTIuMuWAjeS7peS4iu+8iOe0hDIwJeS7peS4iu+8j+aOqOWumuOBr+e0hDI1JeS7peS4iu+8ieOAgUHvvJ0xLjflgI3ku6XkuIrvvIjntIQxNS41JeS7peS4iu+8j+e0hDE5LjYl5Lul5LiK77yJ44CBQu+8nTEuM+WAjeS7peS4iuOAgUPvvJ3jgZ3jgozmnKrmuoDjgILotbDmlbDjgYzlsJHjgarjgYTppqzjga5T44O7QeOBr+OAgULjgavkuIvjgZLjgb7jgZnjgILjgIxT44O7QeOAjeihqOekuuOBr+OAgei1sOaVsDPku6XkuIrjgafljZjli50zMOWAjeacqua6gOOBrummrOOBoOOBkeOBp+OBmeOAgmA7Cn0KLyog5rOi5Lmx5bqm44GM5qW144KB44Gm6auY44GE44Os44O844K577yIU1NT44O7U1PvvInjgavjga/jgIHlv4XjgZrmjqjlpajnqbTppqzjgpLmnIDkvY4x6aCt5Ye644GZ44CCCiAgIFPjg7tB6KmV5L6h44Gu56m06aas44GM44GE44KM44Gw44Gd44KM77yI5pyA5aSnMumgre+8ieOAgeOBhOOBquOBkeOCjOOBsOadoeS7tuOCkuautemajueahOOBq+e3qeOCgeOBpuOAgeeptOmmrOOBruS4reOBp+Wlvei1sOeOh+OBjOacgOOCgumrmOOBhOmmrOOCkumBuOOBtiAqLwpjb25zdCBFWFRSRU1FX0dSQURFUz1bIlNTUyIsIlNTIl07CmNvbnN0IGlzRXh0cmVtZT1yPT4hci5za2lwJiZyLnVnJiZFWFRSRU1FX0dSQURFUy5pbmNsdWRlcyhyLnVnLmdyYWRlKTsKZnVuY3Rpb24gcmVjb21tZW5kSG9sZShyKXsKIGNvbnN0IGhvbGVzPShyLmhvcnNlc3x8W10pLmZpbHRlcihoPT5oLmhvbGUpOwogaWYoIWhvbGVzLmxlbmd0aClyZXR1cm57cGlja3M6W10sbGV2ZWw6IueptOmmrOOCvuODvOODs+OBrummrOOBjOOBhOOBvuOBm+OCkyIsZm9yY2VkOmZhbHNlfTsKIGNvbnN0IGJ5UD0oYSxiKT0+Yi5wLWEucDsKIGNvbnN0IHRpZXJzPVsKICBbIlPjg7tB6KmV5L6hIixoPT4oaC5yYXRpbmc9PT0iUyJ8fGgucmF0aW5nPT09IkEiKSYmaC5uPj0zJiYoaC53aW49PW51bGx8fGgud2luPDMwKSwyXSwKICBbIkLoqZXkvqHku6XkuIrvvIjmnaHku7bjgpLnt6njgoHjgabpgbjlh7rvvIkiLGg9PmgucmF0aW5nIT09IkMiJiZoLm4+PTImJihoLndpbj09bnVsbHx8aC53aW48NTApLDFdLAogIFsi56m06aas44Gu5Lit44Gn5aW96LWw546H44GM5pyA5LiK5L2N77yI5p2h5Lu244KS57ep44KB44Gm6YG45Ye677yJIiwoKT0+dHJ1ZSwxXV07CiBmb3IoY29uc3QgW2xldmVsLGYsa10gb2YgdGllcnMpe2NvbnN0IEw9aG9sZXMuZmlsdGVyKGYpLnNvcnQoYnlQKTtpZihMLmxlbmd0aClyZXR1cm57cGlja3M6TC5zbGljZSgwLGspLGxldmVsLGZvcmNlZDpsZXZlbCE9PXRpZXJzWzBdWzBdfX0KIHJldHVybntwaWNrczpbXSxsZXZlbDoi44Gq44GXIixmb3JjZWQ6ZmFsc2V9Owp9CmZ1bmN0aW9uIGhvbGVMaW5lSHRtbChoaCl7CiByZXR1cm5gPGRpdiBzdHlsZT0ibWFyZ2luLXRvcDo2cHgiPjxiPiR7aGgubm9955WqICR7ZXNjKGhoLm5hbWUpfTwvYj4gPHNwYW4gY2xhc3M9InJ0IHIke2hoLnJhdGluZ30iPiR7aGgucmF0aW5nfTwvc3Bhbj4gPHNwYW4gY2xhc3M9InNtYWxsIj7lpb3otbDnjocgJHtwY3QoaGgucCwxKX0ke2hoLnBTcmM/Iu+8iOWGjeagoeato+W+jOOBruikh+WLneeiuueOh++8iSI6IiJ9JHtoaC53aW4/YO+8j+WNmOWLnSR7aGgud2lufeWAjSgke2hoLnBvcH3nlarkurrmsJcpYDoiIn08L3NwYW4+PGJyPgogIDxzcGFuIGNsYXNzPSJzbWFsbCI+JHtoaC5jYXJlZXImJmhoLmNhcmVlci5uP2DpgJrnrpcke2hoLmNhcmVlci5ufei1sCAz552A5YaFJHtoaC5jYXJlZXIudDN95ZueYDoi6YCa566X77ya5bGl5q2044Gq44GXIn0ke2hoLnJlY2VudCYmaGgucmVjZW50Lmxlbmd0aD9g77yP55u06L+RICR7aGgucmVjZW50LnNsaWNlKC01KS5qb2luKCItIil9552AYDoiIn3vvI/pqI7miYvvvJoke2VzYyhoaC5qbmFtZXx8IuS4jeaYjiIpfe+8j+iqv+aVmeW4q++8miR7ZXNjKGhoLnRyYWluZXJ8fCLkuI3mmI4iKX08L3NwYW4+PC9kaXY+YDsKfQpmdW5jdGlvbiBleHRyZW1lU2VjdGlvbkh0bWwoKXsKIGNvbnN0IGV4PVtdO2Zvcihjb25zdCBkIG9mIFdLLmRhdGVzKWZvcihjb25zdCByIG9mIGNhbGNSYWNlcyhkKSlpZihpc0V4dHJlbWUocikpZXgucHVzaCh7ZCxyLHJlYzpyZWNvbW1lbmRIb2xlKHIpfSk7CiBsZXQgaD1gPGgzPuKaoSDms6LkubHluqbjgYzmpbXjgoHjgabpq5jjgYTjg6zjg7zjgrnvvIhTU1Pjg7tTU++8ieOBruaOqOWlqOeptOmmrDwvaDM+PGRpdiBjbGFzcz0ic21hbGwiPuazouS5seW6puOBjFNTU+ODu1NT44Gu44Os44O844K544Gr44Gv44CB5b+F44Ga5pyA5L2OMemgreOAgeaOqOWlqOeptOmmrOOCkuWHuuOBl+OBvuOBmeOAglPjg7tB6KmV5L6h44Gu56m06aas44GM44GE44KM44Gw44Gd44Gu6aas44CB44GE44Gq44GR44KM44Gw5p2h5Lu244KS57ep44KB44Gm44CB56m06aas44Gu5Lit44Gn5aW96LWw546H44GM5pyA44KC6auY44GE6aas44KS6YG444Gz44G+44GZ77yI44Gd44Gu5aC05ZCI44Gv44CM5p2h5Lu244KS57ep44KB44Gm6YG45Ye644CN44Go6KGo56S644GX44G+44GZ77yJ44CCPC9kaXY+YDsKIGlmKCFleC5sZW5ndGgpcmV0dXJuIGgrJzxkaXYgY2xhc3M9ImJhbm5lciB3biI+5LuK5Zue44Gv44CBU1NT44O7U1Pjga7jg6zjg7zjgrnjga/jgYLjgorjgb7jgZvjgpPjgII8L2Rpdj4nOwogY29uc3Qgbj1leC5yZWR1Y2UoKGEseCk9PmEreC5yZWMucGlja3MubGVuZ3RoLDApOwogaCs9YDxkaXYgY2xhc3M9InNtYWxsIj48Yj4ke2V4Lmxlbmd0aH3jg6zjg7zjgrnvvI/mjqjlpajnqbTppqwgJHtufemgrTwvYj48L2Rpdj5gOwogZm9yKGNvbnN0IHtkLHIscmVjfSBvZiBleCl7CiAgaCs9YDxkaXYgY2xhc3M9ImNhbmQiIHN0eWxlPSJib3JkZXItY29sb3I6I2Q5MmQyMCI+PGI+JHtlc2MoZGF5TGFiZWwoZCkpfSAke2VzYyhyLmxhYmVsKX08L2I+IDxzcGFuIGNsYXNzPSJydCIgc3R5bGU9ImJhY2tncm91bmQ6JHtHUkFERV9DT0xPUltyLnVnLmdyYWRlXX0iPiR7ci51Zy5ncmFkZX08L3NwYW4+IDxzcGFuIGNsYXNzPSJzbWFsbCI+JHtlc2Moci5jb3Vyc2UpfeODuyR7ci5ufemgre+8j+S6iOa4rOOBruazouS5seeOhyAke3BjdChyLnVnLnApfSR7ci51Zy5yYXRlIT1udWxsJiZyLnVnLmN1c3RvbT9g77yI44GT44Gu562J57Sa44Gu5a6f57i+ICR7cGN0KHIudWcucmF0ZSl977yJYDoiIn0ke3IuaGFzT2Rkcz8iIjoi77yP44Kq44OD44K65pyq5Y+W5b6XIn08L3NwYW4+YDsKICBpZihyZWMucGlja3MubGVuZ3RoKXtoKz1gPGRpdiBjbGFzcz0ic21hbGwiIHN0eWxlPSJtYXJnaW4tdG9wOjRweCI+JHtyZWMuZm9yY2VkP2A8c3BhbiBjbGFzcz0iY2hpcCBvIj4ke2VzYyhyZWMubGV2ZWwpfTwvc3Bhbj5gOmA8c3BhbiBjbGFzcz0iY2hpcCBiIj4ke2VzYyhyZWMubGV2ZWwpfTwvc3Bhbj5gfTwvZGl2PmArcmVjLnBpY2tzLm1hcChob2xlTGluZUh0bWwpLmpvaW4oIiIpfQogIGVsc2UgaCs9YDxkaXYgY2xhc3M9InNtYWxsIHdhcm4iIHN0eWxlPSJtYXJnaW4tdG9wOjRweCI+5o6o5aWo44Gn44GN44KL56m06aas44GM44GE44G+44Gb44KT77yIJHtlc2MocmVjLmxldmVsKX3vvInjgII8L2Rpdj5gOwogIGgrPSI8L2Rpdj4iOwogfQogcmV0dXJuIGg7Cn0KLyog5rOi5Lmx5bqm44K/44OW77yaU1NT44O7U1Pjga7ooYzjgavjgIHmjqjlpajnqbTppqzjgpLmt7vjgYjjgosgKi8KZnVuY3Rpb24gZXh0cmVtZVJlY0lubGluZShyKXsKIGlmKCFpc0V4dHJlbWUocikpcmV0dXJuIiI7Y29uc3QgcmVjPXJlY29tbWVuZEhvbGUocik7aWYoIXJlYy5waWNrcy5sZW5ndGgpcmV0dXJuIiI7CiByZXR1cm5gPGJyPjxzcGFuIGNsYXNzPSJzbWFsbCI+4pqh5o6o5aWo56m06aas77yaJHtyZWMucGlja3MubWFwKHA9PmA8Yj4ke3Aubm9955WqICR7ZXNjKHAubmFtZSl9PC9iPu+8iOWlvei1sOeOhyR7cGN0KHAucCwwKX3vvIlgKS5qb2luKCLjgIEiKX0ke3JlYy5mb3JjZWQ/Iu+8iOadoeS7tuOCkue3qeOCgeOBpumBuOWHuu+8iSI6IiJ9PC9zcGFuPmA7Cn0KZnVuY3Rpb24gcmVuZGVySG9sZSgpewogY29uc3QgZWw9JCgidkhvbGUiKTtpZighV0suZGF0ZXMubGVuZ3RoKXtlbC5pbm5lckhUTUw9bm9EYXRhKCk7cmV0dXJufQogY29uc3QgSEs9ImtlaWJhX2hvbGVfbW9kZSI7bGV0IGhtPSgkKCJob2xlRm9jdXMiKSYmJCgiaG9sZUZvY3VzIikudmFsdWUpfHwoKCk9Pnt0cnl7cmV0dXJuIGxvY2FsU3RvcmFnZS5nZXRJdGVtKEhLKX1jYXRjaChlKXtyZXR1cm4gbnVsbH19KSgpfHwiU0EiO2lmKCFbIlMiLCJTQSIsImFsbCJdLmluY2x1ZGVzKGhtKSlobT0iU0EiOwogdHJ5e2xvY2FsU3RvcmFnZS5zZXRJdGVtKEhLLGhtKX1jYXRjaChlKXt9CiBsZXQgaD1gPGgyPueptOmmrOWAmeijnDwvaDI+JHtzdHJhdENoaXAoImZvY3VzIil9CiA8ZGl2IGNsYXNzPSJzbWFsbCI+PGI+56m06aas77yd5Lq65rCX44Gu5LiL5L2N44Gu6aasPC9iPu+8iOmgreaVsOOBrue0hDblibLjgojjgorkuIvjgILkvovvvJoxNumgreeri+OBpuOBquOCiTfnlarkurrmsJfku6XkuIvjgIExMumgreeri+OBpuS7peS4i+OBquOCiTXnlarkurrmsJfku6XkuIvvvInjga7kuK3jgafjgIEz552A5Lul5YaF44Gr5YWl44KL56K6546H44GM6auY44GE6aas44CC44CM5b2T44Gf44KK44KE44GZ44GV44CN44Gu55uu5a6J44Gn44CB5Zue5Y+O546H44Gv5Yil44Gn44GZ44CCJHtob2xlUmF0aW5nVGV4dCgpfTwvZGl2PgogPGRpdiBjbGFzcz0icm93IHNtYWxsIj48c2VsZWN0IGlkPSJob2xlRm9jdXMiPjxvcHRpb24gdmFsdWU9IlMiPlPjgaDjgZHvvIjmnIDjgoLlpb3otbDnjofjgYzpq5jjgYTnqbTppqzvvIk8L29wdGlvbj48b3B0aW9uIHZhbHVlPSJTQSI+U+ODu0HvvIjil47nmoTkuK3njofph43oppbvvIk8L29wdGlvbj48b3B0aW9uIHZhbHVlPSJhbGwiPuOBmeOBueOBpu+8iOS4iuS9jTLpoK3vvIk8L29wdGlvbj48L3NlbGVjdD48L2Rpdj4KICR7aG09PT0iUyI/JzxkaXYgY2xhc3M9InNtYWxsIHdhcm4iPuOAjFPjgaDjgZHjgI3jga/ntZ7jgorovrzjgb/jga7ooajnpLrjgafjgZnjgILpgY7ljrvjga7mpJzoqLzvvIjmpJzoqLzjgr/jg5bvvInjga/jgIFT44O7QeOCkuOBvuOBqOOCgeOBn+aIkOe4vuOBp+mbhuioiOOBl+OBpuOBhOOCi+OBn+OCgeOAgVPjgaDjgZHjga7miJDnuL7jga/liKXjgavjga/norroqo3jgafjgY3jgabjgYTjgb7jgZvjgpPjgII8L2Rpdj4nOiIifQogJHtleHRyZW1lU2VjdGlvbkh0bWwoKX0KIDxoMyBzdHlsZT0ibWFyZ2luLXRvcDoxNHB4Ij7lhajjg6zjg7zjgrnjga7nqbTppqzlgJnoo5w8L2gzPmA7CiBmb3IoY29uc3QgZCBvZiBXSy5kYXRlcyl7CiAgaCs9YDxoMz4ke2RheUxhYmVsKGQpfTwvaDM+YDsKICBmb3IoY29uc3QgciBvZiBjYWxjUmFjZXMoZCkpewogICBpZihyLnNraXApY29udGludWU7CiAgIGNvbnN0IGM9cGlja0hvbGUocixobSk7aWYoIWMubGVuZ3RoKWNvbnRpbnVlOwogICBoKz1gPGRpdiBjbGFzcz0iY2FuZCI+PGI+JHtlc2Moci5sYWJlbCl9PC9iPiA8c3BhbiBjbGFzcz0ic21hbGwiPiR7ZXNjKHIuY291cnNlKX3jg7ske3Iubn3poK0ke3IuaGFzT2Rkcz8iIjoi77yI44Kq44OD44K65pyq5Y+W5b6X77yJIn08L3NwYW4+YDsKICAgZm9yKGNvbnN0IHggb2YgYyl7Y29uc3QgaGg9ci5ob3JzZXNbeC5pXTsKICAgIGgrPWA8ZGl2IHN0eWxlPSJtYXJnaW4tdG9wOjZweCI+PGI+JHt4Lm5vfeeVqiAke2VzYyh4Lm5hbWUpfTwvYj4gPHNwYW4gY2xhc3M9InJ0IHIke2hoLnJhdGluZ30iPiR7aGgucmF0aW5nfTwvc3Bhbj4gPHNwYW4gY2xhc3M9InNtYWxsIj7lpb3otbDnjocgJHtoaC5wU3JjP3BjdChoaC5wLDEpKyLvvIjlho3moKHmraPlvozjga7opIfli53norrnjofvvIkiOnBjdCh4LnBjLDEpfSR7eC5vZGQ/YO+8j+WNmOWLnSR7eC5vZGR95YCNKCR7eC5wb3B955Wq5Lq65rCXKWA6IiJ9PC9zcGFuPjxicj4KICAgICA8c3BhbiBjbGFzcz0ic21hbGwiPiR7aGguY2FyZWVyJiZoaC5jYXJlZXIubj9g6YCa566XJHtoaC5jYXJlZXIubn3otbAgM+edgOWGhSR7aGguY2FyZWVyLnQzfeWbnmA6IumAmueul++8muWxpeattOOBquOBlyJ9JHtoaC5yZWNlbnQmJmhoLnJlY2VudC5sZW5ndGg/YO+8j+ebtOi/kSAke2hoLnJlY2VudC5zbGljZSgtNSkuam9pbigiLSIpfeedgGA6IiJ977yP6aiO5omL77yaJHtlc2MoaGguam5hbWV8fCLkuI3mmI4iKX3vvI/oqr/mlZnluKvvvJoke2VzYyhoaC50cmFpbmVyfHwi5LiN5piOIil9JHtoaC50clJhdGUhPW51bGwmJmhoLnRyTj49MjA/YCgz552A5YaFJHtwY3QoaGgudHJSYXRlKX0pYDoiIn08L3NwYW4+PGJyPmArCiAgICAgKHgudGFnc3x8W10pLnNsaWNlKDAsMykubWFwKHQ9PmA8c3BhbiBjbGFzcz0iY2hpcCAke3QuY30iPiR7ZXNjKHQudCl9PC9zcGFuPmApLmpvaW4oIiIpK2A8L2Rpdj5gfQogICBoKz0iPC9kaXY+IjsKICB9CiB9CiBlbC5pbm5lckhUTUw9aDsKIGNvbnN0IHM9JCgiaG9sZUZvY3VzIik7cy52YWx1ZT1obTtzLm9uY2hhbmdlPXJlbmRlckhvbGU7Cn0KCi8qIC0tLSDlhajjg6zjg7zjgrnvvIjppqzjgZTjgajjga7norrnjofjg7vjgqrjg4Pjgrrjg7vmnJ/lvoXlgKTjg7vpqI7miYvjg7voqr/mlZnluKvvvIkgLS0tICovCi8qIC0tLSDppqzloLTpganmgKfvvIjlkIzjgZjoip3jg7vjg4Djg7zjg4jjga7pgY7ljrvmiJDnuL7jgpLjgIHoia/jgajpgZPmgqrjgavliIbjgZHjgabpm4boqIjvvIkgLS0tICovCmZ1bmN0aW9uIGJhYmFBZGQoc3Qscil7CiBpZihyLmZpbmlzaD09bnVsbHx8IXIuZ2MpcmV0dXJuO3N0LmJhYmE9c3QuYmFiYXx8bmV3IE1hcCgpOwogY29uc3Qgaz1yLmhvcnNlKyJ8IityLnN1cmY7bGV0IGE9c3QuYmFiYS5nZXQoayk7aWYoIWEpc3QuYmFiYS5zZXQoayxhPXsxOlswLDBdLDI6WzAsMF19KTsKIGFbci5nY11bMF0rKztpZihyLmZpbmlzaDw9MylhW3IuZ2NdWzFdKyt9CmxldCBCQUJBX1NFTD0wOyAvLyAwPeeZuuihqOOBq+WQiOOCj+OBm+OCiyAxPeiJryAyPemBk+aCqgpjb25zdCBCQUJBX01JTj0zOwpmdW5jdGlvbiBiYWJhTWFyayhbbix0XSl7aWYobjxCQUJBX01JTilyZXR1cm5bIu+8jSIsIiM5OTkiXTtjb25zdCBwPXQvbjsKIHJldHVybiBwPj0uNT9bIuKXjiIsIiNkMzJmMmYiXTpwPj0uMzM/WyLil4siLCIjZTg3MTBhIl06cD49LjI/WyLilrIiLCIjMTU2NWMwIl06WyLilrMiLCIjNzc3Il19CmNvbnN0IGJhYmFDZWxsPShbbix0XSxvbik9PmA8dGQgc3R5bGU9IiR7b24/ImJhY2tncm91bmQ6cmdiYSgyNTUsMTkzLDcsLjIyKSI6IiJ9Ij4ke24/YDxiPiR7TWF0aC5yb3VuZCh0L24qMTAwKX0lPC9iPjxicj48c3BhbiBjbGFzcz0ic21hbGwiPiR7dH0vJHtufei1sDwvc3Bhbj5gOic8c3BhbiBjbGFzcz0ic21hbGwiPuOBquOBlzwvc3Bhbj4nfTwvdGQ+YDsKZnVuY3Rpb24gcmVuZGVyQmFiYSgpewogY29uc3QgZWw9JCgidkJhYmEiKTtpZighV0suZGF0ZXMubGVuZ3RoKXtlbC5pbm5lckhUTUw9bm9EYXRhKCk7cmV0dXJufQogbGV0IGg9YDxoMj7ppqzloLTpganmgKc8L2gyPjxkaXY+5LuK5Zue44Gu6aas5aC0ICR7WyLnmbrooajjgavlkIjjgo/jgZvjgosiLCLoia8iLCLpgZPmgqoiXS5tYXAoKHQsaSk9PmA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgb25jbGljaz0iQkFCQV9TRUw9JHtpfTtyZW5kZXJCYWJhKCkiIHN0eWxlPSJtYXJnaW46MnB4OyR7QkFCQV9TRUw9PT1pPyJmb250LXdlaWdodDpib2xkO291dGxpbmU6MnB4IHNvbGlkIjoiIn0iPiR7dH08L2J1dHRvbj5gKS5qb2luKCIiKX08L2Rpdj48ZGl2IGNsYXNzPSJzbWFsbCI+4peO6KSH5Yud546HNTAl5Lul5LiKIOKXizMzJeS7peS4iiDilrIyMCXku6XkuIog4pazMjAl5pyq5rqAIO+8jSR7QkFCQV9NSU596LWw5pyq5rqA44CC6YGT5oKq44Gv56iN6YeN44O76YeN44O75LiN6Imv44CC5ZCM44GY6Iqd44O744OA44O844OI44Gu5oiQ57i+44Gu44G/44CCPC9kaXY+YDsKIGZvcihjb25zdCBkIG9mIFdLLmRhdGVzKXsKICBoKz1gPGgzPiR7ZGF5TGFiZWwoZCl9PC9oMz5gOwogIGZvcihjb25zdCByIG9mIGNhbGNSYWNlcyhkKSl7CiAgIGlmKHIuc2tpcHx8IXIuY2FyZCljb250aW51ZTsKICAgY29uc3QgZ2M9QkFCQV9TRUx8fGdvaW5nQ2F0KGdvaW5nQ29kZShyLmNhcmQuZ29pbmcpKSxzdXJmPVVFLnN1cmZDb2RlKHIuY2FyZC5zdXJmYWNlKTsKICAgY29uc3Qgcm93cz1yLmhvcnNlcy5tYXAoeD0+e2NvbnN0IGE9KFdLLmJhYmEmJldLLmJhYmEuZ2V0KFVFLm5uKHgubmFtZSkrInwiK3N1cmYpKXx8ezE6WzAsMF0sMjpbMCwwXX0sYz1hW2djfHwxXTsKICAgIHJldHVybnt4LGEsbTpiYWJhTWFyayhjKSxzOmNbMF0+PUJBQkFfTUlOP2NbMV0vY1swXTotMX19KS5zb3J0KChwLHEpPT5nYz9xLnMtcC5zOnAueC5uby1xLngubm8pOwogICBoKz1gPGRldGFpbHM+PHN1bW1hcnk+JHtlc2Moci5sYWJlbCl9IDxzcGFuIGNsYXNzPSJzbWFsbCI+JHtlc2Moci5jb3Vyc2UpfeODuyR7Z2M/R09JTkdfTkFNRVtnY109PT0i6ImvIj8i6ImvIjoi6YGT5oKqIjoi6aas5aC05pyq55m66KGoIn08L3NwYW4+PC9zdW1tYXJ5PjxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7pganmgKc8L3RoPjx0aD7ppqw8L3RoPjx0aD7oia88L3RoPjx0aD7pgZPmgqo8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+YDsKICAgZm9yKGNvbnN0e3gsYSxtfW9mIHJvd3MpaCs9YDx0cj48dGQgc3R5bGU9ImZvbnQtc2l6ZToyMnB4O2NvbG9yOiR7Z2M/bVsxXToiIzk5OSJ9Ij4ke2djP21bMF06Iu+8nyJ9PC90ZD48dGQ+PGI+JHt4Lm5vfTwvYj4gJHtlc2MoeC5uYW1lKX08L3RkPiR7YmFiYUNlbGwoYVsxXSxnYz09PTEpfSR7YmFiYUNlbGwoYVsyXSxnYz09PTIpfTwvdHI+YDsKICAgaCs9IjwvdGJvZHk+PC90YWJsZT48L2Rpdj48L2RldGFpbHM+IjsKICB9CiB9CiBlbC5pbm5lckhUTUw9aDsKfQoKZnVuY3Rpb24gcmVuZGVyUmFjZXMoKXsKIGNvbnN0IGVsPSQoInZSYWNlcyIpO2lmKCFXSy5kYXRlcy5sZW5ndGgpe2VsLmlubmVySFRNTD1ub0RhdGEoKTtyZXR1cm59CiBsZXQgaD0iPGgyPuWFqOODrOODvOOCuTwvaDI+IjsKIGZvcihjb25zdCBkIG9mIFdLLmRhdGVzKXsKICBoKz1gPGgzPiR7ZGF5TGFiZWwoZCl9PC9oMz5gOwogIGZvcihjb25zdCByIG9mIGNhbGNSYWNlcyhkKSl7CiAgIGlmKHIuc2tpcCl7aCs9YDxkaXYgY2xhc3M9InNtYWxsIj4ke2VzYyhyLmxhYmVsKX3vvJoke2VzYyhyLnNraXApfTwvZGl2PmA7Y29udGludWV9CiAgIGNvbnN0IGc9ci51ZzsKICAgaCs9YDxkZXRhaWxzPjxzdW1tYXJ5PiR7ZXNjKHIubGFiZWwpfSA8c3BhbiBjbGFzcz0ic21hbGwiPiR7ZXNjKHIuY291cnNlKX3jg7ske3Iubn3poK08L3NwYW4+IDxzcGFuIGNsYXNzPSJydCIgc3R5bGU9ImJhY2tncm91bmQ6JHtHUkFERV9DT0xPUltnLmdyYWRlXX0iPiR7Zy5ncmFkZX08L3NwYW4+PC9zdW1tYXJ5PjxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7ppqzvvI/pqI7miYvvvI/oqr/mlZnluKs8L3RoPjx0aD7ljZjli508L3RoPjx0aD7opIfli508L3RoPjx0aD7norrnjoc8L3RoPjx0aD5FVjwvdGg+PC90cj48L3RoZWFkPjx0Ym9keT5gOwogICBmb3IoY29uc3QgeCBvZiByLmhvcnNlcy5zbGljZSgpLnNvcnQoKGEsYik9PmIucC1hLnApKQogICAgaCs9YDx0cj48dGQ+PGI+JHt4Lm5vfTwvYj4gJHtlc2MoeC5uYW1lKX0ke3guaG9sZSYmeC5yYXRpbmchPT0iQyI/YCA8c3BhbiBjbGFzcz0icnQgciR7eC5yYXRpbmd9Ij4ke3gucmF0aW5nfTwvc3Bhbj5gOiIifTxicj48c3BhbiBjbGFzcz0ic21hbGwiPiR7eC5qbmFtZT9lc2MoeC5qbmFtZSk6JzxzcGFuIGNsYXNzPSJiYWQiPumojuaJi+S4jeaYjjwvc3Bhbj4nfe+8iCR7eC5qbj49NT8i6YGO5Y67Iit4LmpuKyLpqI7kuZciOiLlsaXmrbTlsJEife+8ie+8jyR7eC50cmFpbmVyP2VzYyh4LnRyYWluZXIpOic8c3BhbiBjbGFzcz0iYmFkIj7oqr/mlZnluKvkuI3mmI48L3NwYW4+J30ke3gudHJSYXRlIT1udWxsJiZ4LnRyTj49MjA/Iu+8iDPnnYDlhoUiK3BjdCh4LnRyUmF0ZSkrIu+8iSI6IiJ9PC9zcGFuPjwvdGQ+PHRkPiR7eC53aW4/eC53aW4udG9GaXhlZCgxKToiLSJ9PC90ZD48dGQ+JHt4LmxvP3gubG8udG9GaXhlZCgxKSsoeC5oaT54LmxvPyLjgJwiK3guaGkudG9GaXhlZCgxKToiIik6Ii0ifTxzcGFuIGNsYXNzPSJzbWFsbCI+JHt4LnNyY3x8IiJ9PC9zcGFuPjwvdGQ+PHRkPiR7cGN0KHgucCl9PC90ZD48dGQ+JHt4LmV2IT1udWxsP2A8YiR7eC5ldj49MS4wNT8nIGNsYXNzPSJnb29kIic6IiJ9PiR7eC5ldi50b0ZpeGVkKDIpfTwvYj5gOiItIn08L3RkPjwvdHI+YDsKICAgaCs9IjwvdGJvZHk+PC90YWJsZT48L2Rpdj48L2RldGFpbHM+IjsKICB9CiB9CiBlbC5pbm5lckhUTUw9aDsKfQoKLyogLS0tIOWPluOCiui+vOOBv+eKtuazge+8iOmgreaVsOODu+mojuaJi+ODu+iqv+aVmeW4q+ODu+OCs+ODvOOCueODu+OCquODg+OCuuOBruiqreOBv+WPluOCiue1kOaenO+8iSAtLS0gKi8KZnVuY3Rpb24gcmVuZGVyU3VtKCl7CiBjb25zdCBlbD0kKCJ2U3VtIik7aWYoIVdLLmRhdGVzLmxlbmd0aCYmIVdLLmRpYWcubGVuZ3RoKXtlbC5pbm5lckhUTUw9bm9EYXRhKCk7cmV0dXJufQogY29uc3QgcnM9YWxsUmFjZXMoKS5maWx0ZXIocj0+IXIuc2tpcCk7CiBjb25zdCBob3JzZXM9cnMucmVkdWNlKChzLHIpPT5zK3IubiwwKSxqbWlzcz1ycy5yZWR1Y2UoKHMscik9PnMrci5ob3JzZXMuZmlsdGVyKGg9PiFoLmpuYW1lKS5sZW5ndGgsMCksdG1pc3M9cnMucmVkdWNlKChzLHIpPT5zK3IuaG9yc2VzLmZpbHRlcihoPT4haC50cmFpbmVyKS5sZW5ndGgsMCk7CiBjb25zdCBqbWF0Y2g9cnMucmVkdWNlKChzLHIpPT5zK3IuaG9yc2VzLmZpbHRlcihoPT5oLmpuPj01KS5sZW5ndGgsMCksaG1hdGNoPXJzLnJlZHVjZSgocyxyKT0+cytyLmhvcnNlcy5maWx0ZXIoaD0+aC5uPj0yKS5sZW5ndGgsMCk7CiBjb25zdCBub0NvdXJzZT1ycy5maWx0ZXIocj0+ci5jb3Vyc2U9PT0i44Kz44O844K55LiN5piOIikubGVuZ3RoLG5PZGRzPXJzLmZpbHRlcihyPT5yLmhhc09kZHMpLmxlbmd0aCxwUmVhbD1ycy5maWx0ZXIocj0+ci5wbGFjZVJlYWw+MCkubGVuZ3RoOwogbGV0IGg9YDxoMj7lj5bjgorovrzjgb/nirbms4E8L2gyPjx0YWJsZT48dGJvZHk+CiA8dHI+PHRkPuino+aekOOBl+OBn+ODrOODvOOCue+8j+WHuui1sOmmrDwvdGQ+PHRkPiR7cnMubGVuZ3RofeODrOODvOOCue+8jyR7aG9yc2VzfemgrTwvdGQ+PC90cj4KIDx0cj48dGQ+6aiO5omL44KS6Kqt44KB44Gq44GL44Gj44Gf6aasPC90ZD48dGQgY2xhc3M9IiR7am1pc3M/ImJhZCI6Imdvb2QifSI+JHtqbWlzc33poK08L3RkPjwvdHI+CiA8dHI+PHRkPuiqv+aVmeW4q+OCkuiqreOCgeOBquOBi+OBo+OBn+mmrDwvdGQ+PHRkIGNsYXNzPSIke3RtaXNzPyJiYWQiOiJnb29kIn0iPiR7dG1pc3N96aCtPC90ZD48L3RyPgogPHRyPjx0ZD7jgrPjg7zjgrnjgpLoqq3jgoHjgarjgYvjgaPjgZ/jg6zjg7zjgrk8L3RkPjx0ZCBjbGFzcz0iJHtub0NvdXJzZT8iYmFkIjoiZ29vZCJ9Ij4ke25vQ291cnNlfTwvdGQ+PC90cj4KIDx0cj48dGQ+44Kq44OD44K644KS5Y+W5b6X44Gn44GN44Gf44Os44O844K5PC90ZD48dGQ+JHtuT2Rkc33vvI8ke3JzLmxlbmd0aH3vvIjopIfli53jga7lrp/jgqrjg4PjgrogJHtwUmVhbH3jg6zjg7zjgrnvvIk8L3RkPjwvdHI+CiA8dHI+PHRkPumBjuWOu+ODh+ODvOOCv+OBqOOBrueFp+WQiO+8iOmmrO+8iTwvdGQ+PHRkPiR7aG1hdGNofe+8jyR7aG9yc2Vzfemgre+8iDLotbDku6XkuIrvvIk8L3RkPjwvdHI+CiA8dHI+PHRkPumBjuWOu+ODh+ODvOOCv+OBqOOBrueFp+WQiO+8iOmojuaJi++8iTwvdGQ+PHRkPiR7am1hdGNofe+8jyR7aG9yc2Vzfemgre+8iDXpqI7kuZfku6XkuIrvvIk8L3RkPjwvdHI+CiA8dHI+PHRkPuWtpue/kuODh+ODvOOCv+OBruacgOe1guaXpTwvdGQ+PHRkPiR7ZXNjKFdLLnN0b3JlSW5mbyYmV0suc3RvcmVJbmZvLmxhc3R8fCItIil9PC90ZD48L3RyPgogPHRyPjx0ZD7ph43opIfjgpLpmaTlpJbjgZfjgZ/jg6zjg7zjgrnvvIhDU1bjgajlj5blvpfjg4fjg7zjgr/vvIk8L3RkPjx0ZD4keyhXSy5zdG9yZUluZm8mJldLLnN0b3JlSW5mby5kdXBzKXx8MH08L3RkPjwvdHI+PC90Ym9keT48L3RhYmxlPmA7CiB7Y29uc3QgY3M9V0suZGF0ZXMuZmxhdE1hcChkPT5XSy5jYXJkc1tkXXx8W10pLGdrPWNzLmZpbHRlcihjPT5nb2luZ0NvZGUoYy5nb2luZyk+MCkubGVuZ3RoLGhzPWNzLmZsYXRNYXAoYz0+Yy5ob3JzZXN8fFtdKSxzaz1ocy5maWx0ZXIoeD0+eC5zaXJlfHx4LmRhbVNpcmUpLmxlbmd0aDsKICBoKz1gPGRpdiBjbGFzcz0ic21hbGwiPummrOWgtOeKtuaFi++8miR7Z2t9LyR7Y3MubGVuZ3RofeODrOODvOOCueOBp+eZuuihqOa4iOOBvyR7Z2s/IiI6Iu+8iOW9k+aXpeOBruacneOBq+eZuuihqOOBleOCjOOBvuOBmeOAguacqueZuuihqOOBruOBqOOBjeOBr+OAgemmrOWgtOOBruebuOaAp+OBr+S9v+OBhOOBvuOBm+OCk++8iSJ977yP6KGA57Wx44KS6Kqt44KB44Gf6aas77yaJHtza30vJHtocy5sZW5ndGh96aCt77yI6JOE56mN44GX44Gf6KGA57WxICR7T2JqZWN0LmtleXMoUEVEKS5sZW5ndGh96aCt77yJJHtocy5sZW5ndGgmJiFzaz8i44CC5Ye66aas6KGo44GL44KJ6KGA57Wx44KS6Kqt44KB44Gm44GE44G+44Gb44KT77yI6Kit5a6a44Gu44CM6Ki65pat5oOF5aCx44KS5L2c44KL44CN44Gu5Ye65Yqb44Gn44CB5a6f6Zqb44Gu44Oa44O844K444Gu5b2i44KS56K66KqN44Gn44GN44G+44GZ77yJIjoiIn08L2Rpdj5gfQogY29uc3Qgc2NyPXJzLmZpbHRlcihyPT5yLnNjcmF0Y2hlZCYmci5zY3JhdGNoZWQubGVuZ3RoKSxqbXA9YWxsUmFjZXMoKS5maWx0ZXIocj0+ci5za2lwJiYv6Zqc5a6zLy50ZXN0KHIuc2tpcCkpOwogaWYoc2NyLmxlbmd0aCloKz1gPGRpdiBjbGFzcz0iYmFubmVyIHduIj7jgqrjg4Pjgrrjga7nhKHjgYTppqzjgpLlj5bmtojjg7vpmaTlpJbjgajjgb/jgarjgZfjgablpJbjgZfjgZ/jg6zjg7zjgrnvvJoke3Njci5tYXAocj0+ZXNjKHIubGFiZWwpKyLvvIgiK3Iuc2NyYXRjaGVkLmpvaW4oIiwiKSsi55Wq77yJIikuam9pbigi77yPIil944CC5a6f6Zqb44Gr5Ye66LWw44GZ44KL6aas44Gq44KJ44CB44Kq44OD44K644Gu5Y+W5b6X5ryP44KM44Gn44GZ44CCPC9kaXY+YDsKIGlmKGptcC5sZW5ndGgpaCs9YDxkaXYgY2xhc3M9InNtYWxsIj7pmpzlrrPjg6zjg7zjgrkgJHtqbXAubGVuZ3RofeS7tuOBr+OAgeW5s+WcsOeUqOOBruODouODh+ODq+OBruOBn+OCgeino+aekOOBruWvvuixoeWkluOBq+OBl+OBpuOBhOOBvuOBmeOAgjwvZGl2PmA7CiBjb25zdCBnYXA9V0suc3RvcmVJbmZvJiZXSy5zdG9yZUluZm8ubGFzdCYmV0suZGF0ZXNbMF0/TWF0aC5yb3VuZCgobmV3IERhdGUoV0suZGF0ZXNbMF0pLW5ldyBEYXRlKFdLLnN0b3JlSW5mby5sYXN0KSkvODY0ZTUpOm51bGw7CiBpZihnYXAhPW51bGwmJmdhcD4xMCloKz1gPGRpdiBjbGFzcz0iYmFubmVyIHduIj7mnIDmlrDjga7miJDnuL7jgYwke2dhcH3ml6XliIblhaXjgaPjgabjgYTjgb7jgZvjgpPjgILjgIzikaEg6YGO5Y6744Os44O844K544KS5Y+W5b6X44GZ44KL44CN44KS5oq844GX44Gm44GL44KJ44CB44KC44GG5LiA5bqm5LqI5oOz44GX44Gm44GP44Gg44GV44GE44CCPC9kaXY+YDsKIGlmKHJzLmxlbmd0aCYmaG1hdGNoPGhvcnNlcyouNCloKz0nPGRpdiBjbGFzcz0iYmFubmVyIHduIj7pgY7ljrvjg4fjg7zjgr/jgajnhaflkIjjgafjgY3jgZ/ppqzjgYzlsJHjgarjgoHjgafjgZnjgILoi6Xpp5LmiKbkuK3lv4Pjga7ml6Xjga/mraPluLjjgafjgZnjgYzjgIHjgZ3jgYbjgafjgarjgZHjgozjgbDppqzlkI3jga7ooajoqJjjgYzlkIjjgaPjgabjgYTjgarjgYTlj6/og73mgKfjgYzjgYLjgorjgb7jgZnjgII8L2Rpdj4nOwogY29uc3Qgb249V0sub2Rkc05vdGVzfHx7fTsKIGlmKE9iamVjdC5rZXlzKG9uKS5sZW5ndGgpe2grPWA8aDM+44Kq44OD44K65Y+W5b6X44Gu5YaF6KizPC9oMz48ZGl2IGNsYXNzPSJzdGF0dXMiPiR7V0suZGF0ZXMubWFwKGQ9PmAke2RheUxhYmVsKGQpfVxuJHsob25bZF18fFtdKS5tYXAoZXNjKS5qb2luKCJcbiIpfWApLmpvaW4oIlxuXG4iKX08L2Rpdj5gfQogaCs9YDxoMz7plovlgqzloLTjgZTjgag8L2gzPjxkaXYgY2xhc3M9IndyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD7plovlgqzloLQ8L3RoPjx0aD7jg6zjg7zjgrk8L3RoPjx0aD7nirbmhYs8L3RoPjwvdHI+PC90aGVhZD48dGJvZHk+YDsKIGZvcihjb25zdCB4IG9mIFdLLmRpYWcpewogIGNvbnN0IHByb2JzPVtdO2lmKHguZXJyKXByb2JzLnB1c2goeC5lcnIpO2lmKHguYmFkKXByb2JzLnB1c2goYOWHuui1sOmmrOOCkuiqreOCgeOBquOBhOODrOODvOOCuSAke3guYmFkfWApO3Byb2JzLnB1c2goLi4uKHguaXNzdWVzfHxbXSkpOwogIGgrPWA8dHI+PHRkPiR7ZXNjKGRheUxhYmVsKHguZCkpfSAke2VzYyh4Lm5hbWUpfTwvdGQ+PHRkPiR7eC5va30vJHt4LnJhY2VzfTwvdGQ+PHRkIHN0eWxlPSJ0ZXh0LWFsaWduOmxlZnQiPiR7cHJvYnMubGVuZ3RoP2A8c3BhbiBjbGFzcz0iYmFkIHNtYWxsIj4ke3Byb2JzLm1hcChlc2MpLmpvaW4oIjxicj4iKX08L3NwYW4+YDonPHNwYW4gY2xhc3M9Imdvb2QiPuWVj+mhjOOBquOBlzwvc3Bhbj4nfSR7eC5jb2RlP2AgPGJ1dHRvbiBjbGFzcz0ibWluaSBzdWIiIGRhdGEtcmw9IiR7ZXNjKHguZCl9fCR7ZXNjKHguY29kZSl9fCR7ZXNjKHgubmFtZSl9Ij7lho3lj5blvpc8L2J1dHRvbj5gOiIifTwvdGQ+PC90cj5gOwogfQogaCs9IjwvdGJvZHk+PC90YWJsZT48L2Rpdj4iOwogZWwuaW5uZXJIVE1MPWg7CiBlbC5xdWVyeVNlbGVjdG9yQWxsKCJidXR0b25bZGF0YS1ybF0iKS5mb3JFYWNoKGI9PmIub25jbGljaz1hc3luYygpPT57CiAgY29uc3QgW2QsY29kZSxuYW1lXT1iLmRhdGFzZXQucmwuc3BsaXQoInwiKTtiLmRpc2FibGVkPXRydWU7d2tNc2coYCR7ZH0gJHtuYW1lfSDjgpLlho3lj5blvpfkuK3igKZgKTsKICB0cnl7YXdhaXQgbG9hZFZlbnVlSW50byhiYXNlVXJsKCksZCx7dmVudWVDb2RlOmNvZGUsdmVudWVOYW1lOm5hbWV9KTthd2FpdCBmZXRjaE9kZHNEYXRlKGJhc2VVcmwoKSxkKTthd2FpdCBjYWxjV2Vla2VuZCgpO3JlbmRlckFsbCgpO3drTXNnKCLlho3lj5blvpfjgZfjgb7jgZfjgZ8iKX0KICBjYXRjaChlKXt3a01zZygi5YaN5Y+W5b6X44Ko44Op44O877yaIitlLm1lc3NhZ2UpfQogfSk7Cn0KCi8qID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PQogKiDmk43kvZwKICogPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PSAqLwpmdW5jdGlvbiBzaG93VGFiKHQpe2RvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoIi52aWV3IikuZm9yRWFjaCh2PT52LmNsYXNzTGlzdC50b2dnbGUoIm9uIix2LmlkPT09dCkpO2RvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoIiN0YWJzIGJ1dHRvbiIpLmZvckVhY2goYj0+Yi5jbGFzc0xpc3QudG9nZ2xlKCJvbiIsYi5kYXRhc2V0LnRhYj09PXQpKX0KZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbCgiI3RhYnMgYnV0dG9uIikuZm9yRWFjaChiPT5iLm9uY2xpY2s9KCk9PnNob3dUYWIoYi5kYXRhc2V0LnRhYikpOwokKCJ1cFJ1biIpLm9uY2xpY2s9YXN5bmMoKT0+ewogJCgidXBSdW4iKS5kaXNhYmxlZD10cnVlOyQoInVwT3V0IikudGV4dENvbnRlbnQ9IuaknOiovOS4reKApu+8iOaVsOWIhuOBi+OBi+OCiuOBvuOBme+8iSI7CiB0cnl7CiAgY29uc3Qgcj1hd2FpdCBydW5VcHNldEZpdCh7c3RhcnQ6JCgidXBTdGFydCIpLnZhbHVlfHwiMjAyMS0wMS0wMSJ9KTsKICAkKCJ1cE91dCIpLmlubmVySFRNTD11cHNldFJlcG9ydChyKTsKICBpZihyLm1vZGVsKXtsb2NhbFN0b3JhZ2Uuc2V0SXRlbShVUEtFWSxKU09OLnN0cmluZ2lmeShyLm1vZGVsKSk7bW9kZWxzVG9NZXRhKCk7aWYoV0suZGF0ZXMubGVuZ3RoKXthd2FpdCBjYWxjV2Vla2VuZCgpO3JlbmRlckFsbCgpfX0KIH1jYXRjaChlKXtidXN5KGZhbHNlKTskKCJ1cE91dCIpLmlubmVySFRNTD1gPHNwYW4gY2xhc3M9ImJhZCI+5qSc6Ki844Ko44Op44O877yaJHtlc2MoZS5tZXNzYWdlfHxlKX08L3NwYW4+YH0KIGZpbmFsbHl7JCgidXBSdW4iKS5kaXNhYmxlZD1mYWxzZX0KfTsKJCgidXBDbGVhciIpLm9uY2xpY2s9YXN5bmMoKT0+e2xvY2FsU3RvcmFnZS5yZW1vdmVJdGVtKFVQS0VZKTttb2RlbHNUb01ldGEoKTskKCJ1cE91dCIpLnRleHRDb250ZW50PSLmqJnmupbjg6Ljg4fjg6vjgavmiLvjgZfjgb7jgZfjgZ/jgIIiO2lmKFdLLmRhdGVzLmxlbmd0aCl7YXdhaXQgY2FsY1dlZWtlbmQoKTtyZW5kZXJBbGwoKX19OwokKCJwbFJ1biIpLm9uY2xpY2s9YXN5bmMoKT0+ewogJCgicGxSdW4iKS5kaXNhYmxlZD10cnVlOyQoInBsT3V0IikudGV4dENvbnRlbnQ9IuaknOiovOS4reKApu+8iOaVsOWIhuOBi+OBi+OCiuOBvuOBme+8iSI7CiB0cnl7CiAgY29uc3Qgcj1hd2FpdCBydW5QbGFjZUZpdCh7c3RhcnQ6JCgicGxTdGFydCIpLnZhbHVlfHwiMjAxOS0wMS0wMSJ9KTsKICAkKCJwbE91dCIpLmlubmVySFRNTD1wbGFjZVJlcG9ydChyKTsKICBpZihyLm1vZGVsKWxvY2FsU3RvcmFnZS5zZXRJdGVtKFBMS0VZLEpTT04uc3RyaW5naWZ5KHIubW9kZWwpKTtlbHNlIGlmKCFyLmVycm9yKWxvY2FsU3RvcmFnZS5yZW1vdmVJdGVtKFBMS0VZKTsKICBtb2RlbHNUb01ldGEoKTsKICBpZighci5lcnJvciYmV0suZGF0ZXMubGVuZ3RoKXthd2FpdCBjYWxjV2Vla2VuZCgpO3JlbmRlckFsbCgpfQogfWNhdGNoKGUpe2J1c3koZmFsc2UpOyQoInBsT3V0IikuaW5uZXJIVE1MPWA8c3BhbiBjbGFzcz0iYmFkIj7mpJzoqLzjgqjjg6njg7zvvJoke2VzYyhlLm1lc3NhZ2V8fGUpfTwvc3Bhbj5gfQogZmluYWxseXskKCJwbFJ1biIpLmRpc2FibGVkPWZhbHNlfQp9OwokKCJwbENsZWFyIikub25jbGljaz1hc3luYygpPT57bG9jYWxTdG9yYWdlLnJlbW92ZUl0ZW0oUExLRVkpO21vZGVsc1RvTWV0YSgpOyQoInBsT3V0IikudGV4dENvbnRlbnQ9Iuaomea6luOBq+aIu+OBl+OBvuOBl+OBn+OAgiI7aWYoV0suZGF0ZXMubGVuZ3RoKXthd2FpdCBjYWxjV2Vla2VuZCgpO3JlbmRlckFsbCgpfX07CiQoIndrR28iKS5vbmNsaWNrPXdlZWtlbmRHbzsKJCgiYWxsR28iKS5vbmNsaWNrPWFsbEluT25lOwokKCJhbGxGaXQiKS5vbmNsaWNrPWFsbEZpdDsKJCgid2tPZGRzIikub25jbGljaz1vZGRzT25seTsKJCgiYmtPbmUiKS5vbmNsaWNrPWFzeW5jKCk9PnsKIGlmKEJLLmJ1c3kpcmV0dXJuOwogaWYoIUJLLnBhc3N8fEJLLnBhc3MubGVuZ3RoPDgpewogIGNvbnN0IHA9cHJvbXB0KCLjg5Djg4Pjgq/jgqLjg4Pjg5fnlKjjga7jg5Hjgrnjg5Xjg6zjg7zjgrrvvIg45paH5a2X5Lul5LiK77yJ44KS5rG644KB44Gm5YWl5Yqb44GX44Gm44GP44Gg44GV44GE44CC5b6p5YWD44Gu44Go44GN44Gr44KC5ZCM44GY44KC44Gu44GM5b+F6KaB44Gn44GZ44CCIik7CiAgaWYoIXApcmV0dXJuO0JLLnBhc3M9cC50cmltKCk7QksuaWQ9IiI7YmtTYXZlU2V0dGluZ3MoKTskKCJia1Bhc3MiKS52YWx1ZT1CSy5wYXNzOwogIGlmKEJLLnBhc3MubGVuZ3RoPDgpe2JrTXNnKCLjg5Hjgrnjg5Xjg6zjg7zjgrrjga845paH5a2X5Lul5LiK44Gr44GX44Gm44GP44Gg44GV44GE44CCIix0cnVlKTtyZXR1cm59CiB9CiBhd2FpdCBydW5CYWNrdXAoZmFsc2UpOwp9OwokKCJkYmdHbyIpLm9uY2xpY2s9YXN5bmMoKT0+ewogY29uc3Qgb3V0PSQoImRiZ091dCIpLGJhc2U9YmFzZVVybCgpOwogaWYoIVdLLmRhdGVzLmxlbmd0aCl7b3V0LnZhbHVlPSLlhYjjgavjgIzikaAg5LuK6YCx5pyr44Gu44Os44O844K544KS5Y+W5b6X44GX44Gm5LqI5oOz44GZ44KL44CN44KS5oq844GX44Gm44GP44Gg44GV44GE44CCIjtyZXR1cm59CiBvdXQudmFsdWU9IuiouuaWreS4reKApiI7JCgiZGJnR28iKS5kaXNhYmxlZD10cnVlO2NvbnN0IGxpbmVzPVtg5Y+W5b6X5pelICR7V0suZGF0ZXMuam9pbigiLCIpfWBdOwogdHJ5ewogIGZvcihjb25zdCBkIG9mIFdLLmRhdGVzKXsKICAgY29uc3QgY29kZXM9Wy4uLm5ldyBTZXQoKFdLLmNhcmRzW2RdfHxbXSkubWFwKHI9PlN0cmluZyhyLnZlbnVlQ29kZXx8IiIpLnBhZFN0YXJ0KDIsIjAiKSkpXS5maWx0ZXIoQm9vbGVhbik7CiAgIGZvcihjb25zdCB2IG9mIGNvZGVzKXsKICAgIGNvbnN0IHJzPVdLLmNhcmRzW2RdLmZpbHRlcihyPT5TdHJpbmcoci52ZW51ZUNvZGV8fCIiKS5wYWRTdGFydCgyLCIwIik9PT12KTsKICAgIGNvbnN0IHE9cnMubWFwKHI9PnIucXVhbGl0eSkuZmlsdGVyKEJvb2xlYW4pOwogICAgbGluZXMucHVzaChgXG7ilqAke2R9IOmWi+WCrOWgtCR7dn3vvIgke3JzWzBdPy52ZW51ZU5hbWV8fCIife+8ieODrOODvOOCuSR7cnMubGVuZ3Rofe+8j+OCs+ODvOOCueS4jeaYjiR7cnMuZmlsdGVyKHI9PiEoci5zdXJmYWNlJiZyLmRpc3RhbmNlKSkubGVuZ3Rofe+8j+mojuaJi+asoCR7cS5yZWR1Y2UoKHMseCk9PnMrKHguaG9yc2VzLXguam9ja2V5RmlsbGVkKSwwKX3vvI/oqr/mlZnluKvmrKAke3EucmVkdWNlKChzLHgpPT5zKyh4LmhvcnNlcy14LnRyYWluZXJGaWxsZWQpLDApfWApOwogICAgY29uc3QgYmFkPXJzLmZpbmQocj0+ci5xdWFsaXR5JiYhci5xdWFsaXR5Lm9rKXx8cnNbMF0scm49KGJhZCYmYmFkLnJhY2VOdW1iZXIpfHwxO2xpbmVzLnB1c2goYO+8iOWVj+mhjOOBruOBguOCi+ODrOODvOOCuSAke3JufVIg44KS6Kq/44G544G+44GZ77yJYCk7dHJ5e2NvbnN0IHg9YXdhaXQgZmV0Y2hKU09OKGAke2Jhc2V9L2RlYnVnLWVudHJ5P2RhdGU9JHtkfSZ2ZW51ZT0ke3Z9JnJhY2U9JHtybn1gLFsxNTAwXSk7ZGVsZXRlIHgub2s7bGluZXMucHVzaChKU09OLnN0cmluZ2lmeSh4KSl9Y2F0Y2goZSl7bGluZXMucHVzaCgi6Ki65pat44Ko44Op44O877yaIitlLm1lc3NhZ2UpfQogICB9CiAgfQogfWZpbmFsbHl7JCgiZGJnR28iKS5kaXNhYmxlZD1mYWxzZX0KIG91dC52YWx1ZT1saW5lcy5qb2luKCJcbiIpOwp9OwokKCJvZGRzRGJnIikub25jbGljaz1hc3luYygpPT57CiBjb25zdCBvdXQ9JCgib2Rkc091dCIpLGJhc2U9YmFzZVVybCgpOwogaWYoIVdLLmRhdGVzLmxlbmd0aCl7b3V0LnZhbHVlPSLlhYjjgavjgIzikaAg5LuK6YCx5pyr44Gu44Os44O844K544KS5Y+W5b6X44GX44Gm5LqI5oOz44GZ44KL44CN44KS5oq844GX44Gm44GP44Gg44GV44GE44CCIjtyZXR1cm59CiBvdXQudmFsdWU9IuiouuaWreS4reKApiI7JCgib2Rkc0RiZyIpLmRpc2FibGVkPXRydWU7CiBjb25zdCBMPVtg5pmC5Yi7ICR7bmV3IERhdGUoRGF0ZS5ub3coKSs5KjM2MDBlMykudG9JU09TdHJpbmcoKS5zbGljZSgwLDE2KS5yZXBsYWNlKCJUIiwiICIpfe+8iOaXpeacrOaZgumWk++8iWBdOwogdHJ5ewogIGZvcihjb25zdCBkIG9mIFdLLmRhdGVzKXsKICAgY29uc3QgY3M9V0suY2FyZHNbZF18fFtdLHZzPVsuLi5uZXcgU2V0KGNzLm1hcChjPT5TdHJpbmcoYy52ZW51ZUNvZGV8fCIiKS5wYWRTdGFydCgyLCIwIikpKV0uZmlsdGVyKEJvb2xlYW4pOwogICBmb3IoY29uc3QgdiBvZiB2cyl7CiAgICBjb25zdCBycz1jcy5maWx0ZXIoYz0+U3RyaW5nKGMudmVudWVDb2RlfHwiIikucGFkU3RhcnQoMiwiMCIpPT09dik7CiAgICBjb25zdCBnb3Q9cnMuZmlsdGVyKGM9PldLLm9kZHNbcmtleShkLGMpXSkubWFwKGM9PmMucmFjZU51bWJlcikuam9pbigiLCIpLGxpbms9cnMuZmlsdGVyKGM9PmMub2Rkc0NuYW1lKS5tYXAoYz0+Yy5yYWNlTnVtYmVyKS5qb2luKCIsIik7CiAgICBMLnB1c2goYFxu4pagJHtkfSAke1ZFTlVFW3ZdfHx2fe+8muODrOODvOOCuSR7cnMubGVuZ3Rofe+8j+WHuummrOihqOOBq+OCquODg+OCuuOBuOOBruODquODs+OCr+OBguOCiiBbJHtsaW5rfHwi44Gq44GXIn1d77yP44Kq44OD44K65Y+W5b6X5riI44G/IFske2dvdHx8IuOBquOBlyJ9XWApOwogICAgdHJ5e2NvbnN0IHg9YXdhaXQgZmV0Y2hKU09OKGAke2Jhc2V9L2pyYS1vZGRzLWxpbmtzP2RhdGU9JHtkfSZ2ZW51ZT0ke3Z9YCxbMTUwMF0pOwogICAgIEwucHVzaChgICDjgqrjg4PjgrrnlLvpnaLjga7jg6Hjg4vjg6Xjg7zjgavjgYLjgovjg6zjg7zjgrkgWyR7KHgubGlua3N8fFtdKS5tYXAoeT0+eS5yYWNlTm8pLmpvaW4oIiwiKXx8IuOBquOBlyJ9XWApOwogICAgIGZvcihjb25zdCBnIG9mICh4LmRpYWd8fFtdKSlMLnB1c2goIiAgIitKU09OLnN0cmluZ2lmeSh7c3RlcDpnLnN0ZXAsbGVuOmcuaHRtbExlbmd0aCxuOmcuY25hbWVzLGtpbmRzOmcua2luZHMsbWVudXM6Zy5tZW51cyxyYWNlczpnLnJhY2VzLGVycjpnLmVycm9yLHNhbXBsZTooZy5zYW1wbGV8fFtdKS5zbGljZSgwLDMpfSkpOwogICAgfWNhdGNoKGUpe0wucHVzaCgiICDjg6Hjg4vjg6Xjg7zlj5blvpfjgqjjg6njg7zvvJoiK2UubWVzc2FnZSl9CiAgIH0KICB9CiB9ZmluYWxseXskKCJvZGRzRGJnIikuZGlzYWJsZWQ9ZmFsc2V9CiBvdXQudmFsdWU9TC5qb2luKCJcbiIpOwp9OwokKCJvZGRzQ29weSIpLm9uY2xpY2s9YXN5bmMoKT0+e2NvbnN0IHQ9JCgib2Rkc091dCIpLnZhbHVlO3RyeXthd2FpdCBuYXZpZ2F0b3IuY2xpcGJvYXJkLndyaXRlVGV4dCh0KTskKCJvZGRzQ29weSIpLnRleHRDb250ZW50PSLjgrPjg5Tjg7zjgZfjgb7jgZfjgZ8ifWNhdGNoKGUpeyQoIm9kZHNPdXQiKS5zZWxlY3QoKTthbGVydCgi6YG45oqe44GX44G+44GX44Gf44CC44Kz44OU44O844GX44Gm44GP44Gg44GV44GE44CCIil9fTsKJCgiZGJnQ29weSIpLm9uY2xpY2s9YXN5bmMoKT0+e2NvbnN0IHQ9JCgiZGJnT3V0IikudmFsdWU7dHJ5e2F3YWl0IG5hdmlnYXRvci5jbGlwYm9hcmQud3JpdGVUZXh0KHQpOyQoImRiZ0NvcHkiKS50ZXh0Q29udGVudD0i44Kz44OU44O844GX44G+44GX44GfIn1jYXRjaChlKXskKCJkYmdPdXQiKS5zZWxlY3QoKTthbGVydCgi6YG45oqe44GX44G+44GX44Gf44CC44Kz44OU44O844GX44Gm44GP44Gg44GV44GE44CCIil9fTsKJCgiZmlsZSIpLm9uY2hhbmdlPWU9Pntjb25zdCBmPWUudGFyZ2V0LmZpbGVzWzBdO2lmKGYpaW1wb3J0RmlsZShmKTtlLnRhcmdldC52YWx1ZT0iIn07CgovKiA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0KICog44Op44OD44OX44O76YCa6YGO6aCG5L2N44Gu5Y+W44KK55u044GX77yI5Y+W5b6X5riI44G/44Gu5pel44KS44CB5paw44GX44GE6aCF55uu44Gk44GN44Gn5Y+W44KK55u044GZ77yJCiAqID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0gKi8KYXN5bmMgZnVuY3Rpb24gbGFwUmVmZXRjaChkZXBzLG9wdHMpewogb3B0cz1vcHRzfHx7fTsKIGNvbnN0IEQ9T2JqZWN0LmFzc2lnbih7aWRiQWxsLGlkYlB1dCxtZXRhR2V0LG1ldGFQdXQsZmV0Y2hEYXl9LGRlcHN8fHt9KTsKIGNvbnN0IGJhc2U9YmFzZVVybCgpLGE9JCgibGFwU3RhcnQiKS52YWx1ZXx8IjIwMjMtMDEtMDEiLHlkPWpzdFllc3RlcmRheSgpLG1zZz10PT57JCgibGFwU3RhdHVzIikuaW5uZXJIVE1MPXR9OwogU1NUT1A9ZmFsc2U7U1lOQ0lORz10cnVlOyQoImxhcEdvIikuZGlzYWJsZWQ9dHJ1ZTskKCJzeW5jU3RvcCIpLmRpc2FibGVkPWZhbHNlOwogY29uc3Qgc3Q9e2RheXM6MCxyYWNlczowLGxhcHM6MCxjb3JuZXJzOjAsaG9yc2VzOjAsZmFpbDpbXSxza2lwcGVkOjAsdDA6RGF0ZS5ub3coKSxub2RhdGE6ZmFsc2Usc3RvcHBlZDpmYWxzZX07bGV0IGNvbnNlYz0wLHRvdGFsPTA7CiB0cnl7CiAgY29uc3QgZmlsZXM9KGF3YWl0IEQuaWRiQWxsKCkpLmZpbHRlcihmPT5mLmxpdmUmJihmLnJvd3N8fFtdKS5sZW5ndGgmJmYuZGF0ZT49YSYmZi5kYXRlPD15ZCkuc29ydCgoeCx5KT0+eC5kYXRlPHkuZGF0ZT8tMToxKTsKICBjb25zdCB0b2RvPVtdOwogIGZvcihjb25zdCBmIG9mIGZpbGVzKXtpZihmLnJvd3Muc29tZShyPT5BcnJheS5pc0FycmF5KHIubGFwKSYmci5sYXAubGVuZ3RoKXx8YXdhaXQgRC5tZXRhR2V0KCJsYXBkb25lOiIrZi5kYXRlKSl7c3Quc2tpcHBlZCsrO2NvbnRpbnVlfXRvZG8ucHVzaChmLmRhdGUpfQogIHRvZG8uc29ydCgpLnJldmVyc2UoKTsgICAvLyDmlrDjgZfjgYTml6XjgYvjgonpoIbjgavvvIjmnIDov5Hjga7jg4fjg7zjgr/jgbvjganjgIHkuojmg7PjgavlirnjgY/jgZ/jgoHvvIkKICBjb25zdCByZW1haW5pbmdBbGw9dG9kby5sZW5ndGg7aWYob3B0cy5saW1pdCYmdG9kby5sZW5ndGg+b3B0cy5saW1pdCl0b2RvLmxlbmd0aD1vcHRzLmxpbWl0OwogIHN0LnJlbWFpbmluZz1yZW1haW5pbmdBbGw7dG90YWw9dG9kby5sZW5ndGg7CiAgaWYoIXRvdGFsKXttc2coYOWPluOCiuebtOOBmeaXpeOBr+OBguOCiuOBvuOBm+OCk++8iCR7YX3ku6XpmY3jga4ke2ZpbGVzLmxlbmd0aH3ml6Xjga/jgIHjgZnjgbnjgabjg6njg4Pjg5fjg7vpgJrpgY7poIbkvY3jgaTjgY3jgafjgZnvvInjgIJgKTtyZXR1cm59CiAgZm9yKGxldCBpPTA7aTx0b2RvLmxlbmd0aDtpKyspewogICBpZihTU1RPUClicmVhaztjb25zdCBkPXRvZG9baV0sZWw9TWF0aC5yb3VuZCgoRGF0ZS5ub3coKS1zdC50MCkvMTAwMCk7CiAgIG1zZyhgJHtkfe+8iCR7aSsxfS8ke3RvdGFsfeaXpe+8ieOCkuWPluW+l+S4reKAplxu5Y+W44KK55u044GXJHtzdC5kYXlzfeaXpe+8j+ODqeODg+ODl+OCkuiqreOCgeOBn+ODrOODvOOCuSAke3N0LmxhcHN9LyR7c3QucmFjZXN977yP5aSx5pWXJHtzdC5mYWlsLmxlbmd0aH3vvI/ntYzpgY4ke01hdGguZmxvb3IoZWwvNjApfeWIhiR7ZWwlNjB956eSYCk7CiAgIHRyeXsKICAgIGNvbnN0IHI9YXdhaXQgRC5mZXRjaERheShiYXNlLGQpOwogICAgaWYoci5mYWlsZWROKXtzdC5mYWlsLnB1c2goYCR7ZH3vvIgke3IuZmFpbGVkTn1S5aSx5pWX77yJYCk7aWYoKytjb25zZWM+PTMpe3N0LnN0b3BwZWQ9dHJ1ZTtTU1RPUD10cnVlfWNvbnRpbnVlfQogICAgY29uc3Qgcmlkcz1uZXcgU2V0KHIucm93cy5tYXAoeD0+eC5yYWNlSWQpKSxsYXBSYWNlcz1uZXcgU2V0KHIucm93cy5maWx0ZXIoeD0+QXJyYXkuaXNBcnJheSh4LmxhcCkmJngubGFwLmxlbmd0aCkubWFwKHg9PngucmFjZUlkKSk7CiAgICBjb25zdCBjb3JuZXJIb3JzZXM9ci5yb3dzLmZpbHRlcih4PT5BcnJheS5pc0FycmF5KHguY29ybmVyKSYmeC5jb3JuZXIubGVuZ3RoPj0yKS5sZW5ndGg7CiAgICBhd2FpdCBELmlkYlB1dChgbGl2ZToke2R9YCx7bGl2ZTp0cnVlLGRhdGU6ZCxyb3dzOnIucm93c30pOwogICAgaWYobGFwUmFjZXMuc2l6ZXx8Y29ybmVySG9yc2VzKWF3YWl0IEQubWV0YVB1dCgibGFwZG9uZToiK2QsdHJ1ZSk7CiAgICBzdC5kYXlzKys7c3QucmFjZXMrPXJpZHMuc2l6ZTtzdC5sYXBzKz1sYXBSYWNlcy5zaXplO3N0LmNvcm5lcnMrPWNvcm5lckhvcnNlcztzdC5ob3JzZXMrPXIucm93cy5sZW5ndGg7Y29uc2VjPTA7CiAgICBpZihzdC5kYXlzPj0yJiZzdC5sYXBzPT09MCYmc3QuY29ybmVycz09PTApe3N0Lm5vZGF0YT10cnVlO1NTVE9QPXRydWV9CiAgIH1jYXRjaChlKXtzdC5mYWlsLnB1c2goYCR7ZH3vvJoke2UubWVzc2FnZX1gKTtpZigrK2NvbnNlYz49Myl7c3Quc3RvcHBlZD10cnVlO1NTVE9QPXRydWV9fQogICBhd2FpdCBzbGVlcCg0MDApOwogIH0KIH1jYXRjaChlKXtzdC5mYWlsLnB1c2goU3RyaW5nKGUubWVzc2FnZXx8ZSkpfQogZmluYWxseXsKICBTWU5DSU5HPWZhbHNlO1NUT1JFPW51bGw7U1RPUkVfS0VZPSIiOyQoImxhcEdvIikuZGlzYWJsZWQ9ZmFsc2U7JCgic3luY1N0b3AiKS5kaXNhYmxlZD10cnVlOwogIGNvbnN0IHJhdGU9KHgseSk9Pnk/TWF0aC5yb3VuZCh4L3kqMTAwKSsiJSI6Ii0iOwogIGxldCBoPWAke3N0Lm5vZGF0YT8nPHNwYW4gY2xhc3M9ImJhZCI+44Op44OD44OX44KC6YCa6YGO6aCG5L2N44KC6Kqt44KB44G+44Gb44KT44Gn44GX44Gf44CC5Lit5pat44GX44G+44GX44Gf44CCPC9zcGFuPlxu44CM6Kqt44G/5Y+W44KK44Gu6Ki65pat44CN44KS5oq844GX44CB5Ye644Gf5paH56ug44KS6LK844Gj44Gm44GP44Gg44GV44GE44CCXG4nOihzdC5zdG9wcGVkPyLpgKPntprjgZfjgablpLHmlZfjgZfjgZ/jgZ/jgoHkuK3mlq3jgZfjgb7jgZfjgZ/jgILlsJHjgZfmmYLplpPjgpLjgYrjgYTjgabjgIHjgoLjgYbkuIDluqbmirzjgZfjgabjgY/jgaDjgZXjgYTjgIJcbiI6KFNTVE9QPyLlgZzmraLjgZfjgb7jgZfjgZ/jgIIiOiLlrozkuobjgIIiKSl9YDsKICBoKz1g5Y+W44KK55u044GXICR7c3QuZGF5c33ml6XvvI8ke3N0LnJhY2VzLnRvTG9jYWxlU3RyaW5nKCl944Os44O844K577yI5L+d5a2Y5riI44G/44Gn44K544Kt44OD44OXICR7c3Quc2tpcHBlZH3ml6XvvIlcbuODqeODg+ODl+OCkuiqreOCgeOBn+ODrOODvOOCue+8miR7c3QubGFwcy50b0xvY2FsZVN0cmluZygpfS8ke3N0LnJhY2VzLnRvTG9jYWxlU3RyaW5nKCl977yIJHtyYXRlKHN0LmxhcHMsc3QucmFjZXMpfe+8iVxu6YCa6YGO6aCG5L2N44KS6Kqt44KB44Gf6aas77yaJHtzdC5jb3JuZXJzLnRvTG9jYWxlU3RyaW5nKCl9LyR7c3QuaG9yc2VzLnRvTG9jYWxlU3RyaW5nKCl977yIJHtyYXRlKHN0LmNvcm5lcnMsc3QuaG9yc2VzKX3vvIlgOwogIGlmKChzdC5yZW1haW5pbmd8fDApPnN0LmRheXMpaCs9YFxu5pyq5a6f5pa977ya44GC44Go57SEJHtzdC5yZW1haW5pbmctc3QuZGF5c33ml6XvvIjjgIzikaMg44Gc44KT44G244GK44G+44GL44Gb44CN44KS5oq844GZ44Gf44Gz44Gr44CB5paw44GX44GE5pel44GL44KJ6aCG44Gr5Y+W44KK55u044GX44G+44GZ77yJYDsKICBpZihzdC5mYWlsLmxlbmd0aCloKz1gXG48c3BhbiBjbGFzcz0id2FybiI+5aSx5pWXICR7c3QuZmFpbC5sZW5ndGh95Lu277yaJHtlc2Moc3QuZmFpbC5zbGljZSgwLDQpLmpvaW4oIuOAgSIpKX0ke3N0LmZhaWwubGVuZ3RoPjQ/IiDigKYiOiIife+8iOOCguOBhuS4gOW6puaKvOOBmeOBqOOAgeaui+OCiuOBoOOBkee2muOBjeOBi+OCie+8iTwvc3Bhbj5gOwogIG1zZyhoKTt0cnl7YXdhaXQgc2hvd1N0YXRlKCk7YmtTY2hlZHVsZSgpfWNhdGNoKGUpe30KIH0KIHJldHVybiBzdDsKfQokKCJsYXBHbyIpLm9uY2xpY2s9KCk9PmxhcFJlZmV0Y2goKTsKJCgibGFwRGJnIikub25jbGljaz1hc3luYygpPT57CiBjb25zdCBvdXQ9JCgibGFwT3V0Iik7b3V0LnZhbHVlPSLoqLrmlq3kuK3igKYiOwogdHJ5ewogIGNvbnN0IGZpbGVzPShhd2FpdCBpZGJBbGwoKSkuZmlsdGVyKGY9PmYubGl2ZSYmKGYucm93c3x8W10pLmxlbmd0aCkuc29ydCgoeCx5KT0+eC5kYXRlPHkuZGF0ZT8tMToxKTsKICBpZighZmlsZXMubGVuZ3RoKXtvdXQudmFsdWU9IuWPluW+l+a4iOOBv+OBruaIkOe4vuOBjOOBguOCiuOBvuOBm+OCk+OAguWFiOOBq+OAjOKRoSDpgY7ljrvjg6zjg7zjgrnjgpLlj5blvpfjgZnjgovjgI3jgpLmirzjgZfjgabjgY/jgaDjgZXjgYTjgIIiO3JldHVybn0KICBjb25zdCBkPWZpbGVzW2ZpbGVzLmxlbmd0aC0xXS5kYXRlLGRheT1hd2FpdCBmZXRjaEpTT04oYCR7YmFzZVVybCgpfS9qcmEtZGF5P2RhdGU9JHtkfWApLHJhY2VzPWRheS5yYWNlc3x8W107CiAgY29uc3Qgcj1yYWNlcy5maW5kKHg9PngucmFjZU5vPT09MTEpfHxyYWNlc1swXTsKICBpZighcil7b3V0LnZhbHVlPWAke2R9IOOBruODrOODvOOCueOBjOimi+OBpOOBi+OCiuOBvuOBm+OCk2A7cmV0dXJufQogIGNvbnN0IHg9YXdhaXQgZmV0Y2hKU09OKGAke2Jhc2VVcmwoKX0vZGVidWctcmVzdWx0P2NuYW1lPSR7ZW5jb2RlVVJJQ29tcG9uZW50KHIuY25hbWUpfWApO2RlbGV0ZSB4Lm9rOwogIG91dC52YWx1ZT1g5pel5LuYICR7ZH0g6ZaL5YKs5aC0JHtyLnZlbnVlQ29kZX0gJHtyLnJhY2VOb31SXG5gK0pTT04uc3RyaW5naWZ5KHgpOwogfWNhdGNoKGUpe291dC52YWx1ZT0i6Ki65pat44Ko44Op44O877yaIitlLm1lc3NhZ2V9Cn07CgppZigvXmh0dHBzPzovLnRlc3QobG9jYXRpb24ucHJvdG9jb2wpKSQoInd1cmwiKS52YWx1ZT1sb2NhdGlvbi5vcmlnaW47ZWxzZSAkKCJ3dXJsIikudmFsdWU9Imh0dHBzOi8va2VpYmEtYWktcGF5b3V0cy5odDE5OTUwODIyLndvcmtlcnMuZGV2IjsKcmVuZGVyR2F0ZSgpO3JlbmRlckFsbCgpOwooYXN5bmMoKT0+e3RyeXthd2FpdCBvcGVuREIoKTthd2FpdCBwZWRpZ3JlZUxvYWQoKTthd2FpdCBtb2RlbHNGcm9tTWV0YSgpO2F3YWl0IHJlZnJlc2hEYXRhTGFzdCgpO2F3YWl0IHNob3dTdGF0ZSgpO3JlbmRlck1vZGVsU3RhdHVzKCk7YXdhaXQgYmtJbml0KCl9Y2F0Y2goZSl7JCgiZGF0YVN0YXR1cyIpLmlubmVySFRNTD1gPHNwYW4gY2xhc3M9Indhcm4iPuS/neWtmOmgmOWfn+OCkumWi+OBkeOBvuOBm+OCk++8miR7ZXNjKGUubWVzc2FnZSl9XG7vvIjjg5fjg6njgqTjg5njg7zjg4jjg5bjg6njgqbjgrrjgafjga/kvb/jgYjjgarjgYTjgZPjgajjgYzjgYLjgorjgb7jgZnvvIk8L3NwYW4+YH19KSgpOwoKPC9zY3JpcHQ+CjxhIGhyZWY9Ii9zY29yZSIgc3R5bGU9InBvc2l0aW9uOmZpeGVkO3JpZ2h0OjEycHg7Ym90dG9tOmNhbGMoODRweCArIGVudihzYWZlLWFyZWEtaW5zZXQtYm90dG9tKSk7ei1pbmRleDo5OTk5O2JhY2tncm91bmQ6IzE1NjVjMDtjb2xvcjojZmZmO3BhZGRpbmc6MTBweCAxNHB4O2JvcmRlci1yYWRpdXM6MjRweDt0ZXh0LWRlY29yYXRpb246bm9uZTtmb250OmJvbGQgMTRweCBzeXN0ZW0tdWkiPuaOoeeCuTwvYT48L2JvZHk+PC9odG1sPgo=";
const SCORE_HTML_BASE64 = "PCFkb2N0eXBlIGh0bWw+PGh0bWwgbGFuZz0iamEiPjxtZXRhIGNoYXJzZXQ9InV0Zi04Ij48bWV0YSBuYW1lPSJ2aWV3cG9ydCIgY29udGVudD0id2lkdGg9ZGV2aWNlLXdpZHRoLGluaXRpYWwtc2NhbGU9MSI+PHRpdGxlPuertummrOaOoeeCueODhOODvOODqzwvdGl0bGU+CjxzdHlsZT46cm9vdHtjb2xvci1zY2hlbWU6bGlnaHQgZGFya31ib2R5e2ZvbnQ6MTVweCBzeXN0ZW0tdWk7bWFyZ2luOjEycHh9YnV0dG9uLHNlbGVjdCxpbnB1dHtmb250OmluaGVyaXQ7cGFkZGluZzo2cHg7bWFyZ2luOjJweH0uc3tvdmVyZmxvdy14OmF1dG99dGFibGV7Ym9yZGVyLWNvbGxhcHNlOmNvbGxhcHNlO3doaXRlLXNwYWNlOm5vd3JhcH10ZCx0aHtib3JkZXI6MXB4IHNvbGlkICM4ODg2O3BhZGRpbmc6NHB4IDZweDt0ZXh0LWFsaWduOnJpZ2h0fXRkOm50aC1jaGlsZCgyKSx0ZDpudGgtY2hpbGQoMyl7dGV4dC1hbGlnbjpsZWZ0fWlucHV0LmN7d2lkdGg6NGVtfTwvc3R5bGU+CjxwPjxhIGhyZWY9Ii8iPuKGkCDlhYPjga7nlLvpnaLjgbg8L2E+PC9wPjxoMz7nq7bppqzmjqHngrnjg4Tjg7zjg6s8L2gzPgo8ZGl2PjxpbnB1dCB0eXBlPSJkYXRlIiBpZD0iZCI+PGJ1dHRvbiBpZD0iY2FyZHMiPuWHuummrOihqOOCkuWPluW+lzwvYnV0dG9uPjwvZGl2Pgo8ZGl2PumBjuWOuyA8aW5wdXQgY2xhc3M9ImMiIGlkPSJ3IiB0eXBlPSJudW1iZXIiIHZhbHVlPSIyNiI+6YCxIDxidXR0b24gaWQ9Imhpc3QiPumBjuWOu+ODh+ODvOOCv+WPluW+lzwvYnV0dG9uPjwvZGl2Pgo8cCBpZD0ibXNnIj48L3A+PHNlbGVjdCBpZD0icmFjZSI+PC9zZWxlY3Q+CjxkZXRhaWxzPjxzdW1tYXJ5PumHjeOBvzwvc3VtbWFyeT48ZGl2IGlkPSJ3cyI+PC9kaXY+PC9kZXRhaWxzPgo8ZGl2PjxidXR0b24gaWQ9InRhYlMiPuaOoeeCuTwvYnV0dG9uPjxidXR0b24gaWQ9InRhYkwiPuODqeODg+ODlzwvYnV0dG9uPjwvZGl2Pgo8ZGl2IGNsYXNzPSJzIiBpZD0icFMiPjx0YWJsZSBpZD0idCI+PC90YWJsZT48L2Rpdj4KPGRpdiBpZD0icEwiIGhpZGRlbj48L2Rpdj4KPHA+6Kq/5pWZ44GvMOOAnDEwMOOCkuaJi+WFpeWKm++8iOepuuashOOBr+ioiOeul+OBi+OCiemZpOWklu+8ieOAguOAjOebruWuieikh+WLneeOh+OAjeOBr+e3j+WQiOeCueOCkuaPm+eul+OBl+OBn+WApOOBp+OAgeWun+e4vuOBp+aknOiovOOBl+OBn+eiuueOh+OBp+OBr+OBguOCiuOBvuOBm+OCk+OAguacn+W+heWApO+8neebruWuieikh+WLneeOh8OX6KSH5Yud44Kq44OD44K65LiL6ZmQ44CCPC9wPgo8c2NyaXB0Pgpjb25zdCBGPVtbIuiDveWKmyIsMjBdLFsi5YmN6LWwIiwyMF0sWyLpganmgKciLDE1XSxbIuWxlemWiyIsMTVdLFsi6Kq/5pWZIiwxMF0sWyLmnqDppqzloLQiLDhdLFsi6aiO5omLIiw3XSxbIuODreODvOODhiIsNV1dOwpjb25zdCAkPWlkPT5kb2N1bWVudC5nZXRFbGVtZW50QnlJZChpZCk7bGV0IGNhcmRzPVtdLGhpc3Q9W10sb2Rkcz17fSxtYW49e307CmNvbnN0IHNheT10PT4kKCJtc2ciKS50ZXh0Q29udGVudD10Owpjb25zdCBhcGk9YXN5bmMgdT0+e2NvbnN0IHI9YXdhaXQgZmV0Y2godSksaj1hd2FpdCByLmpzb24oKTtpZighci5va3x8ai5vaz09PWZhbHNlKXRocm93IEVycm9yKGouZXJyb3J8fHIuc3RhdHVzKTtyZXR1cm4gan07CmNvbnN0IGRiPW5ldyBQcm9taXNlKChvayxuZyk9Pntjb25zdCBxPWluZGV4ZWREQi5vcGVuKCJrZWliYS1zY29yZSIsMSk7cS5vbnVwZ3JhZGVuZWVkZWQ9KCk9PnEucmVzdWx0LmNyZWF0ZU9iamVjdFN0b3JlKCJkYXlzIik7cS5vbnN1Y2Nlc3M9KCk9Pm9rKHEucmVzdWx0KTtxLm9uZXJyb3I9KCk9Pm5nKHEuZXJyb3IpfSk7CmNvbnN0IHR4PWFzeW5jKG0sZik9Pntjb25zdCBzPShhd2FpdCBkYikudHJhbnNhY3Rpb24oImRheXMiLG0pLm9iamVjdFN0b3JlKCJkYXlzIik7cmV0dXJuIG5ldyBQcm9taXNlKG9rPT57Y29uc3QgcT1mKHMpO3Eub25zdWNjZXNzPSgpPT5vayhxLnJlc3VsdCl9KX07CmNvbnN0IGxvYWRIaXN0PWFzeW5jKCk9PntoaXN0PShhd2FpdCB0eCgicmVhZG9ubHkiLHM9PnMuZ2V0QWxsKCkpKS5mbGF0KCk7c2F5KCLkv53lrZjmuIjjgb/jga7pgY7ljrvjg4fjg7zjgr8gIitoaXN0Lmxlbmd0aCsi6KGMIil9Owpjb25zdCB3cz0oKT0+Ri5tYXAoKFtuXSxpKT0+KyQoInciK2kpLnZhbHVlfHwwKTsKJCgid3MiKS5pbm5lckhUTUw9Ri5tYXAoKFtuLHddLGkpPT5uKyc8aW5wdXQgY2xhc3M9ImMiIHR5cGU9Im51bWJlciIgaWQ9IncnK2krJyIgdmFsdWU9IicrdysnIj4nKS5qb2luKCIgIik7CiQoIndzIikub25jaGFuZ2U9KCk9PmRyYXcoKTsKY29uc3QgYXZnPWE9PmEubGVuZ3RoP2EucmVkdWNlKCh4LHkpPT54K3ksMCkvYS5sZW5ndGg6bnVsbDsKY29uc3QgY2xpcD1uPT5NYXRoLm1heCgwLE1hdGgubWluKDEwMCxuKSk7CmZ1bmN0aW9uIGxldmVsKHIpewogY29uc3QgZz1TdHJpbmcoci5ncmFkZXx8IiIpLm5vcm1hbGl6ZSgiTkZLQyIpLnJlcGxhY2UoL1xzL2csIiIpLHQ9U3RyaW5nKHIuY2xzfHwiIikubm9ybWFsaXplKCJORktDIikrIiAiK1N0cmluZyhyLnJhY2VOYW1lfHwiIikubm9ybWFsaXplKCJORktDIik7CiBpZigvRyhJSUl8MykvLnRlc3QoZykpcmV0dXJuIDYzO2lmKC9HKElJfDIpLy50ZXN0KGcpKXJldHVybiA3MDtpZigvRyhJfDEpLy50ZXN0KGcpKXJldHVybiA4MDsKIGlmKC/mlrDppqx85pyq5Yud5YipLy50ZXN0KHQpKXJldHVybiAyMjtpZigvMeWLnS8udGVzdCh0KSlyZXR1cm4gMzM7aWYoLzLli50vLnRlc3QodCkpcmV0dXJuIDQwO2lmKC8z5YudLy50ZXN0KHQpKXJldHVybiA0ODsKIGlmKC/jgqrjg7zjg5fjg7N8XChMXCkvLnRlc3QodCkpcmV0dXJuIDU1O3JldHVybiAzNX0KY29uc3QgcnVuUHQ9cj0+Y2xpcChsZXZlbChyKSsocmVsKHIpLTUwKSouNyk7Ci8vIDPmiKbmnKrmuoDjga/kuK3plpPngrkoNTAp44Gr5a+E44Gb44KLCmNvbnN0IGZldz1hPT5hLmxlbmd0aD81MCsoYXZnKGEubWFwKHJ1blB0KSktNTApKk1hdGgubWluKDEsYS5sZW5ndGgvMyk6bnVsbDsKbGV0IHJhY2VzPW5ldyBNYXAoKTsKZnVuY3Rpb24gaW5kZXgoKXtyYWNlcz1uZXcgTWFwKCk7Zm9yKGNvbnN0IHIgb2YgaGlzdCl7aWYoIXJhY2VzLmhhcyhyLnJhY2VJZCkpcmFjZXMuc2V0KHIucmFjZUlkLFtdKTtyYWNlcy5nZXQoci5yYWNlSWQpLnB1c2gocil9fQpjb25zdCByZWw9cj0+e2NvbnN0IG49cmFjZXMuZ2V0KHIucmFjZUlkKS5sZW5ndGg7cmV0dXJuIG4+MT8xMDAqKG4tci5maW5pc2gpLyhuLTEpOjUwfTsKY29uc3Qgc3R5bGU9cj0+ci5jb3JuZXImJnIuY29ybmVyLmxlbmd0aD8oci5jb3JuZXJbMF0tMSkvTWF0aC5tYXgoMSxyYWNlcy5nZXQoci5yYWNlSWQpLmxlbmd0aC0xKTpudWxsOwpmdW5jdGlvbiBzY29yZShjKXsKIGNvbnN0IHBhc3Q9aGlzdC5maWx0ZXIocj0+ci5kYXRlPGMuZGF0ZSYmci5maW5pc2g+MCk7CiBjb25zdCBydW5zPWMuaG9yc2VzLm1hcChoPT5wYXN0LmZpbHRlcihyPT5yLmhvcnNlPT09aC5ob3JzZU5hbWUpLnNvcnQoKGEsYik9PmIuZGF0ZS5sb2NhbGVDb21wYXJlKGEuZGF0ZSkpKTsKIGNvbnN0IHN0eWxlcz1ydW5zLm1hcCh4PT5hdmcoeC5zbGljZSgwLDQpLm1hcChzdHlsZSkuZmlsdGVyKHY9PnYhPW51bGwpKSk7CiBjb25zdCBmcm9udD1zdHlsZXMuZmlsdGVyKHY9PnYhPW51bGwmJnY8LjI1KS5sZW5ndGg7CiBjb25zdCBjb3Vyc2U9cGFzdC5maWx0ZXIocj0+K3IudmVudWVDb2RlPT0rYy52ZW51ZUNvZGUmJnIuc3VyZmFjZT09PWMuc3VyZmFjZSYmTWF0aC5hYnMoci5kaXN0YW5jZS1jLmRpc3RhbmNlKTw9MjAwKTsKIHJldHVybiBjLmhvcnNlcy5tYXAoKGgsaSk9PnsKICBjb25zdCB4PXJ1bnNbaV0sbD14WzBdLHY9W107CiAgaWYobCl7Y29uc3QgYT1yYWNlcy5nZXQobC5yYWNlSWQpLm1hcChyPT5yLmxhc3QzRikuZmlsdGVyKEJvb2xlYW4pLnNvcnQoKHAscSk9PnAtcSk7CiAgIGNvbnN0IHVwPWwubGFzdDNGJiZhLmxlbmd0aD4xPzEwMCooMS1hLmluZGV4T2YobC5sYXN0M0YpLyhhLmxlbmd0aC0xKSk6NTA7CiAgIHZbMV09Y2xpcChydW5QdChsKSsodXAtNTApKi4yKX0KICB2WzBdPWZldyh4LnNsaWNlKDAsMykpOwogIHZbMl09ZmV3KHguZmlsdGVyKHI9PnIuc3VyZmFjZT09PWMuc3VyZmFjZSYmTWF0aC5hYnMoci5kaXN0YW5jZS1jLmRpc3RhbmNlKTw9MjAwKSk7CiAgY29uc3Qgcz1zdHlsZXNbaV07dlszXT1zPT1udWxsP251bGw6ZnJvbnQ+PTQ/MzArcyo2MDpmcm9udDw9MT85MC1zKjYwOjYwOwogIGNvbnN0IG09bWFuW2MuaWQrIi0iK2guaG9yc2VOdW1iZXJdO3ZbNF09bT09PSIifHxtPT1udWxsP251bGw6TWF0aC5tYXgoMCxNYXRoLm1pbigxMDAsK20pKTsKICBjb25zdCBmcj1jb3Vyc2UuZmlsdGVyKHI9PnIuZnJhbWU9PWguZnJhbWUpOwogIGNvbnN0IGZzPWZyLmxlbmd0aD49MjA/TWF0aC5taW4oMTAwLGF2Zyhmci5tYXAocmVsKSkpOm51bGw7CiAgY29uc3Qgd2V0PWMuZ29pbmcmJmMuZ29pbmchPT0i6ImvIj9mZXcoeC5maWx0ZXIocj0+ci5nb2luZyYmci5nb2luZyE9PSLoia8iJiZyLnN1cmZhY2U9PT1jLnN1cmZhY2UpKTpudWxsOwogIHZbNV09YXZnKFtmcyx3ZXRdLmZpbHRlcihuPT5uIT1udWxsKSk7CiAgY29uc3Qgaj1wYXN0LmZpbHRlcihyPT5oLmpvY2tleSYmci5qb2NrZXkmJnIuam9ja2V5LnJlcGxhY2UoL1xzL2csIiIpPT09aC5qb2NrZXkucmVwbGFjZSgvXHMvZywiIikmJityLnZlbnVlQ29kZT09K2MudmVudWVDb2RlJiZyLnN1cmZhY2U9PT1jLnN1cmZhY2UpOwogIHZbNl09ai5sZW5ndGg+PTEwP01hdGgubWluKDEwMCxhdmcoai5tYXAocj0+ci5maW5pc2g8PTM/MTowKSkqMjAwKTpudWxsOwogIGlmKGwpe2NvbnN0IGc9KG5ldyBEYXRlKGMuZGF0ZSktbmV3IERhdGUobC5kYXRlKSkvODY0ZTU7dls3XT1nPD04PzUwOmc8PTM1Pzc1Omc8PTcwPzY1Omc8PTE4MD81MDozNX0KICBjb25zdCB3PXdzKCk7bGV0IHN1bT0wLGRlbj0wO3YuZm9yRWFjaCgobixrKT0+e2lmKG4hPW51bGwpe3N1bSs9bip3W2tdO2Rlbis9d1trXX19KTsKICBjb25zdCBjb3Zlcj1kZW4vKHcucmVkdWNlKChhLGIpPT5hK2IsMCl8fDEpOwogIHJldHVybntoLHYsdG90YWw6ZGVuP3N1bS9kZW46bnVsbCxjb3ZlcixydW5zOngubGVuZ3RofQogfSl9CmZ1bmN0aW9uIGxhcEluZm8ocil7CiBjb25zdCB3aW49cmFjZXMuZ2V0KHIucmFjZUlkKS5maW5kKHg9PngubGFwKSxhPXdpbiYmd2luLmxhcDsKIGlmKCFhfHxhLmxlbmd0aDw1KXJldHVybiBudWxsOwogY29uc3Qgc3VtPXg9PngucmVkdWNlKChwLHEpPT5wK3EsMCksZW5kPWEuc2xpY2UoLTMpOwogY29uc3QgZD1zdW0oZW5kKS1zdW0oYS5zbGljZSgwLDMpKTsKIGNvbnN0IHBhY2U9ci5kaXN0YW5jZSUyMDA/bnVsbDpkPjE/IuODj+OCpCI6ZDwtMT8i44K544Ot44O8Ijoi44Of44OJ44OrIjsKIGNvbnN0IG1pZD1hLnNsaWNlKDEsLTMpOwogY29uc3QgdHlwZT1taWQubGVuZ3RoPyhhdmcobWlkKS1NYXRoLm1pbiguLi5lbmQpPj0uOD8i556s55m6Ijoi5oyB57aaIik6bnVsbDsKIHJldHVybntwYWNlLHR5cGV9fQpjb25zdCBhZ2FyaVJhbms9cj0+ci5sYXN0M0Y/MStyYWNlcy5nZXQoci5yYWNlSWQpLmZpbHRlcih4PT54Lmxhc3QzRiYmeC5sYXN0M0Y8ci5sYXN0M0YpLmxlbmd0aDpudWxsOwpjb25zdCBtb3N0PWE9Pntjb25zdCBtPXt9O2EuZm9yRWFjaCh2PT52JiYobVt2XT0obVt2XXx8MCkrMSkpO2NvbnN0IGU9T2JqZWN0LmVudHJpZXMobSkuc29ydCgocCxxKT0+cVsxXS1wWzFdKTtyZXR1cm4gZS5sZW5ndGg/e2s6ZVswXVswXSxuOmVbMF1bMV0sYWxsOmEuZmlsdGVyKEJvb2xlYW4pLmxlbmd0aH06bnVsbH07CmZ1bmN0aW9uIGRyYXdMYXAoYyl7CiBjb25zdCBwYXN0PWhpc3QuZmlsdGVyKHI9PnIuZGF0ZTxjLmRhdGUmJnIuZmluaXNoPjApOwogY29uc3QgY291cnNlPXBhc3QuZmlsdGVyKHI9PnIuZmluaXNoPT09MSYmK3IudmVudWVDb2RlPT0rYy52ZW51ZUNvZGUmJnIuc3VyZmFjZT09PWMuc3VyZmFjZSYmci5kaXN0YW5jZT09Yy5kaXN0YW5jZSkubWFwKGxhcEluZm8pLmZpbHRlcihCb29sZWFuKTsKIGNvbnN0IFA9bW9zdChjb3Vyc2UubWFwKHg9PngucGFjZSkpLFQ9bW9zdChjb3Vyc2UubWFwKHg9PngudHlwZSkpOwogY29uc3QgZj14PT54P3guaysi77yIIit4LmFsbCsi5oim5LitIit4Lm4rIu+8iSI6IuODh+ODvOOCv+OBquOBlyI7CiBjb25zdCBib3g9JCgicEwiKTtib3gudGV4dENvbnRlbnQ9IiI7CiBjb25zdCBhZGQ9KHRhZyx0ZXh0LHRvPWJveCk9Pntjb25zdCBlPWRvY3VtZW50LmNyZWF0ZUVsZW1lbnQodGFnKTtlLnRleHRDb250ZW50PXRleHQ7dG8uYXBwZW5kKGUpO3JldHVybiBlfTsKIGFkZCgicCIsIuOBk+OBruOCs+ODvOOCueOBruWCvuWQkTog44Oa44O844K5ICIrZihQKSsiIC8g5Z6LICIrZihUKSk7CiBhZGQoInAiLCLil47vvJ3lgr7lkJHjgajlkIzjgZjlnovjgacz552A5YaF44CB4peL77yd5ZCM44GY5Z6L44Gn5LiK44GM44KKM+S9jeWGheOAguODmuODvOOCueWIpOWumuOBr+WJjeW+jOWNijNG44Gu5beu44GMMeenkui2heOBi+OBp+WIhuOBkeOBn+ebruWuieOBp+OBmeOAgiIpOwogYy5ob3JzZXMuZm9yRWFjaChoPT57CiAgY29uc3QgeD1wYXN0LmZpbHRlcihyPT5yLmhvcnNlPT09aC5ob3JzZU5hbWUpLnNvcnQoKGEsYik9PmIuZGF0ZS5sb2NhbGVDb21wYXJlKGEuZGF0ZSkpLnNsaWNlKDAsNSkubWFwKHI9Pih7cixsOmxhcEluZm8ociksYTphZ2FyaVJhbmsocil9KSk7CiAgY29uc3Qgc2FtZT14LmZpbHRlcihvPT5UJiZvLmwmJm8ubC50eXBlPT09VC5rKTsKICBjb25zdCBtYXJrPXNhbWUuc29tZShvPT5vLnIuZmluaXNoPD0zKT8i4peOIjpzYW1lLnNvbWUobz0+by5hJiZvLmE8PTMpPyLil4siOiIiOwogIGNvbnN0IGQ9YWRkKCJkZXRhaWxzIiwiIik7YWRkKCJzdW1tYXJ5IixoLmhvcnNlTnVtYmVyKyIgIitoLmhvcnNlTmFtZSsiICIrbWFyaysi77yIIit4Lmxlbmd0aCsi5oim77yJIixkKTsKICBjb25zdCB3PWFkZCgiZGl2IiwiIixkKTt3LmNsYXNzTmFtZT0icyI7Y29uc3QgdD1hZGQoInRhYmxlIiwiIix3KTsKICBjb25zdCByb3c9KGNlbGxzLHRhZyk9Pntjb25zdCB0cj1hZGQoInRyIiwiIix0KTtjZWxscy5mb3JFYWNoKHY9PmFkZCh0YWcsdix0cikpfTsKICByb3coWyLml6Xku5giLCLot53pm6IiLCLnnYAiLCLjg5rjg7zjgrkiLCLlnosiLCLpgJrpgY4iLCLkuIrjgYzjgooiLCLpoIbkvY0iXSwidGgiKTsKICB4LmZvckVhY2gobz0+cm93KFtvLnIuZGF0ZS5zbGljZSg1KSxvLnIuc3VyZmFjZStvLnIuZGlzdGFuY2Usby5yLmZpbmlzaCxvLmw/LnBhY2V8fCItIixvLmw/LnR5cGV8fCItIiwoby5yLmNvcm5lcnx8W10pLmpvaW4oIi0iKXx8Ii0iLG8uci5sYXN0M0Y/PyItIixvLmE/PyItIl0sInRkIikpOwogfSl9CmNvbnN0IHNob3c9bGFwPT57JCgicEwiKS5oaWRkZW49IWxhcDskKCJwUyIpLmhpZGRlbj1sYXB9OwokKCJ0YWJTIikub25jbGljaz0oKT0+c2hvdyhmYWxzZSk7JCgidGFiTCIpLm9uY2xpY2s9KCk9PnNob3codHJ1ZSk7CmZ1bmN0aW9uIGRyYXcoKXsKIGNvbnN0IGM9Y2FyZHNbJCgicmFjZSIpLnZhbHVlXTtpZighYylyZXR1cm47aW5kZXgoKTtkcmF3TGFwKGMpOwogY29uc3Qgcm93cz1zY29yZShjKTsKIC8vIOaDheWgseOBjOWwkeOBquOBhOmmrOOBr+S4remWk+eCuSg1MCnjgavlr4TjgZvjgosKIHJvd3MuZm9yRWFjaChyPT5yLmFkaj01MCsoKHIudG90YWw/PzUwKS01MCkqci5jb3Zlcik7CiBjb25zdCBlPXJvd3MubWFwKHI9Pk1hdGguZXhwKHIuYWRqLzEyKSksc2U9ZS5yZWR1Y2UoKGEsYik9PmErYiwwKSxvPW9kZHNbYy5pZF18fHt9Owogcm93cy5mb3JFYWNoKChyLGkpPT57ci5wPU1hdGgubWluKC45LDMqZVtpXS9zZSk7Y29uc3QgcGw9by5wbGFjZT8uW3IuaC5ob3JzZU51bWJlcl07ci5vZGRzPW8ub2Rkcz8uW3IuaC5ob3JzZU51bWJlcl07ci5ldj1wbD9yLnAqcGxbMF06bnVsbH0pOwogcm93cy5zb3J0KChhLGIpPT5iLmFkai1hLmFkaik7CiBjb25zdCBuPXg9Png9PW51bGw/Ii0iOk1hdGgucm91bmQoeCk7CiAkKCJ0IikuaW5uZXJIVE1MPSI8dHI+PHRoPueVqjwvdGg+PHRoPummrOWQjTwvdGg+PHRoPumojuaJizwvdGg+PHRoPue3j+WQiDwvdGg+IitGLm1hcChmPT4iPHRoPiIrZlswXSsiPC90aD4iKS5qb2luKCIiKSsiPHRoPuaIpuaVsDwvdGg+PHRoPuaDheWgsemHjzwvdGg+PHRoPuWNmOWLnTwvdGg+PHRoPuebruWuieikh+WLneeOhzwvdGg+PHRoPuacn+W+heWApDwvdGg+PC90cj4iK3Jvd3MubWFwKHI9PiI8dHI+PHRkPiIrci5oLmhvcnNlTnVtYmVyKyI8L3RkPjx0ZD4iK3IuaC5ob3JzZU5hbWUrIjwvdGQ+PHRkPiIrKHIuaC5qb2NrZXl8fCItIikrIjwvdGQ+PHRkPjxiPiIrbihyLmFkaikrIjwvYj48L3RkPiIrci52Lmxlbmd0aCsiPC90cj4iKS5qb2luKCIiKTsKICQoInQiKS5xdWVyeVNlbGVjdG9yQWxsKCJ0ciIpLmZvckVhY2goKHRyLGkpPT57aWYoIWkpcmV0dXJuO2NvbnN0IHI9cm93c1tpLTFdLGs9Yy5pZCsiLSIrci5oLmhvcnNlTnVtYmVyOwogIHdoaWxlKHRyLmNlbGxzLmxlbmd0aD40KXRyLmRlbGV0ZUNlbGwoNCk7CiAgRi5mb3JFYWNoKChmLGopPT57Y29uc3QgdGQ9dHIuaW5zZXJ0Q2VsbCgpO2lmKGo9PT00KXtjb25zdCBxPWRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoImlucHV0Iik7cS5jbGFzc05hbWU9ImMiO3EudHlwZT0ibnVtYmVyIjtxLnZhbHVlPW1hbltrXT8/IiI7cS5vbmNoYW5nZT0oKT0+e21hbltrXT1xLnZhbHVlO3RyeXtsb2NhbFN0b3JhZ2UubWFuPUpTT04uc3RyaW5naWZ5KG1hbil9Y2F0Y2goZSl7fWRyYXcoKX07dGQuYXBwZW5kKHEpfWVsc2UgdGQudGV4dENvbnRlbnQ9bihyLnZbal0pfSk7CiAgW3IucnVucyxNYXRoLnJvdW5kKHIuY292ZXIqMTAwKSsiJSIsci5vZGRzPz8iLSIsTWF0aC5yb3VuZChyLnAqMTAwKSsiJSIsci5ldj09bnVsbD8iLSI6ci5ldi50b0ZpeGVkKDIpXS5mb3JFYWNoKHQ9PnRyLmluc2VydENlbGwoKS50ZXh0Q29udGVudD10KX0pOwp9CiQoInJhY2UiKS5vbmNoYW5nZT1hc3luYygpPT57ZHJhdygpO2NvbnN0IGM9Y2FyZHNbJCgicmFjZSIpLnZhbHVlXTtpZihjLm9kZHNDbmFtZSl7dHJ5e2NvbnN0IGo9YXdhaXQgYXBpKCIvanJhLW9kZHM/Y25hbWVzPSIrZW5jb2RlVVJJQ29tcG9uZW50KGMub2Rkc0NuYW1lKSk7aWYoai5pdGVtc1swXSl7b2Rkc1tjLmlkXT1qLml0ZW1zWzBdO2RyYXcoKX1lbHNlIHNheSgi44Kq44OD44K644Gv44G+44Gg5Y+W5b6X44Gn44GN44G+44Gb44KTIil9Y2F0Y2goZSl7c2F5KCLjgqrjg4Pjgrrlj5blvpflpLHmlZc6ICIrZS5tZXNzYWdlKX19fTsKJCgiY2FyZHMiKS5vbmNsaWNrPWFzeW5jKCk9PntpZighJCgiZCIpLnZhbHVlKXJldHVybiBzYXkoIuaXpeS7mOOCkumBuOOCk+OBp+OBj+OBoOOBleOBhCIpO3NheSgi5Ye66aas6KGo44KS5Y+W5b6X5Lit4oCmIik7dHJ5e2NvbnN0IGo9YXdhaXQgYXBpKCIvcmFjZS1jYXJkcz9kYXRlPSIrJCgiZCIpLnZhbHVlKTsKIGNhcmRzPWoucmFjZXMubWFwKGM9Pih7Li4uYyxpZDpjLmRhdGUrIi0iK2MudmVudWVDb2RlKyItIitjLnJhY2VOdW1iZXJ9KSk7JCgicmFjZSIpLmlubmVySFRNTD1jYXJkcy5tYXAoKGMsaSk9Pic8b3B0aW9uIHZhbHVlPSInK2krJyI+JytjLnZlbnVlTmFtZStjLnJhY2VOdW1iZXIrIlIgIisoYy5yYWNlTmFtZXx8IiIpKyI8L29wdGlvbj4iKS5qb2luKCIiKTtzYXkoY2FyZHMubGVuZ3RoKyLjg6zjg7zjgrnlj5blvpciKTtpZihjYXJkcy5sZW5ndGgpJCgicmFjZSIpLm9uY2hhbmdlKCl9Y2F0Y2goZSl7c2F5KCLlj5blvpflpLHmlZc6ICIrZS5tZXNzYWdlKX19OwokKCJoaXN0Iikub25jbGljaz1hc3luYygpPT57JCgiaGlzdCIpLmRpc2FibGVkPXRydWU7Y29uc3QgZmFpbD1bXTtjb25zdCBiYXNlPW5ldyBEYXRlKCgkKCJkIikudmFsdWV8fG5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKSkrIlQwMDowMDowMFoiKTsKIGZvcihsZXQgaT0xO2k8PSgrJCgidyIpLnZhbHVlfHwyNikqNztpKyspe2NvbnN0IHQ9bmV3IERhdGUoYmFzZS1pKjg2NGU1KSxkYXRlPXQudG9JU09TdHJpbmcoKS5zbGljZSgwLDEwKTtpZighWzAsNiwxXS5pbmNsdWRlcyh0LmdldFVUQ0RheSgpKXx8dD5uZXcgRGF0ZSgpKWNvbnRpbnVlOwogIGlmKGF3YWl0IHR4KCJyZWFkb25seSIscz0+cy5nZXQoZGF0ZSkpKWNvbnRpbnVlO3NheShkYXRlKyIg44KS5Y+W5b6X5Lit4oCmIik7CiAgdHJ5e2NvbnN0IGRheT1hd2FpdCBhcGkoIi9qcmEtZGF5P2RhdGU9IitkYXRlKSxyb3dzPVtdO2xldCBiYWQ9KGRheS5mYWlsZWR8fFtdKS5sZW5ndGg7CiAgIGZvcihsZXQgaz0wO2s8ZGF5LnJhY2VzLmxlbmd0aDtrKz04KXtjb25zdCBqPWF3YWl0IGFwaSgiL2pyYS1yZXN1bHRzP2NuYW1lcz0iK2VuY29kZVVSSUNvbXBvbmVudChkYXkucmFjZXMuc2xpY2UoayxrKzgpLm1hcChyPT5yLmNuYW1lKS5qb2luKCIsIikpKTtyb3dzLnB1c2goLi4uai5yb3dzKTtiYWQrPWouZmFpbGVkLmxlbmd0aH0KICAgaWYoYmFkKWZhaWwucHVzaChkYXRlKTtlbHNlIGlmKHJvd3MubGVuZ3RoKWF3YWl0IHR4KCJyZWFkd3JpdGUiLHM9PnMucHV0KHJvd3MsZGF0ZSkpfWNhdGNoKGUpe2ZhaWwucHVzaChkYXRlKX19CiBhd2FpdCBsb2FkSGlzdCgpO2lmKGZhaWwubGVuZ3RoKXNheSgi5Y+W5b6X44Gn44GN44Gq44GL44Gj44Gf5pelOiAiK2ZhaWwuam9pbigiLCAiKSsi77yI44KC44GG5LiA5bqm5oq844GZ44Go5YaN5Y+W5b6X77yJIik7JCgiaGlzdCIpLmRpc2FibGVkPWZhbHNlO2RyYXcoKX07CnRyeXttYW49SlNPTi5wYXJzZShsb2NhbFN0b3JhZ2UubWFufHwie30iKX1jYXRjaChlKXt9CmxvYWRIaXN0KCk7Cjwvc2NyaXB0PjwvaHRtbD4K";
function serveScore() {
  const bytes = Uint8Array.from(atob(SCORE_HTML_BASE64), ch => ch.charCodeAt(0));
  return new Response(bytes, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function serveApp() {
  const bin = atob(APP_HTML_BASE64);
  const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

async function handleHealth(env) {
  let kv = "未設定";
  try { if (env && env.BACKUP) { await env.BACKUP.list({ limit: 1 }); kv = "OK"; } } catch (e) { kv = "エラー: " + String(e?.message || e); }
  return json({ ok: true, version: WORKER_VERSION, kv, time: new Date().toISOString() });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const p = url.pathname;
      const method = request.method.toUpperCase();
      if (method === "OPTIONS") return handleOptions();
      if (p.startsWith("/backup/")) return await handleBackup(request, env, p);
      if (method !== "GET" && method !== "HEAD") return errorResponse("GET / HEAD / OPTIONS のみ対応しています。", 405);
      if (p === "/" || p === "/index.html") return serveApp();
      if (p === "/score") return serveScore();
      if (p === "/manifest.webmanifest") return manifestResponse();
      if (p === "/icon-180.png") return iconResponse("180");
      if (p === "/icon-192.png") return iconResponse("192");
      if (p === "/icon-512.png") return iconResponse("512");
      if (p === "/health") return await handleHealth(env);
      if (p === "/race-cards") return await handleRaceCards(request);
      if (p === "/jra-days") return await handleJraDays(request);
      if (p === "/jra-day") return await handleJraDay(request);
      if (p === "/jra-results") return await handleJraResults(request);
      if (p === "/jra-odds") return await handleJraOdds(request);
      if (p === "/jra-odds-links") return await handleJraOddsLinks(request);
      if (p === "/debug-entry") return await handleDebugEntry(request);
      if (p === "/debug-result") return await handleDebugResult(request);
      return errorResponse("見つかりません: " + p, 404);
    } catch (error) {
      return errorResponse(error?.message || error, 500);
    }
  }
};
