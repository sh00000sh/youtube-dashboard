// ===================================================================
//  유튜브 인게이지먼트 자동 수집 대시보드  (v2)
//
//  하는 일:
//   1) YouTube Analytics API(OAuth)로 채널/영상 숫자를 가져옴
//      - 조회수, 좋아요, 댓글, 공유, 구독자증감, 구독전환,
//        평균조회율, 시청지속률, 평균시청시간
//      - (노출수·CTR은 구글이 API로 안 열어줘서 제외 = 스튜디오 전용)
//   2) YouTube Data API로 영상 제목/길이/업로드일 보충
//   3) 구글 시트(일별 / 영상별 탭)에 자동으로 기록
//   4) 대시보드 화면이 그 시트를 읽어 예쁘게 보여줌
// ===================================================================

const express = require("express");
const path = require("path");
const fs = require("fs");
const { google } = require("googleapis");

// 과거(6/1 이전) 영상 비교 데이터 — 변동성이 낮아 한 번 계산해 고정(하드코딩). 현재 영상만 라이브 계산.
const COMPARE_CUTOFF = "2026-06-01";
let PAST_COMPARE = [];
try { PAST_COMPARE = JSON.parse(fs.readFileSync(path.join(__dirname, "compare_past.json"), "utf8")); }
catch (_) { console.log("compare_past.json 없음 — 과거 비교 데이터 비어있음"); }

const app = express();
app.use(express.json({ limit: "3mb" }));  // 허브 설정 이미지(base64) 업로드 대비
app.use(express.static(path.join(__dirname, "public")));

// ----- 환경변수(열쇠들) -----
const {
  OAUTH_CLIENT_ID,
  OAUTH_CLIENT_SECRET,
  OAUTH_REFRESH_TOKEN,
  GOOGLE_SERVICE_ACCOUNT, // 서비스계정 JSON 통째로
  SHEET_ID,               // 구글 시트 ID
  CHANNEL_ID,             // UCkitMbZJ1j6P2RLf_tbklQQ
  YOUTUBE_API_KEY,
} = process.env;

const DAYS = Number(process.env.SYNC_DAYS || 30);     // 며칠치 가져올지 (기본 30일)
const MAX_VIDEOS = Math.min(200, Number(process.env.MAX_VIDEOS || 200));   // 10/26: 50편이면 조회수 낮은 최근 영상(시황 숏폼·롱폼)이 빠져 조회율·구독이 0으로 남았다
// 초기 반응 측정: ①수동 입력(영상초기반응 탭, 시간 단위 — 최우선) ②없으면 Analytics 첫 N일(소급)
const EARLY_DAYS = Number(process.env.EARLY_DAYS || 1);       // 자동 폴백: 게시 첫 N일
const EARLY_WINDOW_H = Number(process.env.EARLY_WINDOW_H || 6); // 수동 입력 기준 시간(6h)
const HOURFIX_TAB = process.env.HOURFIX_TAB || "영상초기반응";  // 영상별 1~6h 누적조회수 직접 입력

// ----- 관리자 모드 -----
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";   // Railway 환경변수로 설정
const CONFIG_TAB = process.env.CONFIG_TAB || "_설정";      // KPI·제목 등 설정 JSON 저장 탭
const ACTION_TAB = process.env.ACTION_TAB || "조치이력";    // 제목·썸네일·챕터 수정 등 조치 로그
const TRAFFIC_SINCE = process.env.TRAFFIC_SINCE || "2024-01-01";  // 영상별 트래픽소스 조회 시작일(=사실상 게시 이후)
function checkPw(pw) { return !!ADMIN_PASSWORD && pw === ADMIN_PASSWORD; }

// 시트 탭 이름 / 데이터 시작 행
const DAILY_TAB = process.env.DAILY_TAB || "일별";
const VIDEO_TAB = process.env.VIDEO_TAB || "영상별";
const DAILY_FIRST_ROW = Number(process.env.DAILY_FIRST_ROW || 7);  // 일별 데이터 시작 행
const VIDEO_FIRST_ROW = Number(process.env.VIDEO_FIRST_ROW || 3);  // 영상별 데이터 시작 행

// ----- 구글 인증 준비 -----
// (1) 채널 분석용: OAuth (내가 채널 주인이다)
function getOAuth() {
  const o = new google.auth.OAuth2(OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET);
  o.setCredentials({ refresh_token: OAUTH_REFRESH_TOKEN });
  return o;
}
// 서비스계정 JSON 파싱: 그냥 JSON이든 Base64로 인코딩된 거든 둘 다 처리
function parseServiceAccount(raw) {
  let s = (raw || "").trim();
  if (!s.startsWith("{")) {
    // { 로 시작 안 하면 Base64로 보고 디코딩
    s = Buffer.from(s, "base64").toString("utf8").trim();
  }
  return JSON.parse(s);
}

// (2) 시트 쓰기용: 서비스계정(로봇)
function getSheetsClient() {
  const creds = parseServiceAccount(GOOGLE_SERVICE_ACCOUNT);
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

// ----- 날짜 도우미 -----
function ymd(d) {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}
// 시트 날짜(26-06-02) → API용(2026-06-02) 정규화
function fullDate(s) {
  s = String(s || "").trim();
  if (/^\d{2}-\d{2}-\d{2}$/.test(s)) return "20" + s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return "2020-01-01";
}
// 초 -> "m:ss"
function secToMMSS(sec) {
  sec = Math.round(Number(sec) || 0);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ":" + String(s).padStart(2, "0");
}
// ISO8601 길이(PT1M30S) -> "1:30"
function isoDurToMMSS(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "");
  if (!m) return "";
  const h = Number(m[1] || 0), mi = Number(m[2] || 0), s = Number(m[3] || 0);
  const total = h * 3600 + mi * 60 + s;
  return secToMMSS(total);
}

// ===================================================================
//  유튜브에서 숫자 가져오기
// ===================================================================

// 채널 "일별" 분석 (날짜별 한 줄)
async function fetchChannelDaily(auth) {
  const ya = google.youtubeAnalytics({ version: "v2", auth });
  const res = await ya.reports.query({
    ids: "channel==MINE",
    startDate: ymd(daysAgo(DAYS)),
    endDate: ymd(new Date()),
    dimensions: "day",
    metrics:
      "views,likes,comments,shares,subscribersGained,subscribersLost,averageViewPercentage,averageViewDuration",
    sort: "day",
  });
  const rows = res.data.rows || [];
  // 컬럼 순서 = metrics 순서
  return rows.map((r) => ({
    date: r[0],
    views: Number(r[1] || 0),
    likes: Number(r[2] || 0),
    comments: Number(r[3] || 0),
    shares: Number(r[4] || 0),
    subsGained: Number(r[5] || 0),
    subsLost: Number(r[6] || 0),
    subsNet: Number(r[5] || 0) - Number(r[6] || 0), // 구독자 증감(순)
    avgViewPct: Number(r[7] || 0),                   // 평균조회율(%) = 시청지속률
    avgViewDurSec: Number(r[8] || 0),                // 평균시청시간(초)
  }));
}

// 영상별 분석 (영상 한 줄)
async function fetchVideoAnalytics(auth) {
  const ya = google.youtubeAnalytics({ version: "v2", auth });
  const res = await ya.reports.query({
    ids: "channel==MINE",
    startDate: ymd(daysAgo(DAYS)),
    endDate: ymd(new Date()),
    dimensions: "video",
    metrics:
      "views,likes,comments,shares,subscribersGained,averageViewPercentage,averageViewDuration",
    sort: "-views",
    maxResults: MAX_VIDEOS,
  });
  const rows = res.data.rows || [];
  return rows.map((r) => ({
    video_id: r[0],
    views: Number(r[1] || 0),
    likes: Number(r[2] || 0),
    comments: Number(r[3] || 0),
    shares: Number(r[4] || 0),
    subsGained: Number(r[5] || 0), // 구독전환
    avgViewPct: Number(r[6] || 0),
    avgViewDurSec: Number(r[7] || 0),
  }));
}

// 채널 정보 (배너/이름/구독자/누적조회수) — Data API, 공개 정보
async function fetchChannelInfo() {
  if (!CHANNEL_ID || !YOUTUBE_API_KEY) return null;
  const url =
    "https://www.googleapis.com/youtube/v3/channels" +
    "?part=snippet,statistics,brandingSettings&id=" + CHANNEL_ID +
    "&key=" + YOUTUBE_API_KEY;
  const data = await (await fetch(url)).json();
  if (data.error) throw new Error(data.error.message);
  const it = (data.items || [])[0];
  if (!it) return null;
  return {
    title: it.snippet.title,
    avatar: it.snippet.thumbnails?.medium?.url || it.snippet.thumbnails?.default?.url || "",
    banner: it.brandingSettings?.image?.bannerExternalUrl || "",
    subscribers: Number(it.statistics.subscriberCount || 0),
    totalViews: Number(it.statistics.viewCount || 0),
    url: "https://www.youtube.com/channel/" + it.id,
  };
}

// 영상 제목/길이/업로드일 보충 (Data API)
// 최근 업로드 영상 ID (Data API · 업로드 재생목록)
//  Analytics는 2~3일 지연이라 어제 올린 영상이 안 잡힌다.
//  하지만 "올라갔다는 사실"은 Data API로 즉시 확인된다.
//  → 지표는 지연되더라도 행과 업로드일은 바로 만들어 준다.
//  오래된 영상까지 끌어오지 않도록 최근 RECENT_UPLOAD_DAYS일치만 본다.
const RECENT_UPLOAD_DAYS = Number(process.env.RECENT_UPLOAD_DAYS || 21);
async function fetchRecentUploadIds() {
  if (!CHANNEL_ID || !YOUTUBE_API_KEY) return [];
  const chRes = await fetch(
    "https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=" +
    CHANNEL_ID + "&key=" + YOUTUBE_API_KEY
  );
  const ch = await chRes.json();
  if (ch.error) throw new Error(ch.error.message);
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) return [];

  const plRes = await fetch(
    "https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50" +
    "&playlistId=" + uploads + "&key=" + YOUTUBE_API_KEY
  );
  const pl = await plRes.json();
  if (pl.error) throw new Error(pl.error.message);

  const cutoff = Date.now() - RECENT_UPLOAD_DAYS * 24 * 3600 * 1000;
  return (pl.items || [])
    .filter((it) => {
      const t = Date.parse(it.contentDetails?.videoPublishedAt || "");
      return Number.isFinite(t) && t >= cutoff;
    })
    .map((it) => it.contentDetails.videoId);
}

async function fetchVideoMeta(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const url =
      "https://www.googleapis.com/youtube/v3/videos" +
      "?part=snippet,contentDetails,statistics&id=" + chunk.join(",") +
      "&key=" + YOUTUBE_API_KEY;
    const data = await (await fetch(url)).json();
    if (data.error) throw new Error(data.error.message);
    for (const it of data.items || []) {
      const st = it.statistics || {};
      out[it.id] = {
        title: it.snippet.title,
        publishedAt: it.snippet.publishedAt.slice(0, 10),
        publishedFull: it.snippet.publishedAt,           // 전체 게시시각(ISO, 시간 포함)
        duration: isoDurToMMSS(it.contentDetails.duration),
        // 실제 누적 지표(유튜브 표기값) — 30일 윈도우 Analytics 대신 이걸 시트에 기록
        realViews: st.viewCount != null ? Number(st.viewCount) : null,
        realLikes: st.likeCount != null ? Number(st.likeCount) : null,
        realComments: st.commentCount != null ? Number(st.commentCount) : null,
      };
    }
  }
  return out;
}

// 그날 업로드된 영상 수 세기 (날짜 -> 개수)
async function fetchUploadsPerDay(metaList) {
  const counter = {};
  for (const m of metaList) {
    if (!m.publishedAt) continue;
    counter[m.publishedAt] = (counter[m.publishedAt] || 0) + 1;
  }
  return counter;
}

// ===================================================================
//  구글 시트에 쓰기
// ===================================================================

// 특정 탭의 한 열(예: 날짜 열)을 읽어서 "값 -> 행번호" 지도 만들기
async function readColumn(sheets, tab, colLetter, firstRow) {
  const range = `${tab}!${colLetter}${firstRow}:${colLetter}`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });
  const vals = res.data.values || [];
  const map = {};
  vals.forEach((row, i) => {
    const v = (row[0] || "").toString().trim();
    if (v) map[v] = firstRow + i;
  });
  return { map, nextEmptyRow: firstRow + vals.length };
}

// 일별 탭 기록
// 컬럼: B날짜 C구독자 D추가된영상 E좋아요 F댓글 G공유 H조회수
//       I노출수(건드림X) J노출CTR(X) K평균조회율 L시청지속률 M평균시청시간
async function writeDaily(sheets, daily, uploadsPerDay) {
  // 날짜는 B열. 날짜 형식을 시트와 맞춤: 시트가 "26-06-14" 형태였음 → YY-MM-DD
  const toSheetDate = (iso) => iso.slice(2); // 2026-06-14 -> 26-06-14
  const { map, nextEmptyRow } = await readColumn(sheets, DAILY_TAB, "B", DAILY_FIRST_ROW);

  const updates = [];
  let appendRow = nextEmptyRow;

  for (const d of daily) {
    const sd = toSheetDate(d.date);
    let row = map[sd];
    if (!row) { row = appendRow++; }

    // 같은 줄에 B~H, K~M 만 채움 (I,J 노출수/CTR 과 N 특이사항은 안 건드림)
    // 두 묶음으로 나눠서 기록 (I,J 건너뛰기 위해)
    updates.push({
      range: `${DAILY_TAB}!B${row}:H${row}`,
      values: [[
        sd,
        d.subsNet,
        uploadsPerDay[d.date] || 0,
        d.likes,
        d.comments,
        d.shares,
        d.views,
      ]],
    });
    updates.push({
      range: `${DAILY_TAB}!K${row}:M${row}`,
      values: [[
        d.avgViewPct / 100,        // 평균조회율 (%표시 셀이면 0.65 형태)
        d.avgViewPct / 100,        // 시청지속률 (동일 값 사용)
        secToMMSS(d.avgViewDurSec),// 평균시청시간
      ]],
    });
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { valueInputOption: "USER_ENTERED", data: updates },
    });
  }
  return daily.length;
}

// 영상별 탭 기록
// 컬럼: B업로드일 C형태(X) D타이틀 E영상길이 F노출수(X) G CTR(X)
//       H평균조회율 I조회수 J좋아요 K댓글 L공유 M구독전환
async function writeVideos(sheets, videos, meta) {
  // ⚠️ 반드시 영상ID(A열)로 행을 찾는다.
  // 예전에는 타이틀(D열)로 찾았는데, 제목을 바꾸면 기존 행을 못 찾아 새 행이 append 되고
  // 옛 제목 행이 그대로 남아 같은 영상이 2~3행으로 중복됐다(롱폼 편수가 부풀려져 평균이 전부 왜곡).
  // 이 채널은 제목 최적화가 핵심 작업이라 그 작업을 할 때마다 데이터가 깨지는 구조였다.
  const { map: idMap, nextEmptyRow: idEnd } = await readColumn(sheets, VIDEO_TAB, "A", VIDEO_FIRST_ROW);
  const { map: titleMap, nextEmptyRow: titleEnd } = await readColumn(sheets, VIDEO_TAB, "D", VIDEO_FIRST_ROW);
  const updates = [];
  let appendRow = Math.max(idEnd, titleEnd);   // A열이 빈 예전 행이 있어도 덮어쓰지 않도록 큰 쪽

  for (const v of videos) {
    const m = meta[v.video_id] || {};
    const title = m.title || v.video_id;
    // ID로 먼저 찾고, ID가 안 적힌 예전 행은 타이틀로 폴백(찾으면 아래에서 A열에 ID를 채워준다)
    let row = idMap[v.video_id] || titleMap[title];
    if (!row) { row = appendRow++; }

    // A: 영상ID (재생용, 보통 숨겨두는 열), B: 업로드일
    updates.push({
      range: `${VIDEO_TAB}!A${row}`,
      values: [[v.video_id]],
    });
    updates.push({
      range: `${VIDEO_TAB}!B${row}`,
      values: [[m.publishedAt || ""]],
    });
    updates.push({
      range: `${VIDEO_TAB}!D${row}:E${row}`,
      values: [[title, m.duration || ""]],
    });
    // H~M 채움 (F노출수 G CTR 은 안 건드림)
    // 조회수·좋아요·댓글은 유튜브 실제 누적값(Data API) 우선 — 30일 윈도우 Analytics는 실제와 달라 혼동됨.
    // (평균조회율·공유·구독전환은 Analytics 기간 지표 그대로 — Data API가 제공 안 함)
    updates.push({
      range: `${VIDEO_TAB}!H${row}:M${row}`,
      values: [[
        v.avgViewPct / 100, // 평균조회율
        m.realViews != null ? m.realViews : v.views,       // 조회수(실제 누적)
        m.realLikes != null ? m.realLikes : v.likes,       // 좋아요(실제 누적)
        m.realComments != null ? m.realComments : v.comments, // 댓글(실제 누적)
        v.shares,
        v.subsGained,       // 구독전환
      ]],
    });
    // W열: 전체 게시시각(ISO) — 시간대 분석용 (보이지 않는 열)
    updates.push({
      range: `${VIDEO_TAB}!W${row}`,
      values: [[m.publishedFull || ""]],
    });
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { valueInputOption: "USER_ENTERED", data: updates },
    });
  }
  return videos.length;
}

// 업로드일 표기를 4자리 연도로 통일한다.
// 시트에 사람이 손으로 넣은 행은 "26-06-02"(2자리), 동기화가 쓴 행은 "2026-07-17"(4자리)로 섞여 있다.
// 화면 정렬이 문자열 비교라 "26-…" > "2026-…" 이 되어(둘째 글자 6 > 0)
// 손입력한 6월 숏폼이 8월 롱폼보다 위에 뜬다. 새로 올린 영상이 목록에 안 보이는 원인.
// 시트 원본은 건드리지 않고 읽을 때만 맞춘다.
function normUploadDate(s) {
  const v = String(s == null ? "" : s).trim();
  return /^\d{2}-\d{2}-\d{2}$/.test(v) ? "20" + v : v;
}

// 대시보드 화면이 읽을 데이터 (시트 그대로 읽어서 반환)
async function readForDashboard(sheets) {
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: SHEET_ID,
    ranges: [`${DAILY_TAB}!B${DAILY_FIRST_ROW}:N`, `${VIDEO_TAB}!A${VIDEO_FIRST_ROW}:W`],
  });
  const videos = (res.data.valueRanges?.[1]?.values || []).map((row) => {
    const r = row.slice();
    r[1] = normUploadDate(r[1]);   // B열 = 업로드일
    return r;
  });
  return {
    daily: res.data.valueRanges?.[0]?.values || [],
    videos,
  };
}

// ===================================================================
//  API
// ===================================================================

async function runSync() {
  let step = "초기화";
  try {
    const missing = [];
    if (!OAUTH_CLIENT_ID) missing.push("OAUTH_CLIENT_ID");
    if (!OAUTH_CLIENT_SECRET) missing.push("OAUTH_CLIENT_SECRET");
    if (!OAUTH_REFRESH_TOKEN) missing.push("OAUTH_REFRESH_TOKEN");
    if (!GOOGLE_SERVICE_ACCOUNT) missing.push("GOOGLE_SERVICE_ACCOUNT");
    if (!SHEET_ID) missing.push("SHEET_ID");
    if (missing.length) throw new Error("환경변수 누락: " + missing.join(", "));

    const auth = getOAuth();
    const sheets = getSheetsClient();

    step = "채널분석(Analytics)";
    const daily = await fetchChannelDaily(auth);

    step = "영상분석(Analytics)";
    const vids = await fetchVideoAnalytics(auth);

    // Analytics 지연(2~3일) 때문에 갓 올린 영상이 목록에서 빠진다.
    // 업로드 사실은 Data API로 바로 확인되므로 최근 업로드를 합집합으로 넣는다.
    // 지표는 0으로 시작하지만 조회수·좋아요·댓글은 Data API 실제 누적값으로 채워진다.
    step = "최근 업로드(Data API)";
    let extra = [];
    try {
      const known = new Set(vids.map((v) => v.video_id));
      const recent = await fetchRecentUploadIds();
      extra = recent.filter((id) => !known.has(id)).map((id) => ({
        video_id: id, views: 0, likes: 0, comments: 0,
        shares: 0, subsGained: 0, avgViewPct: 0, avgViewDurSec: 0,
      }));
      if (extra.length) console.log("🆕 Analytics 미반영 신규 업로드:", extra.length, "편");
    } catch (e) { console.log("recent-uploads err:", e.message); }
    const allVids = vids.concat(extra);

    step = "영상정보(Data API)";
    const meta = await fetchVideoMeta(allVids.map((v) => v.video_id));
    const uploadsPerDay = await fetchUploadsPerDay(Object.values(meta));

    step = "시트쓰기(일별)";
    const dCount = await writeDaily(sheets, daily, uploadsPerDay);
    step = "시트쓰기(영상별)";
    const vCount = await writeVideos(sheets, allVids, meta);

    return { dailyRows: dCount, videoRows: vCount };
  } catch (e) {
    throw new Error(`[${step}] ${e.message}`);
  }
}
app.post("/api/sync", async (req, res) => {
  try { res.json({ ok: true, ...(await runSync()) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 영상 하나의 "게시 후 일자별" 추이 (조회/좋아요/댓글/공유/구독/평균조회율)
app.post("/api/video", async (req, res) => {
  try {
    const id = (req.body && req.body.id) || req.query.id;
    const start = fullDate((req.body && req.body.start) || req.query.start);
    if (!id) return res.status(400).json({ ok: false, error: "영상 id 없음" });
    const auth = getOAuth();
    const ya = google.youtubeAnalytics({ version: "v2", auth });
    const r = await ya.reports.query({
      ids: "channel==MINE",
      filters: "video==" + id,
      startDate: start,
      endDate: ymd(new Date()),
      dimensions: "day",
      metrics: "views,likes,comments,shares,subscribersGained,averageViewPercentage",
      sort: "day",
    });
    const rows = (r.data.rows || []).map((x) => ({
      date: x[0], views: Number(x[1]||0), likes: Number(x[2]||0),
      comments: Number(x[3]||0), shares: Number(x[4]||0),
      subs: Number(x[5]||0), avp: Number(x[6]||0),
    }));
    res.json({ ok: true, rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 실시간 — 현재 시점 채널/영상 누적 지표(지연 없음). OAuth로 예약(공개예정) 영상도 포함
app.get("/api/live", async (req, res) => {
  try {
    if (!CHANNEL_ID) return res.status(400).json({ ok: false, error: "CHANNEL_ID 누락" });
    const yt = google.youtube({ version: "v3", auth: getOAuth() }); // OAuth → 예약/비공개 영상도 조회 가능
    const ch = await yt.channels.list({ part: "statistics,contentDetails", id: CHANNEL_ID });
    const st = ch.data.items?.[0]?.statistics || {};
    const uploads = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    let videos = [];
    if (uploads) {
      const pl = await yt.playlistItems.list({ part: "contentDetails", maxResults: 15, playlistId: uploads });
      const ids = (pl.data.items || []).map((it) => it.contentDetails.videoId);
      if (ids.length) {
        const vs = await yt.videos.list({ part: "snippet,statistics,status,contentDetails", id: ids.join(",") });
        videos = (vs.data.items || [])
          // 공개 영상 OR 예약 영상(공개예정 시각 있음)만 — 그냥 비공개/일부공개는 제외
          .filter((it) => it.status?.privacyStatus === "public" || it.status?.publishAt)
          .map((it) => ({
            id: it.id, title: it.snippet.title, publishedAt: it.snippet.publishedAt,
            duration: isoDurToMMSS(it.contentDetails?.duration),   // 숏폼/롱폼 구분용
            views: Number(it.statistics?.viewCount || 0),
            likes: Number(it.statistics?.likeCount || 0),
            comments: Number(it.statistics?.commentCount || 0),
            scheduled: it.status?.privacyStatus !== "public" && !!it.status?.publishAt,
            publishAt: it.status?.publishAt || null,
          }));
      }
    }
    res.json({
      ok: true, at: new Date().toISOString(),
      channel: { subscribers: Number(st.subscriberCount || 0), totalViews: Number(st.viewCount || 0), videoCount: Number(st.videoCount || 0) },
      videos,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 초기 반응 속도: 게시 후 첫 EARLY_DAYS일 조회수 / (일×24) = 초기 시간당 조회수
//  - 유튜브는 시(hour) 단위 소급은 안 주지만 일(day) 단위는 과거 영상도 제공 → 기존 영상도 계산 가능
//  - 모든 영상 동일 기준(첫 N일). 결과는 변동성 낮으므로 20분 캐시
let earlyCache = { at: 0, data: {} };
app.get("/api/early", async (req, res) => {
  try {
    if (!CHANNEL_ID) return res.status(400).json({ ok: false, error: "CHANNEL_ID 누락" });

    // ① 자동 폴백(Analytics 첫 N일) — 비싸므로 20분 캐시
    let early;
    if (Date.now() - earlyCache.at < 20 * 60 * 1000 && Object.keys(earlyCache.data).length) {
      early = earlyCache.data;
    } else {
      early = {};
      const yt = google.youtube({ version: "v3", auth: getOAuth() });
      const ya = google.youtubeAnalytics({ version: "v2", auth: getOAuth() });
      const ch = await yt.channels.list({ part: "contentDetails", id: CHANNEL_ID });
      const uploads = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
      if (uploads) {
        const pl = await yt.playlistItems.list({ part: "contentDetails,snippet", maxResults: 25, playlistId: uploads });
        const items = (pl.data.items || []).map((it) => ({ id: it.contentDetails.videoId, publishedAt: it.contentDetails.videoPublishedAt || it.snippet.publishedAt }));
        const CH = 6;
        for (let i = 0; i < items.length; i += CH) {
          const chunk = items.slice(i, i + CH);
          await Promise.all(chunk.map(async (it) => {
            try {
              const pub = new Date(it.publishedAt);
              const start = ymd(pub);
              const end = ymd(new Date(pub.getTime() + (EARLY_DAYS - 1) * 86400000));
              const r = await ya.reports.query({
                ids: "channel==MINE", startDate: start, endDate: end,
                dimensions: "day", metrics: "views", filters: "video==" + it.id,
              });
              let sum = 0; (r.data.rows || []).forEach((row) => sum += Number(row[1] || 0));
              early[it.id] = { views: sum, perHour: Math.round(sum / (EARLY_DAYS * 24)), days: EARLY_DAYS };
            } catch (_) { /* 영상별 실패는 건너뜀 */ }
          }));
        }
      }
      earlyCache = { at: Date.now(), data: early };
    }

    // ② 수동 입력(영상초기반응 탭) 덮어쓰기 — 최우선, 매번 최신 반영(캐시 안 함)
    const merged = { ...early };
    try {
      const sheets = getSheetsClient();
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${HOURFIX_TAB}!A2:H` });
      (r.data.values || []).forEach((x) => {
        const id = String(x[0] || "").trim(); if (!id) return;
        // x[2..7] = 1h..6h 누적조회수. 윈도우 이하에서 채워진 가장 큰 시간 사용
        let best = null;
        for (let hh = 1; hh <= EARLY_WINDOW_H; hh++) {
          const cell = String(x[1 + hh] || "").trim();
          const val = Number(cell.replace(/[^0-9.-]/g, ""));
          if (cell !== "" && !isNaN(val)) best = { hour: hh, views: val };
        }
        if (best) merged[id] = { views: best.views, perHour: Math.round(best.views / best.hour), hours: best.hour, window: EARLY_WINDOW_H, source: "manual", complete: best.hour >= EARLY_WINDOW_H };
      });
    } catch (_) { /* 탭 없음 */ }

    res.json({ ok: true, days: EARLY_DAYS, window: EARLY_WINDOW_H, early: merged });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 영상초기반응 탭에 현재 공개 영상 목록을 채워줌(ID·제목) → 사용자는 1~6h 칸만 입력
app.post("/api/init-hourfix", async (req, res) => {
  try {
    if (!CHANNEL_ID) return res.status(400).json({ ok: false, error: "CHANNEL_ID 누락" });
    const sheets = getSheetsClient();
    await ensureTab(sheets, HOURFIX_TAB, ["영상ID", "제목", "1h", "2h", "3h", "4h", "5h", "6h"]);
    const exist = new Set();
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${HOURFIX_TAB}!A2:A` });
      (r.data.values || []).forEach((x) => x[0] && exist.add(String(x[0]).trim()));
    } catch (_) {}
    const yt = google.youtube({ version: "v3", auth: getOAuth() });
    const ch = await yt.channels.list({ part: "contentDetails", id: CHANNEL_ID });
    const up = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!up) return res.json({ ok: true, added: 0 });
    const pl = await yt.playlistItems.list({ part: "contentDetails", maxResults: 25, playlistId: up });
    const ids = (pl.data.items || []).map((it) => it.contentDetails.videoId);
    const vs = await yt.videos.list({ part: "snippet,status", id: ids.join(",") });
    const rows = (vs.data.items || [])
      .filter((it) => it.status?.privacyStatus === "public" && !exist.has(it.id))
      .map((it) => [it.id, it.snippet.title, "", "", "", "", "", ""]);
    if (rows.length) await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${HOURFIX_TAB}!A:H`,
      valueInputOption: "USER_ENTERED", requestBody: { values: rows },
    });
    res.json({ ok: true, added: rows.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 과거 vs 현재 비교 (광고 유입 자동 제외)
//  - 과거(6/1 이전) 영상: compare_past.json 하드코딩 데이터 사용(변동성 낮음 → 즉시)
//  - 현재(6/1 이후) 영상: 라이브 계산(개수 적어 트래픽소스 조회가 빠름)
app.get("/api/compare", async (req, res) => {
  try {
    const auth = getOAuth();
    const ya = google.youtubeAnalytics({ version: "v2", auth });
    const yt = google.youtube({ version: "v3", auth }); // youtube.readonly 필요(비공개 영상)
    const end = ymd(new Date());

    // 1) 6/1 이후 영상별 합계 (startDate를 컷오프로 좁혀 현재 활동만)
    const totalRes = await ya.reports.query({
      ids: "channel==MINE", startDate: COMPARE_CUTOFF, endDate: end,
      dimensions: "video", metrics: "views,averageViewPercentage,subscribersGained",
      sort: "-views", maxResults: 200,
    });
    const totals = {};
    (totalRes.data.rows || []).forEach((r) => totals[r[0]] = { views: +r[1] || 0, avp: +r[2] || 0, subs: +r[3] || 0 });

    // 2) 제목·게시일·길이·공개상태 → 6/1 이후 업로드 & "공개" 영상만 "현재"로 추림
    let ids = Object.keys(totals);
    const meta = {};
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const v = await yt.videos.list({ part: "snippet,contentDetails,status", id: chunk.join(",") });
      (v.data.items || []).forEach((it) => meta[it.id] = {
        title: it.snippet.title, publishedAt: it.snippet.publishedAt,
        duration: isoDurToMMSS(it.contentDetails.duration),
        privacy: it.status?.privacyStatus,   // public / unlisted / private(예약 포함)
      });
    }
    // 공개(public)만 — 예약(미공개)·비공개·일부공개 제외
    ids = ids.filter((id) => (meta[id]?.publishedAt || "") >= COMPARE_CUTOFF && totals[id].views > 0 && meta[id]?.privacy === "public");

    // 3) 현재 영상만 광고(ADVERTISING) 유입 조회 (몇 개뿐이라 빠름)
    const ads = {};
    const CHUNK = 10;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      await Promise.all(chunk.map(async (id) => {
        try {
          const tr = await ya.reports.query({
            ids: "channel==MINE", startDate: COMPARE_CUTOFF, endDate: end,
            dimensions: "insightTrafficSourceType", metrics: "views",
            filters: "video==" + id,
          });
          let adv = 0;
          (tr.data.rows || []).forEach((row) => { if (row[0] === "ADVERTISING") adv = +row[1] || 0; });
          ads[id] = adv;
        } catch (_) { ads[id] = 0; }
      }));
    }

    const ADSHARE = Number(req.query.threshold || 0.7);
    const current = ids.map((id) => {
      const t = totals[id], ad = ads[id] || 0;
      const organic = Math.max(0, t.views - ad);
      const adShare = t.views ? ad / t.views : 0;
      const m = meta[id] || {};
      return {
        id, title: m.title || id, publishedAt: m.publishedAt || "", duration: m.duration || "",
        views: t.views, ad, organic, adShare, avp: t.avp, subs: t.subs,
        isAd: adShare >= ADSHARE,
      };
    }).filter((v) => v.publishedAt);

    // 과거(하드코딩) + 현재(라이브) 합치기
    res.json({ ok: true, videos: [...PAST_COMPARE, ...current], pastCount: PAST_COMPARE.length, liveCount: current.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/data", async (req, res) => {
  try {
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) {
      return res.json({ ok: true, daily: [], videos: [] });
    }
    const sheets = getSheetsClient();
    const data = await readForDashboard(sheets);
    let channel = null;
    try { channel = await fetchChannelInfo(); } catch (_) {}
    res.json({ ok: true, channel, ...data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
//  관리자 모드 (비밀번호 잠금 + 셀 수정 + 설정 저장)
// ===================================================================

// 탭 없으면 만들기 (헤더 없이 — A1에 데이터를 직접 쓰는 설정탭용)
async function ensureTabExists(sheets, title) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === title);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title } } }] },
    });
  }
}

// 비밀번호 확인
app.post("/api/admin/verify", (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.status(500).json({ ok: false, error: "서버에 ADMIN_PASSWORD가 설정되지 않았습니다." });
  }
  const pw = (req.body || {}).pw;
  res.json({ ok: checkPw(pw) });
});

// 셀 한 칸 쓰기 (노출수/CTR 수동 입력)
//   daily: 노출수=I열, CTR=J열 (B열 날짜로 행 찾기)
//   video: 노출수=F열, CTR=G열 (A열 영상ID로 행 찾기)
app.post("/api/cell", async (req, res) => {
  try {
    const { pw, type, key, field, value } = req.body || {};
    if (!checkPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    if (!key) return res.status(400).json({ ok: false, error: "key(날짜/영상ID)가 없습니다." });
    if (field !== "impr" && field !== "ctr") return res.status(400).json({ ok: false, error: "field 오류" });

    const sheets = getSheetsClient();
    let tab, findCol, firstRow, col;
    if (type === "daily") {
      tab = DAILY_TAB; findCol = "B"; firstRow = DAILY_FIRST_ROW; col = field === "impr" ? "I" : "J";
    } else if (type === "video") {
      tab = VIDEO_TAB; findCol = "A"; firstRow = VIDEO_FIRST_ROW; col = field === "impr" ? "F" : "G";
    } else {
      return res.status(400).json({ ok: false, error: "type 오류" });
    }

    const { map } = await readColumn(sheets, tab, findCol, firstRow);
    const row = map[String(key).trim()];
    if (!row) return res.status(404).json({ ok: false, error: "해당 행을 시트에서 찾지 못했습니다: " + key });

    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${tab}!${col}${row}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[value === "" || value == null ? "" : value]] },
    });
    res.json({ ok: true, row, col });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 설정 읽기 (KPI·제목 등) — _설정 탭 A1의 JSON
app.get("/api/config", async (req, res) => {
  try {
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return res.json({ ok: true, config: null });
    const sheets = getSheetsClient();
    let config = null;
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CONFIG_TAB}!A1` });
      const raw = r.data.values?.[0]?.[0];
      if (raw) config = JSON.parse(raw);
    } catch (_) { /* 탭 없거나 JSON 아님 → null */ }
    res.json({ ok: true, config });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ----- 트래픽 소스 (검색 유입 비중) -----
// 노출수·CTR과 달리 트래픽 소스는 Analytics API가 제공해서 자동 수집이 된다.
// 롱폼 검색 자산화(제목 검색어화·챕터·재생목록)의 성패를 재는 1순위 지표.
const TRAFFIC_TTL = 30 * 60 * 1000;   // 30분 캐시 (쿼터 절약)
let trafficCache = { at: 0, data: null };

app.get("/api/traffic", async (req, res) => {
  try {
    if (!req.query.force && trafficCache.data && Date.now() - trafficCache.at < TRAFFIC_TTL) {
      return res.json({ ok: true, cached: true, ...trafficCache.data });
    }
    const auth = getOAuth();
    const ya = google.youtubeAnalytics({ version: "v2", auth });
    const end = ymd(new Date());
    const back = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); };

    // 1) 채널 전체 — 기간별 트래픽 소스 구성
    const channel = {};
    await Promise.all([7, 28, 90].map(async (n) => {
      try {
        const r = await ya.reports.query({
          ids: "channel==MINE", startDate: back(n), endDate: end,
          dimensions: "insightTrafficSourceType", metrics: "views",
        });
        const by = {}; let total = 0;
        (r.data.rows || []).forEach((row) => { by[row[0]] = +row[1] || 0; total += +row[1] || 0; });
        channel[n] = { by, total, searchShare: total ? (by.YT_SEARCH || 0) / total : 0 };
      } catch (_) { channel[n] = null; }
    }));

    // 2) 영상별 — 게시 이후(=채널 시작일부터) 검색 유입 비중
    const listRes = await ya.reports.query({
      ids: "channel==MINE", startDate: TRAFFIC_SINCE, endDate: end,
      dimensions: "video", metrics: "views", sort: "-views", maxResults: 200,
    });
    const ids = (listRes.data.rows || []).filter((r) => (+r[1] || 0) > 0).map((r) => r[0]);
    const videos = {};
    const CHUNK = 10;
    for (let i = 0; i < ids.length; i += CHUNK) {
      await Promise.all(ids.slice(i, i + CHUNK).map(async (id) => {
        try {
          const tr = await ya.reports.query({
            ids: "channel==MINE", startDate: TRAFFIC_SINCE, endDate: end,
            dimensions: "insightTrafficSourceType", metrics: "views",
            filters: "video==" + id,
          });
          const by = {}; let total = 0;
          (tr.data.rows || []).forEach((row) => { by[row[0]] = +row[1] || 0; total += +row[1] || 0; });
          const search = by.YT_SEARCH || 0;
          videos[id] = { search, total, share: total ? search / total : 0,
                         suggested: by.RELATED_VIDEO || 0, browse: by.BROWSE || 0, shorts: by.SHORTS || 0 };
        } catch (_) { /* 개별 실패는 건너뜀 */ }
      }));
    }
    const data = { channel, videos, at: new Date().toISOString() };
    trafficCache = { at: Date.now(), data };
    res.json({ ok: true, cached: false, ...data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ----- 조치이력 (제목·썸네일·챕터 수정 등 우리가 한 일) -----
// 성과 변화를 '언제 무엇을 했는지'와 붙여 읽기 위한 이벤트 로그.
// 시트 탭: A날짜(2026-08-10, 예전 "26-08-10"도 읽을 때 맞춰 줌) B영상ID(비우면 채널 전체) C구분 D내용
app.get("/api/actions", async (req, res) => {
  try {
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return res.json({ ok: true, actions: [] });
    const sheets = getSheetsClient();
    let rows = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A2:D` });
      rows = r.data.values || [];
    } catch (_) { /* 탭이 아직 없으면 빈 배열 */ }
    const actions = rows
      .filter(r => (r[0] || "").trim())
      // 날짜는 시트에 "26-11-03"처럼 들어가 있어도 "2026-11-03"으로 맞춰 내보낸다(그래프 세로선이 날짜 라벨과 정확히 같아야 찍힘)
      .map(r => ({ date: normDate(r[0]), videoId: (r[1] || "").trim(), kind: (r[2] || "").trim(), note: (r[3] || "").trim() }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    res.json({ ok: true, actions });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function addActionRow(sheets, { date, videoId, kind, note }) {
  await ensureTabExists(sheets, ACTION_TAB);
  // 헤더가 없으면 먼저 넣어준다
  const head = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A1:D1` });
  if (!head.data.values || !head.data.values.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A1:D1`, valueInputOption: "RAW",
      requestBody: { values: [["날짜", "영상ID", "구분", "내용"]] },
    });
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A:D`,
    valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
    requestBody: { values: [[normDate(date), videoId || "", kind, note || ""]] },
  });
}
// 조치이력 추가 (관리자) — 맨 아래에 한 줄 append
app.post("/api/actions", async (req, res) => {
  try {
    const { pw, date, videoId, kind, note } = req.body || {};
    if (!checkPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    if (!date || !kind) return res.status(400).json({ ok: false, error: "날짜와 구분은 필수입니다." });
    const sheets = getSheetsClient();
    await addActionRow(sheets, { date, videoId, kind, note });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
// 📅 콘텐츠 캘린더 — 인스타(미주옵·회사) 게시물과 일정, 유튜브 영상 메모
//  - 유튜브 영상 자체는 /api/data 의 VIDEOS 에서 자동으로 그린다 (여기 저장 안 함)
//  - 여기 저장하는 건: 인스타 게시물·릴스, 아직 안 올린 유튜브 계획, 그리고
//    유튜브 영상별 덧붙임(kind=ytmeta, id="yt:<영상ID>": 시황 여부·메모)
//  - 시트 탭이 비어 있으면 calendar_seed.json(기존 캘린더에서 옮긴 데이터)을 보여 주고,
//    첫 저장 때 시드를 탭에 통째로 써 넣는다
// ===================================================================
const CAL_TAB = process.env.CAL_TAB || "콘텐츠캘린더";
const CAL_COLS = ["id", "kind", "account", "format", "date", "time", "title", "status", "topic", "memo", "color", "title_type", "updated"];
const calSeed = () => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, "calendar_seed.json"), "utf8")); } catch (_) { return []; } };
const calRow = (it) => CAL_COLS.map((k) => (it[k] == null ? "" : String(it[k])));
const calObj = (r) => Object.fromEntries(CAL_COLS.map((k, i) => [k, (r[i] || "").toString()]));

async function calRead(sheets) {
  try {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A2:M` });
    return (r.data.values || []).map(calObj);
  } catch (_) { return null; }   // 탭 없음
}

// 시트 줄 수(기본 1000)가 모자라면 늘린다
async function calEnsureRows(sheets, need) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: "sheets.properties" });
  const prop = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === CAL_TAB);
  if (prop && prop.gridProperties && prop.gridProperties.rowCount < need) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [
      { appendDimension: { sheetId: prop.sheetId, dimension: "ROWS", length: Math.max(500, need - prop.gridProperties.rowCount) } }] } });
  }
}
// 오른쪽으로 밀려 붙은 줄을 A열로 되돌리고, 빈 줄을 없애고, 같은 id는 마지막 것만 남긴다 (op: "repair")
async function calRepair(sheets) {
  const g = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A2:BZ` });
  const vals = g.data.values || [];
  let moved = 0;
  const rows = vals.map((x) => {
    if (x[0]) return x.slice(0, 13);
    for (let i = 13; i < x.length; i++) {
      if (x[i] && /^[\w:.-]{1,80}$/.test(x[i]) && ["post", "event", "ytmeta"].includes(x[i + 1])) { moved++; return x.slice(i, i + 13); }
    }
    return null;
  });
  const seen = new Set(), keep = new Array(rows.length).fill(null);
  for (let i = rows.length - 1; i >= 0; i--) { const id = rows[i] && rows[i][0]; if (!id || seen.has(id)) continue; seen.add(id); keep[i] = rows[i]; }
  const packed = keep.filter(Boolean).map((x) => { const y = x.slice(0, 13); while (y.length < 13) y.push(""); return y; });
  if (!packed.length) return { ok: false, error: "읽은 줄이 없습니다." };
  await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A2:BZ` });
  await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A2:M${packed.length + 1}`, valueInputOption: "RAW", requestBody: { values: packed } });
  return { ok: true, before: vals.length, after: packed.length, moved };
}

app.get("/api/calendar", async (req, res) => {
  try {
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return res.json({ ok: true, items: calSeed(), seeded: false });
    const sheets = getSheetsClient();
    if (req.query.debug === "1") {   // 읽기 전용 점검: A열이 빈 줄에 무엇이 어디 붙어 있는지
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: "sheets.properties" });
      const prop = (meta.data.sheets || []).map((x) => x.properties).find((x) => x.title === CAL_TAB) || {};
      const g = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A1:ZZ` });
      const vals = g.data.values || [];
      const odd = [];
      vals.forEach((x, i) => { const first = x.findIndex((v) => v); const wide = x.length > 13; if ((i > 0 && !x[0] && first >= 0) || wide) odd.push({ row: i + 1, first, len: x.length, sample: x.slice(Math.max(first, 0), Math.max(first, 0) + 6) }); });
      return res.json({ ok: true, grid: prop.gridProperties, rows: vals.length, odd: odd.slice(0, 60) });
    }
    const rows = await calRead(sheets);
    const items = (rows || []).filter((x) => x.id);
    if (!items.length) return res.json({ ok: true, items: calSeed(), seeded: false });
    res.json({ ok: true, items, seeded: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 저장된 줄 읽기 — 비어 있으면 탭·헤더·시드를 먼저 만든다
async function calRows(sheets) {
  let rows = await calRead(sheets);
  if (!rows || !rows.filter((x) => x.id).length) {
    // 처음 저장 — 탭을 만들고 헤더와 시드를 먼저 써 넣는다
    await ensureTabExists(sheets, CAL_TAB);
    const seed = calSeed();
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A1`, valueInputOption: "RAW",
      requestBody: { values: [CAL_COLS, ...seed.map(calRow)] },
    });
    rows = seed.map((x) => calObj(calRow(x)));
  }
  return rows;
}
// 한 항목 쓰기 — 같은 id가 있으면 그 줄을 고치고, 없으면 맨 아래에 넣는다
async function calPut(sheets, rows, item) {
  const idx = rows.findIndex((x) => x.id === item.id);
  const row = calRow({ ...item, updated: new Date().toISOString() });
  if (idx >= 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A${idx + 2}:M${idx + 2}`, valueInputOption: "RAW",
      requestBody: { values: [row] },
    });
  } else {
    // 11/5: values.append가 표를 잘못 잡아 N열 오른쪽에 붙여 새 항목이 화면에 안 보이던 문제(인스타 10/26과 같은 증상)
    //  → 마지막으로 A열(id)이 찬 줄 다음에 직접 쓴다. 시트 줄 수가 모자라면 먼저 늘린다.
    let last = 1; rows.forEach((x, i) => { if (x.id) last = i + 2; });
    const next = last + 1;
    await calEnsureRows(sheets, next);
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A${next}:M${next}`, valueInputOption: "RAW",
      requestBody: { values: [row] },
    });
  }
}

// 저장·삭제 — body: { op: "upsert"|"delete", item, pw? }
// 10/26 사용자: 캘린더는 '수정 모드' 없이 바로 고친다.
// → 이 브라우저에서 비밀번호를 한 번 맞히면 30일짜리 서명 쿠키(cal_tok)를 주고, 그동안은 비밀번호 없이 저장된다.
//   (관리자 비밀번호 자체는 브라우저에 남기지 않는다)
const CAL_TOK_DAYS = 30;
const calSign = (exp) => require("crypto").createHmac("sha256", ADMIN_PASSWORD || "").update("cal:" + exp).digest("hex");
function calTokOk(req) {
  if (!ADMIN_PASSWORD) return false;
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)cal_tok=(\d+)\.([a-f0-9]{64})/);
  if (!m || Number(m[1]) < Date.now()) return false;
  const a = Buffer.from(m[2]), b = Buffer.from(calSign(m[1]));
  return a.length === b.length && require("crypto").timingSafeEqual(a, b);
}
function calTokSet(req, res) {
  const exp = Date.now() + CAL_TOK_DAYS * 86400000;
  const secure = (req.get("x-forwarded-proto") || req.protocol) === "https" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `cal_tok=${exp}.${calSign(exp)}; Max-Age=${CAL_TOK_DAYS * 86400}; Path=/api; HttpOnly; SameSite=Strict${secure}`);
}
// 화면이 처음 열릴 때 '이 브라우저는 바로 편집 가능한지'만 알려 준다
const calHits = new Map();
app.get("/api/calendar/can-edit", (req, res) => res.json({ ok: true, canEdit: calTokOk(req) }));
app.post("/api/calendar", async (req, res) => {
  try {
    const { op, item, pw } = req.body || {};
    const ip = req.ip || "x", now = Date.now(), hits = (calHits.get(ip) || []).filter((t) => now - t < 60000);
    if (hits.length >= 30) return res.status(429).json({ ok: false, error: "잠시 후 다시 시도해 주세요." });
    hits.push(now); calHits.set(ip, hits);
    if (pw != null && pw !== "") {
      if (!checkPw(pw)) return res.status(401).json({ ok: false, needPw: true, error: "비밀번호가 올바르지 않습니다." });
      calTokSet(req, res);
    } else if (!calTokOk(req)) {
      return res.status(401).json({ ok: false, needPw: true, error: "이 브라우저에서 처음 한 번만 비밀번호가 필요해요." });
    }
    if (!item || !item.id || !/^[\w:.-]{1,80}$/.test(item.id)) return res.status(400).json({ ok: false, error: "id가 없습니다." });
    if (op !== "delete" && op !== "repair" && !["post", "event", "ytmeta"].includes(item.kind)) return res.status(400).json({ ok: false, error: "종류가 올바르지 않습니다." });
    for (const k of CAL_COLS) if (item[k] != null && String(item[k]).length > 2000) return res.status(400).json({ ok: false, error: "내용이 너무 깁니다." });
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return res.status(500).json({ ok: false, error: "시트 연결 정보가 없습니다." });
    const sheets = getSheetsClient();
    const rows = await calRows(sheets);
    if (op === "repair") return res.json(await calRepair(sheets));
    const idx = rows.findIndex((x) => x.id === item.id);
    if (op === "delete") {
      if (idx >= 0) await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A${idx + 2}:M${idx + 2}` });
      return res.json({ ok: true });
    }
    await calPut(sheets, rows, item);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 설정 저장 (관리자) — _설정 탭 A1에 JSON 통째로
app.post("/api/config", async (req, res) => {
  try {
    const { pw, config } = req.body || {};
    if (!checkPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const sheets = getSheetsClient();
    await ensureTabExists(sheets, CONFIG_TAB);
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${CONFIG_TAB}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [[JSON.stringify(config)]] },
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
//  시간별 스냅샷 로봇 (업로드 후 24시간, 1시간 간격 자동 기록)
// ===================================================================
const SNAP_TAB = process.env.SNAP_TAB || "시간별스냅샷";

// 탭 없으면 만들고 헤더 깔기
async function ensureTab(sheets, title, header) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === title);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${title}!A1`,
      valueInputOption: "RAW", requestBody: { values: [header] },
    });
  }
}

// 한 번 스냅샷: 숏폼=업로드 후 24시간 / 롱폼(3분+)=업로드 후 7일 추적
const SNAP_LONG_HOURS = Number(process.env.SNAP_LONG_HOURS || 168); // 롱폼 추적 시간(기본 7일)
function isoDurToSec(d) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || "");
  if (!m) return 0;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}
async function snapshotJob() {
  if (!CHANNEL_ID || !YOUTUBE_API_KEY || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return 0;
  const sheets = getSheetsClient();
  // 업로드 재생목록
  const ch = await (await fetch(
    `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${CHANNEL_ID}&key=${YOUTUBE_API_KEY}`)).json();
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) return 0;
  const pl = await (await fetch(
    `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails,snippet&maxResults=50&playlistId=${uploads}&key=${YOUTUBE_API_KEY}`)).json();
  const now = Date.now();
  // 11/17: 최근 15개만 보던 것을 50개로 — 숏폼이 하루 여러 편 올라오면 롱폼이 7일 전에 목록 밖으로 밀려 추적이 끊겼다
  // 1차: 롱폼 최대 추적시간 안의 후보를 모두 모은 뒤, 길이 확인 후 최종 필터
  const cand = (pl.items || []).map((it) => ({
    id: it.contentDetails.videoId,
    publishedAt: it.contentDetails.videoPublishedAt || it.snippet.publishedAt,
    title: it.snippet.title,
  })).filter((v) => ((now - new Date(v.publishedAt).getTime()) / 3600000) <= SNAP_LONG_HOURS + 0.5);
  if (!cand.length) return 0;

  const ids = cand.map((v) => v.id);
  const stat = await (await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${ids.join(",")}&key=${YOUTUBE_API_KEY}`)).json();
  const sm = {}, dur = {};
  (stat.items || []).forEach((it) => { sm[it.id] = it.statistics; dur[it.id] = isoDurToSec(it.contentDetails?.duration); });
  // 2차: 숏폼(3분 미만)=24.5h까지 / 롱폼(3분+)=SNAP_LONG_HOURS까지
  const recent = cand.filter((v) => {
    const hrs = (now - new Date(v.publishedAt).getTime()) / 3600000;
    return (dur[v.id] >= 180) ? hrs <= SNAP_LONG_HOURS + 0.5 : hrs <= 24.5;
  });
  if (!recent.length) return 0;

  await ensureTab(sheets, SNAP_TAB, ["타임스탬프", "영상ID", "제목", "게시후시간(H)", "조회수", "좋아요", "댓글"]);
  const rows = recent.map((v) => {
    const s = sm[v.id] || {};
    const hrs = (now - new Date(v.publishedAt).getTime()) / 3600000;
    return [new Date().toISOString(), v.id, v.title, Number(hrs.toFixed(2)),
      Number(s.viewCount || 0), Number(s.likeCount || 0), Number(s.commentCount || 0)];
  });
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${SNAP_TAB}!A:G`,
    valueInputOption: "USER_ENTERED", requestBody: { values: rows },
  });
  console.log(`📸 스냅샷 기록: ${rows.length}개 영상`);
  return rows.length;
}

// 수동 트리거
app.post("/api/snapshot", async (req, res) => {
  try { const n = await snapshotJob(); res.json({ ok: true, count: n }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 특정 영상의 시간별 스냅샷 읽기 (24시간 그래프용)
app.get("/api/video-hourly", async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ ok: false, error: "id 없음" });
    const sheets = getSheetsClient();
    let rows = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${SNAP_TAB}!A2:G` });
      rows = (r.data.values || []).filter((x) => x[1] === id).map((x) => ({
        hours: Number(x[3] || 0), views: Number(x[4] || 0),
        likes: Number(x[5] || 0), comments: Number(x[6] || 0),
      })).sort((a, b) => a.hours - b.hours);
    } catch (_) {}
    res.json({ ok: true, rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 특정 영상 실시간 현재 지표 (ID 직접 지정) — 업로드 목록 색인 전이라도 즉시 추적
//   OAuth 사용 → 본인 소유 비공개/일부공개/예약 영상도 조회 가능
app.get("/api/video-live", async (req, res) => {
  try {
    const id = String(req.query.id || "").trim();
    if (!id) return res.status(400).json({ ok: false, error: "id 없음" });
    const yt = google.youtube({ version: "v3", auth: getOAuth() });
    const vs = await yt.videos.list({ part: "snippet,statistics,status,contentDetails", id });
    const it = (vs.data.items || [])[0];
    if (!it) return res.status(404).json({ ok: false, error: "영상을 찾을 수 없어요(ID 확인 또는 접근 권한)" });
    res.json({ ok: true, video: {
      id: it.id, title: it.snippet.title, publishedAt: it.snippet.publishedAt,
      duration: isoDurToMMSS(it.contentDetails?.duration),
      privacy: it.status?.privacyStatus,
      views: Number(it.statistics?.viewCount || 0),
      likes: Number(it.statistics?.likeCount || 0),
      comments: Number(it.statistics?.commentCount || 0),
      scheduled: it.status?.privacyStatus !== "public" && !!it.status?.publishAt,
      publishAt: it.status?.publishAt || null,
    } });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 썸네일 A/B 테스트 실시간 추적 — 특정 영상의 "A/B 시작시각 이후" 조회수/유입속도/시계열
//   start(ISO 또는 ms) 이후 = 현재 실제 조회수 - (start 직전 스냅샷 조회수)
//   시간별스냅샷(1시간 간격)으로 시작 이후 곡선을 그림. 현재 조회수는 지연 없이 즉시.
app.get("/api/ab-test", async (req, res) => {
  try {
    const id = String(req.query.id || "").trim();
    if (!id) return res.status(400).json({ ok: false, error: "id 없음" });
    const startTs = req.query.start ? new Date(isNaN(+req.query.start) ? req.query.start : +req.query.start).getTime() : null;

    // 현재 실시간 지표(Data API, OAuth → 본인 소유 영상)
    const yt = google.youtube({ version: "v3", auth: getOAuth() });
    const vs = await yt.videos.list({ part: "snippet,statistics,contentDetails,status", id });
    const it = (vs.data.items || [])[0];
    if (!it) return res.status(404).json({ ok: false, error: "영상을 찾을 수 없어요(ID 확인)" });
    const cur = { views: Number(it.statistics?.viewCount || 0), likes: Number(it.statistics?.likeCount || 0), comments: Number(it.statistics?.commentCount || 0) };

    // 이 영상의 시간별 스냅샷(타임스탬프 포함)
    const sheets = getSheetsClient();
    let snaps = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${SNAP_TAB}!A2:G` });
      snaps = (r.data.values || []).filter((x) => x[1] === id)
        .map((x) => ({ ts: new Date(x[0]).getTime(), views: Number(x[4] || 0) }))
        .filter((s) => s.ts).sort((a, b) => a.ts - b.ts);
    } catch (_) { /* 스냅샷 탭 없음 */ }

    // baseline = 시작시각 이하 마지막 스냅샷(없으면 시작 이상 첫 스냅샷)
    let baseline = null;
    if (startTs != null && snaps.length) {
      const before = snaps.filter((s) => s.ts <= startTs);
      baseline = before.length ? before[before.length - 1] : (snaps.find((s) => s.ts >= startTs) || null);
    }
    const nowTs = Date.now();
    const sinceViews = baseline ? Math.max(0, cur.views - baseline.views) : null;
    const elapsedH = (startTs != null) ? Math.max(0, (nowTs - startTs) / 3600000) : null;
    const perHour = (sinceViews != null && elapsedH > 0) ? Math.round(sinceViews / elapsedH) : null;

    // 시작 이후 시계열(baseline 대비 증가분) + 현재 시점
    let series = [];
    if (baseline) {
      series = snaps.filter((s) => s.ts >= baseline.ts).map((s) => ({ ts: new Date(s.ts).toISOString(), since: Math.max(0, s.views - baseline.views) }));
      const lastTs = series.length ? new Date(series[series.length - 1].ts).getTime() : 0;
      if (nowTs - lastTs > 60000) series.push({ ts: new Date(nowTs).toISOString(), since: Math.max(0, cur.views - baseline.views) });
    }

    res.json({
      ok: true, at: new Date(nowTs).toISOString(),
      video: { id, title: it.snippet.title, publishedAt: it.snippet.publishedAt, duration: isoDurToMMSS(it.contentDetails?.duration), privacy: it.status?.privacyStatus },
      current: cur,
      start: startTs != null ? new Date(startTs).toISOString() : null,
      baseline: baseline ? { at: new Date(baseline.ts).toISOString(), views: baseline.views } : null,
      sinceStart: { views: sinceViews, hours: elapsedH != null ? Number(elapsedH.toFixed(2)) : null, perHour },
      hasSnapshots: snaps.length > 0,
      series,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
//  채널 스냅샷 로봇 + 일일 실시간 (지연 없는 어제/오늘 조회수)
//   - 유튜브 Analytics는 최근 1~2일이 미확정이라 "어제 조회수"를 못 봄
//   - 채널 누적조회수(Data API)는 즉시 정확 → 1시간마다 기록 후 하루 경계 차감
// ===================================================================
const CHSNAP_TAB = process.env.CHSNAP_TAB || "채널스냅샷";
const DAILYFIX_TAB = process.env.DAILYFIX_TAB || "일일조회수보정"; // 사용자가 시트에 직접 입력하는 날짜별 조회수(최우선)

// ms/ISO → KST(UTC+9) 기준 "YYYY-MM-DD"
function kstDate(ts) {
  return new Date(new Date(ts).getTime() + 9 * 3600000).toISOString().slice(0, 10);
}
// 사용자 입력 날짜 정규화: "2026-06-16" / "26-06-16" 등 → "YYYY-MM-DD"
function normDate(s) {
  s = String(s || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{2}-\d{2}-\d{2}$/.test(s)) return "20" + s;
  const d = new Date(s);
  return isNaN(d) ? s : kstDate(d.getTime());
}

// 업로드 영상들의 현재 조회수 합 (채널 viewCount보다 빠르게 갱신 → 일일 실시간 기준값)
async function fetchUploadsViewSum() {
  if (!CHANNEL_ID || !YOUTUBE_API_KEY) return null;
  const ch = await (await fetch(
    `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${CHANNEL_ID}&key=${YOUTUBE_API_KEY}`)).json();
  const up = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!up) return null;
  // 10/26: 예전엔 최근 50편만 더해서, 새 영상이 올라오면 가장 오래된 영상이 합계에서 빠져 '오늘 조회수'가 0으로 떨어졌다.
  //  → 업로드 재생목록 전체를 페이지 넘겨 더한다(e). 예전 스냅샷과 이어 비교하려고 최근 50편 합계(views)도 같이 낸다.
  const ids = [];
  let token = "";
  for (let page = 0; page < 40; page++) {
    const pl = await (await fetch(
      `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${up}&key=${YOUTUBE_API_KEY}${token ? "&pageToken=" + token : ""}`)).json();
    (pl.items || []).forEach((it) => { const v = it.contentDetails && it.contentDetails.videoId; if (v) ids.push(v); });
    if (!pl.nextPageToken) break;
    token = pl.nextPageToken;
  }
  const recent = new Set(ids.slice(0, 50));
  let all = 0, recent50 = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const vs = await (await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${chunk.join(",")}&key=${YOUTUBE_API_KEY}`)).json();
    (vs.items || []).forEach((it) => { const n = Number(it.statistics?.viewCount || 0); all += n; if (recent.has(it.id)) recent50 += n; });
  }
  return { views: recent50, e: all };
}
// 스냅샷 두 점 사이 조회수: 둘 다 전체 합계(E열)가 있으면 그걸로, 아니면 예전 최근 50편 합계(D열)로
const snapDelta = (from, to) => (from && to)
  ? Math.max(0, (from.e != null && to.e != null) ? to.e - from.e : to.views - from.views) : null;
const snapRow = (x) => ({ ts: new Date(x[0]).getTime(), subs: Number(x[1] || 0), views: Number(x[3] || x[2] || 0),
  e: (x[4] != null && String(x[4]).trim() !== "") ? Number(x[4]) : null });

// 채널 누적 지표 1줄 기록 (구독자·채널누적·영상합계)
async function channelSnapshotJob() {
  if (!CHANNEL_ID || !YOUTUBE_API_KEY || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return false;
  const sheets = getSheetsClient();
  const ch = await (await fetch(
    `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${CHANNEL_ID}&key=${YOUTUBE_API_KEY}`)).json();
  const st = ch.items?.[0]?.statistics;
  if (!st) return false;
  let viewSum = null;
  try { viewSum = await fetchUploadsViewSum(); } catch (_) { /* 합계 실패시 빈칸 */ }
  await ensureTab(sheets, CHSNAP_TAB, ["타임스탬프", "구독자", "채널누적조회수", "영상합계조회수", "영상합계조회수(전체)"]);
  // 사용자 수동 보정 탭도 같이 준비(없으면 생성) — A:날짜 B:조회수
  await ensureTab(sheets, DAILYFIX_TAB, ["날짜(2026-06-16 또는 26-06-16)", "조회수(스튜디오 고급분석 값)"]);
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${CHSNAP_TAB}!A:E`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[new Date().toISOString(), Number(st.subscriberCount || 0), Number(st.viewCount || 0),
      viewSum == null ? "" : viewSum.views, viewSum == null ? "" : viewSum.e]] },
  });
  return true;
}

// 일일 실시간: 현재 누적 + 날짜별 조회수(오늘/어제는 스냅샷, 과거는 Analytics 백필)
app.get("/api/daily-live", async (req, res) => {
  try {
    if (!CHANNEL_ID || !YOUTUBE_API_KEY) return res.status(400).json({ ok: false, error: "CHANNEL_ID/API_KEY 누락" });
    // 1) 현재 누적 (즉시)
    const ch = await (await fetch(
      `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${CHANNEL_ID}&key=${YOUTUBE_API_KEY}`)).json();
    const st = ch.items?.[0]?.statistics || {};
    const nowSubs = Number(st.subscriberCount || 0);
    const displayTotal = Number(st.viewCount || 0);          // 표시용 채널 누적(유튜브가 느리게 갱신)
    let gainNow = null; try { gainNow = await fetchUploadsViewSum(); } catch (_) {}
    if (gainNow == null) gainNow = { views: displayTotal, e: null };   // 합계 실패시 채널 누적으로 폴백
    const nowTs = Date.now();
    const todayK = kstDate(nowTs), ydayK = kstDate(nowTs - 24 * 3600000);

    // 2) 채널 스냅샷 → KST 날짜별 "그날 첫 스냅샷"(0시 기준점)
    //    영상합계(D열, 즉시 갱신) 기준만 사용 — 채널 viewCount(C열)는 굼떠서 일일이 0으로 멈춤
    const sheets = getSheetsClient();
    let snaps = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CHSNAP_TAB}!A2:E` });
      // 기준값 = 영상합계(E열 전체 → D열 최근 50편) 우선, 없으면 채널누적(C열) 폴백 — 오늘 새벽 baseline 확보용
      snaps = (r.data.values || []).map(snapRow)
        .filter((s) => s.ts && s.views > 0).sort((a, b) => a.ts - b.ts);
    } catch (_) { /* 탭 없음 */ }
    const firstOfDay = {};
    for (const s of snaps) { const dk = kstDate(s.ts); if (!firstOfDay[dk]) firstOfDay[dk] = s; }

    // 스냅샷 기반 일별 조회수 = (다음날 첫 스냅샷 누적) - (그날 첫 스냅샷 누적), 오늘은 now까지
    const snapDaily = {};
    const dks = Object.keys(firstOfDay).sort();
    for (let i = 0; i < dks.length; i++) {
      const next = (i + 1 < dks.length) ? firstOfDay[dks[i + 1]] : gainNow;
      snapDaily[dks[i]] = snapDelta(firstOfDay[dks[i]], next) || 0;
    }

    // 3) Analytics 확정 일별 (백필) — 최근 30일
    const anaDaily = {};
    try {
      const ya = google.youtubeAnalytics({ version: "v2", auth: getOAuth() });
      const ar = await ya.reports.query({
        ids: "channel==MINE", startDate: ymd(daysAgo(30)), endDate: ymd(new Date()),
        dimensions: "day", metrics: "views,subscribersGained,subscribersLost", sort: "day",
      });
      (ar.data.rows || []).forEach((r) => { anaDaily[r[0]] = { views: Number(r[1] || 0), subsNet: Number(r[2] || 0) - Number(r[3] || 0) }; });
    } catch (_) { /* Analytics 실패해도 스냅샷만으로 동작 */ }

    // 3.5) 사용자 수동 보정 (시트 직접 입력) — 최우선. Analytics가 아직 안 준 6/16·17 등을 채움
    const manualFix = {};
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${DAILYFIX_TAB}!A2:B` });
      (r.data.values || []).forEach((x) => {
        const d = normDate(x[0]); const v = Number(String(x[1] || "").replace(/[^0-9.-]/g, ""));
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(v) && String(x[1] || "").trim() !== "") manualFix[d] = v;
      });
    } catch (_) { /* 탭 없음 */ }

    // 4) 병합 우선순위:
    //    - 오늘: 지연 없는 라이브 추정(스냅샷) — Analytics가 아직 없으니 어쩔 수 없음(잠정)
    //    - 과거일: 확정(Analytics) 최우선 → 수동보정 → 스냅샷 추정(확정 전 잠정)
    //    ※ 스냅샷 추정치는 '공개 viewCount 합계 차분'이라 실제(Analytics) 조회수보다 몇 배 부풀 수 있음
    //      (특히 숏폼 카운트 배치 갱신). 그래서 확정되면 무조건 Analytics 값으로 대체한다.
    const dates = [...new Set([...Object.keys(anaDaily), ...Object.keys(snapDaily), ...Object.keys(manualFix)])].sort();
    const days = dates.map((d) => {
      const hasSnap = snapDaily[d] != null, hasAna = anaDaily[d] != null, hasFix = manualFix[d] != null;
      let views, source;
      if (d === todayK && hasSnap) { views = snapDaily[d]; source = "snapshot"; }   // 오늘: 라이브 추정(잠정)
      else if (hasAna) { views = anaDaily[d].views; source = "analytics"; }          // 과거일: 확정값(스튜디오와 동일)
      else if (hasFix) { views = manualFix[d]; source = "manual"; }                  // 확정 전 수동 보정값
      else if (hasSnap) { views = snapDaily[d]; source = "snapshot"; }               // 그래도 없으면 스냅샷 추정(잠정)
      else { views = 0; source = "none"; }
      return { date: d, views, source };
    });

    const todayStart = firstOfDay[todayK];
    // 오늘 = 라이브(영상합계 - 새벽 baseline). 수동값은 baseline 스냅샷이 아예 없을 때만 폴백
    const todayViews = todayStart ? snapDelta(todayStart, gainNow) : (manualFix[todayK] != null ? manualFix[todayK] : null);
    const todaySubs = todayStart ? (nowSubs - todayStart.subs) : (anaDaily[todayK] ? anaDaily[todayK].subsNet : null);
    // 어제: 확정(Analytics) 최우선 → 수동보정 → 스냅샷 추정. (스냅샷 추정은 부풀 수 있어 확정값을 먼저 씀)
    const yesterdayViews = (anaDaily[ydayK] != null) ? anaDaily[ydayK].views
      : (manualFix[ydayK] != null) ? manualFix[ydayK]
      : (snapDaily[ydayK] != null) ? snapDaily[ydayK]
      : null;

    res.json({
      ok: true, at: new Date(nowTs).toISOString(),
      now: { subs: nowSubs, totalViews: displayTotal },
      today: { views: todayViews, subs: todaySubs },
      yesterday: { views: yesterdayViews },
      hasSnapshots: snaps.length > 0,
      days,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
//  오늘(진행 중) 시간대별 실시간 — 오전/점심/오후 흐름 + 어제 같은시각 대비 페이스
//   - 채널스냅샷(1시간마다 영상합계) 을 오늘 새벽 baseline 대비 차분 → 시간대별 누적곡선
//   - 어제 같은 시각까지의 누적과 비교해 "지금 페이스가 어제보다 빠른지" 판단
//   - 최근 영상은 시간별스냅샷에서 오늘 증가분을 뽑아 개별 반응 표시
// ===================================================================
// KST 기준 그날 0시부터 흐른 시간(시 단위, 소수)
function kstHourOfDay(ts) {
  const k = new Date(ts + 9 * 3600000);
  return k.getUTCHours() + k.getUTCMinutes() / 60;
}
// 오늘 진행중 실시간 지표 계산(엔드포인트 + 실시간 AI 공용)
async function gatherTodayLive() {
    const sheets = getSheetsClient();
    const nowTs = Date.now();
    const todayK = kstDate(nowTs), ydayK = kstDate(nowTs - 24 * 3600000);
    const nowHour = kstHourOfDay(nowTs);

    // 현재 영상합계(즉시 갱신) — 오늘 지금까지 조회수 계산의 종점
    let gainNow = null; try { gainNow = await fetchUploadsViewSum(); } catch (_) {}

    // 채널스냅샷 읽기(영상합계 D열 우선)
    let snaps = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CHSNAP_TAB}!A2:E` });
      snaps = (r.data.values || []).map(snapRow)
        .filter((s) => s.ts && s.views > 0).sort((a, b) => a.ts - b.ts);
    } catch (_) { /* 탭 없음 */ }

    const daySnaps = (dk) => snaps.filter((s) => kstDate(s.ts) === dk);
    const todaySnaps = daySnaps(todayK), ydaySnaps = daySnaps(ydayK);
    const todayBase = todaySnaps.length ? todaySnaps[0] : null;   // 오늘 새벽 baseline (스냅샷 한 줄)
    const ydayBase = ydaySnaps.length ? ydaySnaps[0] : null;      // 어제 새벽 baseline

    // 오늘 시간대별 누적 조회수(baseline 대비) — 그래프용
    const series = [];
    if (todayBase != null) {
      for (const s of todaySnaps) series.push({ h: Number(kstHourOfDay(s.ts).toFixed(2)), cum: snapDelta(todayBase, s) });
      if (gainNow != null) {
        const last = series[series.length - 1];
        const nowPoint = { h: Number(nowHour.toFixed(2)), cum: snapDelta(todayBase, gainNow) };
        if (!last || nowPoint.h - last.h > 0.05 || nowPoint.cum !== last.cum) series.push(nowPoint);
      }
    }
    const todaySoFar = (gainNow != null && todayBase != null) ? snapDelta(todayBase, gainNow) : (series.length ? series[series.length - 1].cum : null);

    // 어제 같은 시각(현재 시각 이하)까지의 누적 — 페이스 비교 기준
    let ydaySameTime = null;
    if (ydayBase != null && ydaySnaps.length) {
      const upto = ydaySnaps.filter((s) => kstHourOfDay(s.ts) <= nowHour);
      const ref = upto.length ? upto[upto.length - 1] : ydaySnaps[ydaySnaps.length - 1];
      ydaySameTime = snapDelta(ydayBase, ref);
    }
    // 어제 하루 최종(= 오늘 첫 스냅샷 - 어제 첫 스냅샷) — 진행률 표시용
    const ydayFull = (ydayBase != null && todaySnaps.length) ? snapDelta(ydayBase, todaySnaps[0])
      : (ydayBase != null && ydaySnaps.length ? snapDelta(ydayBase, ydaySnaps[ydaySnaps.length - 1]) : null);

    // 페이스: 오늘 지금까지 vs 어제 같은 시각
    let pacePct = null;
    if (todaySoFar != null && ydaySameTime != null && ydaySameTime > 0) pacePct = Math.round((todaySoFar - ydaySameTime) / ydaySameTime * 100);

    // 최근 영상 오늘 반응 (시간별스냅샷: 영상별 오늘 마지막-오늘 baseline)
    let recentToday = [];
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${SNAP_TAB}!A2:G` });
      const byVid = {};
      (r.data.values || []).forEach((x) => {
        const id = String(x[1] || "").trim(); if (!id) return;
        const ts = new Date(x[0]).getTime(); if (!ts) return;
        (byVid[id] = byVid[id] || []).push({ ts, title: x[2] || "", views: Number(x[4] || 0) });
      });
      Object.keys(byVid).forEach((id) => {
        const arr = byVid[id].sort((a, b) => a.ts - b.ts);
        const today = arr.filter((s) => kstDate(s.ts) === todayK);
        if (today.length >= 1) {
          // baseline = 오늘 이전 마지막 스냅샷(없으면 오늘 첫 스냅샷)
          const before = arr.filter((s) => s.ts < today[0].ts);
          const base = before.length ? before[before.length - 1].views : today[0].views;
          const latest = today[today.length - 1].views;
          const delta = Math.max(0, latest - base);
          recentToday.push({ id, title: today[today.length - 1].title || arr[0].title, todayViews: delta, total: latest });
        }
      });
      recentToday.sort((a, b) => b.todayViews - a.todayViews);
      recentToday = recentToday.slice(0, 6);
    } catch (_) { /* 스냅샷 없음 */ }

    return {
      at: new Date(nowTs).toISOString(), todayK, nowHour: Number(nowHour.toFixed(2)),
      hasBaseline: todayBase != null,
      today: { soFar: todaySoFar, series },
      yesterday: { sameTime: ydaySameTime, full: ydayFull },
      pacePct,
      recentToday,
    };
}
app.get("/api/today-live", async (req, res) => {
  try {
    if (!CHANNEL_ID || !YOUTUBE_API_KEY) return res.status(400).json({ ok: false, error: "CHANNEL_ID/API_KEY 누락" });
    res.json({ ok: true, ...(await gatherTodayLive()) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 콘텐츠별 일일 성과 빌더 (일일 그래프 툴팁 + 게시물 탭 공용)
//  - 일자별 "TOP 콘텐츠" 리포트(dimensions=video, 하루 범위) → 삭제/비공개 영상·게시물까지 잡힘. 10분 캐시.
let dbvCache = { at: 0, data: null };
async function buildDailyByVideo() {
  if (dbvCache.data && Date.now() - dbvCache.at < 10 * 60 * 1000) return dbvCache.data;
  const ya = google.youtubeAnalytics({ version: "v2", auth: getOAuth() });
  const byDay = {};
  const allIds = new Set();
  for (let i = 30; i >= 0; i--) {
    const day = ymd(daysAgo(i));
    let rows = null;
    try {
      const r = await ya.reports.query({
        ids: "channel==MINE", startDate: day, endDate: day,
        dimensions: "video", metrics: "views,likes,comments", sort: "-views", maxResults: 20,
      });
      rows = (r.data.rows || []).map((x) => ({ id: x[0], views: Number(x[1] || 0), likes: Number(x[2] || 0), comments: Number(x[3] || 0) }));
    } catch (_) {
      try { // 일부 조합 미지원 시 조회수만 폴백
        const r = await ya.reports.query({
          ids: "channel==MINE", startDate: day, endDate: day,
          dimensions: "video", metrics: "views", sort: "-views", maxResults: 20,
        });
        rows = (r.data.rows || []).map((x) => ({ id: x[0], views: Number(x[1] || 0), likes: 0, comments: 0 }));
      } catch (_) { /* 하루 실패는 스킵 */ }
    }
    if (rows) {
      const f = rows.filter((v) => v.views > 0);
      if (f.length) { byDay[day] = f; f.forEach((v) => allIds.add(v.id)); }
    }
  }
  // 제목 매핑 — OAuth 사용(본인 비공개 영상도 제목 조회됨).
  // videos.list에 안 잡히는 ID = 영상이 아닌 콘텐츠(커뮤니티 게시물 등) → isPost로 분리
  const yt = google.youtube({ version: "v3", auth: getOAuth() });
  const titles = {};
  const ids = [...allIds];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const vr = await yt.videos.list({ part: "snippet", id: chunk.join(",") });
      (vr.data.items || []).forEach((it) => { titles[it.id] = it.snippet.title; });
    } catch (_) {}
  }
  Object.keys(byDay).forEach((day) => {
    byDay[day].forEach((v) => {
      if (titles[v.id]) { v.title = titles[v.id]; v.isPost = false; }
      else { v.title = postTitleCache[v.id] || "게시물"; v.isPost = true; }   // 게시물 실제 제목(캐시에 있으면)
    });
  });
  const out = { ok: true, byDay };
  dbvCache = { at: Date.now(), data: out };
  return out;
}
app.get("/api/daily-by-video", async (req, res) => {
  try { res.json(await buildDailyByVideo()); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── 게시물 일별 조회수 영구 적재 ────────────────────────────────
//  YouTube Analytics는 최근 30일만 조회되므로, 매일 시트에 쌓아 "최초 업로드일 이후 전체 누적"을 만든다.
const POSTDAY_TAB = process.env.POSTDAY_TAB || "게시물일별";

// ── 게시물 실제 제목 ─────────────────────────────────────────
//  Data API videos.list는 게시물을 못 돌려주지만, 공개 oEmbed는 게시물 본문을 title로 준다.
//  본문 첫 줄들에서 "26. 09. 07 Options Trend" 날짜와 헤드라인(🔎 오늘의 종목 · …)을 뽑아 제목으로 쓴다.
//  한 번 가져온 건 시트 '게시물제목' 탭에 저장 → 재시작해도 다시 안 긁음.
const POSTTITLE_TAB = process.env.POSTTITLE_TAB || "게시물제목";
const postTitleCache = {};        // id → title
let postTitleLoaded = false;
async function loadPostTitles() {
  if (postTitleLoaded) return; postTitleLoaded = true;
  if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  try {
    const sheets = getSheetsClient();
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${POSTTITLE_TAB}!A2:B` });
    (r.data.values || []).forEach((x) => { if (x[0] && x[1]) postTitleCache[x[0]] = x[1]; });
  } catch (_) {}
}
function parsePostTitle(raw) {
  const lines = String(raw || "").replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return "";
  // 날짜 줄: "26. 09. 07 Options Trend" / "26.07.08 Options Trend" → "26.09.07 Options Trend"
  let date = "", head = "";
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const m = ln.match(/^(\d{2})\.\s*(\d{2})\.\s*(\d{2})\s*(Options\s*Trend)?/i);
    if (m && !date) { date = `${m[1]}.${m[2]}.${m[3]}`; continue; }
    if (!head) {
      head = ln;   // 날짜가 아닌 첫 줄 = 헤드라인
      // "1️⃣ 오늘의 지수" 같은 섹션 라벨이면 다음 줄(본문 첫 문장)을 이어 붙임
      if (/^\d️?⃣/.test(ln) && lines[i + 1]) head = ln + " · " + lines[i + 1];
    }
  }
  if (!head && lines.length > 1) head = lines[1];
  head = head.replace(/\s+/g, " ").slice(0, 48);
  return (date ? `${date} ` : "") + (head || lines[0].slice(0, 40));
}
async function fetchPostTitle(id) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(id)}&format=json`);
    if (!r.ok) return "";
    const j = await r.json();
    return parsePostTitle(j.title);
  } catch (_) { return ""; }
}
// 없는 것만 가져와서 캐시+시트에 추가. 5개씩 병렬
async function ensurePostTitles(ids) {
  await loadPostTitles();
  const need = ids.filter((id) => !postTitleCache[id]);
  const added = [];
  for (let i = 0; i < need.length; i += 5) {
    const chunk = need.slice(i, i + 5);
    const got = await Promise.all(chunk.map(fetchPostTitle));
    chunk.forEach((id, k) => { if (got[k]) { postTitleCache[id] = got[k]; added.push([id, got[k]]); } });
  }
  if (added.length && GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
    try {
      const sheets = getSheetsClient();
      await ensureTab(sheets, POSTTITLE_TAB, ["게시물ID", "제목"]);
      await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `${POSTTITLE_TAB}!A:B`, valueInputOption: "RAW", requestBody: { values: added } });
    } catch (e) { console.log("postTitle save err:", e.message); }
  }
}

async function readPostDailySheet() {
  if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return {};
  try {
    const sheets = getSheetsClient();
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${POSTDAY_TAB}!A2:E` });
    const out = {};
    (r.data.values || []).forEach((x) => {
      const date = String(x[0] || "").trim(), id = String(x[1] || "").trim();
      if (!date || !id) return;
      (out[date] = out[date] || {})[id] = { views: Number(x[2] || 0), likes: Number(x[3] || 0), comments: Number(x[4] || 0) };
    });
    return out;
  } catch (_) { return {}; }   // 탭 없으면 빈 이력
}

// 최근 30일치를 시트에 upsert(같은 날짜+게시물이면 갱신, 없으면 추가)
async function savePostDaily() {
  if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return 0;
  try {
    const d = await buildDailyByVideo();
    const sheets = getSheetsClient();
    await ensureTab(sheets, POSTDAY_TAB, ["날짜", "게시물ID", "조회수", "좋아요", "댓글"]);
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${POSTDAY_TAB}!A2:E` });
    const rows = r.data.values || [];
    const rowOf = {};
    rows.forEach((x, i) => { rowOf[`${String(x[0] || "").trim()}|${String(x[1] || "").trim()}`] = i + 2; });

    const updates = [], appends = [];
    Object.keys(d.byDay).forEach((day) => {
      d.byDay[day].filter((v) => v.isPost).forEach((v) => {
        const key = `${day}|${v.id}`;
        const vals = [day, v.id, v.views, v.likes || 0, v.comments || 0];
        const at = rowOf[key];
        if (at) {
          const cur = rows[at - 2] || [];
          if (Number(cur[2] || 0) !== v.views || Number(cur[3] || 0) !== (v.likes || 0) || Number(cur[4] || 0) !== (v.comments || 0)) {
            updates.push({ range: `${POSTDAY_TAB}!A${at}:E${at}`, values: [vals] });
          }
        } else appends.push(vals);
      });
    });
    if (updates.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: "USER_ENTERED", data: updates } });
    if (appends.length) await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `${POSTDAY_TAB}!A:E`, valueInputOption: "USER_ENTERED", requestBody: { values: appends } });
    console.log(`📝 게시물 일별 적재: 갱신 ${updates.length} / 추가 ${appends.length}`);
    return updates.length + appends.length;
  } catch (e) { console.log("savePostDaily err:", e.message); return 0; }
}
setInterval(() => savePostDaily().catch(() => {}), 6 * 60 * 60 * 1000);   // 6시간마다
setTimeout(() => savePostDaily().catch(() => {}), 90 * 1000);            // 시작 후 1회

// 게시물 성과 (게시물 탭용) — 게시물별 조회수·좋아요·댓글 + 일자별 추이 (업로드 이후 전체 누적)
app.get("/api/posts", async (req, res) => {
  try {
    const d = await buildDailyByVideo();
    const hist = await readPostDailySheet();
    // 시트 이력(과거 전체) + API(최근 30일) 병합 — 같은 날짜는 API 최신값 우선
    const merged = {};
    Object.keys(hist).forEach((day) => { merged[day] = { ...hist[day] }; });
    Object.keys(d.byDay).forEach((day) => {
      d.byDay[day].filter((v) => v.isPost).forEach((v) => {
        (merged[day] = merged[day] || {})[v.id] = { views: v.views, likes: v.likes || 0, comments: v.comments || 0 };
      });
    });

    const map = {};
    Object.keys(merged).sort().forEach((day) => {
      Object.keys(merged[day]).forEach((id) => {
        const m = merged[day][id];
        if (!map[id]) map[id] = { id, views: 0, likes: 0, comments: 0, days: [] };
        map[id].views += m.views; map[id].likes += m.likes; map[id].comments += m.comments;
        map[id].days.push({ date: day, views: m.views, likes: m.likes, comments: m.comments });
      });
    });
    // 실제 제목(oEmbed). 못 가져온 것(삭제 등)만 첫 조회일 기준 임시 제목
    await ensurePostTitles(Object.keys(map));
    const posts = Object.values(map)
      .map((p) => {
        const firstSeen = p.days[0]?.date || null, lastSeen = p.days[p.days.length - 1]?.date || null;
        const title = postTitleCache[p.id] || (firstSeen ? `${firstSeen.slice(2).replace(/-/g, ".")} 게시물 (제목 미확인)` : "게시물");
        return { ...p, firstSeen, lastSeen, title };
      })
      .sort((a, b) => b.views - a.views);
    const allDates = Object.keys(merged).sort();
    res.json({ ok: true, range: allDates.length, since: allDates[0] || null, posts });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===================================================================
//  👁 노출수·CTR 자동 수집 (YouTube Reporting API · channel_reach_basic_a1)
//   10/26 사용자: "노출수랑 CTR은 자동 입력되게"
//   - Analytics API에는 썸네일 노출수·CTR이 없고, Reporting API의 '도달' 리포트에만 있다(영상×날짜)
//   - 처음 한 번 리포트 작업(job)을 만들면 구글이 매일 CSV를 만들어 둔다(첫 파일은 하루~이틀 뒤)
//   - 6시간마다 새 CSV를 받아 '노출CTR_일별' 탭에 쌓고, 영상별 F·G열과 일별 I·J열에 합계를 채운다
//   - 숏폼은 쇼츠 피드 노출이 '썸네일 노출'로 잡히지 않아 대부분 비어 있을 수 있다
// ===================================================================
const REACH_TAB = process.env.REACH_TAB || "노출CTR_일별";
const REACH_DONE_TAB = process.env.REACH_DONE_TAB || "노출CTR_받은파일";
let reachState = { at: null, jobId: null, reports: 0, newReports: 0, lastDate: null, error: null };
async function reachJob() {
  if (!OAUTH_REFRESH_TOKEN || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  const auth = getOAuth();
  const yr = google.youtubereporting({ version: "v1", auth });
  try {
    const jl = await yr.jobs.list({});
    let job = (jl.data.jobs || []).find((j) => j.reportTypeId === "channel_reach_basic_a1");
    if (!job) job = (await yr.jobs.create({ requestBody: { reportTypeId: "channel_reach_basic_a1", name: "dashboard-reach" } })).data;
    reachState.jobId = job.id;
    let reports = [], token;
    do {
      const r = await yr.jobs.reports.list({ jobId: job.id, pageToken: token, pageSize: 100 });
      reports = reports.concat(r.data.reports || []); token = r.data.nextPageToken;
    } while (token);
    reachState.reports = reports.length;
    const sheets = getSheetsClient();
    await ensureTab(sheets, REACH_TAB, ["날짜", "영상ID", "노출수", "CTR(%)", "리포트생성"]);
    await ensureTab(sheets, REACH_DONE_TAB, ["리포트ID", "받은시각", "줄 수"]);
    const done = new Set(((await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${REACH_DONE_TAB}!A2:A` })).data.values || []).map((x) => x[0]));
    const todo = reports.filter((r) => !done.has(r.id)).sort((a, b) => String(a.startTime).localeCompare(String(b.startTime))).slice(0, 40);
    const { token: at } = await auth.getAccessToken();
    let added = 0;
    for (const rep of todo) {
      const csv = await (await fetch(rep.downloadUrl, { headers: { Authorization: "Bearer " + at } })).text();
      const lines = csv.trim().split(/\r?\n/); const head = (lines.shift() || "").split(",");
      const iD = head.indexOf("date"), iV = head.indexOf("video_id"), iI = head.indexOf("video_thumbnail_impressions"), iC = head.indexOf("video_thumbnail_impressions_ctr");
      if (iD < 0 || iV < 0 || iI < 0) throw new Error("리포트 형식이 예상과 달라요: " + head.join(","));
      const rows = lines.map((l) => l.split(",")).filter((c) => c[iV]).map((c) => {
        const d = c[iD]; const ctr = Number(c[iC] || 0);
        return [`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, c[iV], Number(c[iI] || 0), Math.round((ctr <= 1 ? ctr * 100 : ctr) * 100) / 100, rep.createTime || ""];
      }).filter((r) => r[2] > 0);
      if (rows.length) await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `${REACH_TAB}!A:E`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS", requestBody: { values: rows } });
      await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `${REACH_DONE_TAB}!A:C`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS", requestBody: { values: [[rep.id, new Date().toISOString(), rows.length]] } });
      added++;
    }
    reachState.newReports = added;
    if (added) await reachWriteBack(sheets);
    reachState.error = null;
  } catch (e) {
    const m = e && (e.errors?.[0]?.message || e.message) || String(e);
    reachState.error = /has not been used|is disabled|accessNotConfigured/i.test(m)
      ? "구글 클라우드에서 'YouTube Reporting API'가 꺼져 있어요. 콘솔 → API 및 서비스 → 라이브러리에서 'YouTube Reporting API'를 사용 설정해 주세요."
      : /insufficient|scope|permission/i.test(m) ? "로그인 권한(yt-analytics.readonly)이 부족해요: " + m : m;
    console.log("reach err:", m);
  } finally { reachState.at = new Date().toISOString(); }
}
// 쌓인 일별 노출수·CTR → 영상별(F노출수 G CTR, 누적) · 일별(I노출수 J CTR, 채널 합계)
async function reachWriteBack(sheets) {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${REACH_TAB}!A2:E` });
  const last = {};   // 같은 날·영상이 다시 생성된 리포트로 또 오면 나중 것만
  (r.data.values || []).forEach((x) => { const k = x[0] + "|" + x[1]; if (!last[k] || String(x[4] || "") >= String(last[k][4] || "")) last[k] = x; });
  const byVid = {}, byDay = {};
  Object.values(last).forEach((x) => {
    const imp = Number(x[2] || 0), ctr = Number(x[3] || 0); if (!imp) return;
    (byVid[x[1]] = byVid[x[1]] || { imp: 0, clk: 0 }); byVid[x[1]].imp += imp; byVid[x[1]].clk += imp * ctr / 100;
    (byDay[x[0]] = byDay[x[0]] || { imp: 0, clk: 0 }); byDay[x[0]].imp += imp; byDay[x[0]].clk += imp * ctr / 100;
  });
  reachState.lastDate = Object.keys(byDay).sort().pop() || null;
  const data = [];
  const vm = (await readColumn(sheets, VIDEO_TAB, "A", VIDEO_FIRST_ROW)).map;
  // 영상별 '누적' 노출수는 리포트가 시작된 날 이후에 올라온 영상만 쓴다(그 전 영상은 앞부분이 빠진 반쪽 합계라서 — 손으로 넣은 값을 지키기 위해)
  const firstDay = Object.keys(byDay).sort()[0] || "9999";
  const pubOf = {}; try { (await readForDashboard(sheets)).videos.forEach((v) => { if (v[0] && v[22]) pubOf[v[0]] = kstDate(Date.parse(v[22])); }); } catch (_) {}
  Object.entries(byVid).forEach(([id, a]) => { const row = vm[id]; if (row && pubOf[id] && pubOf[id] >= firstDay) data.push({ range: `${VIDEO_TAB}!F${row}:G${row}`, values: [[a.imp, (a.clk / a.imp * 100).toFixed(1) + "%"]] }); });
  const dm = (await readColumn(sheets, DAILY_TAB, "B", DAILY_FIRST_ROW)).map;
  Object.entries(byDay).forEach(([d, a]) => { const row = dm[d.slice(2)]; if (row) data.push({ range: `${DAILY_TAB}!I${row}:J${row}`, values: [[a.imp, (a.clk / a.imp * 100).toFixed(1) + "%"]] }); });
  for (let i = 0; i < data.length; i += 400)
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: "USER_ENTERED", data: data.slice(i, i + 400) } });
  return data.length;
}
app.get("/api/reach-status", (req, res) => res.json({ ok: true, ...reachState }));
// 6시간마다. 단 실패(예: API를 아직 안 켬) 상태면 30분마다 다시 시도해서, 켜는 즉시 수집이 시작되게
let reachLastOk = 0;
setInterval(() => { if (reachState.error || Date.now() - reachLastOk > 6 * 3600e3) reachJob().then(() => { if (!reachState.error) reachLastOk = Date.now(); }).catch(() => {}); }, 30 * 60 * 1000);
setTimeout(() => reachJob().then(() => { if (!reachState.error) reachLastOk = Date.now(); }).catch(() => {}), 45 * 1000);

// ===================================================================
//  📏 우리 채널 기준 (bench.js) — 15분 캐시
// ===================================================================
const { computeBench } = require("./bench");
let benchCache = { at: 0, data: null };
async function getBench(force) {
  if (!force && benchCache.data && Date.now() - benchCache.at < 15 * 60 * 1000) return benchCache.data;
  const sheets = getSheetsClient();
  const { videos } = await readForDashboard(sheets);
  let snaps = [];
  try { const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${SNAP_TAB}!A2:E` }); snaps = r.data.values || []; } catch (_) {}
  let acts = [];
  try { const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A2:D` }); acts = r.data.values || []; } catch (_) {}
  const data = computeBench(videos, snaps, Date.now(), acts);
  benchCache = { at: Date.now(), data };
  return data;
}
// 📡 이슈 레이더 (issues.js) — DART 공시 + 뉴스 RSS
require("./issues")({ app, getSheetsClient, ensureTab, SHEET_ID });
// 📸 인스타그램 (ig.js)
require("./ig")({ app, getSheetsClient, ensureTab, SHEET_ID,
  // 직접 입력 저장 권한: 캘린더와 같은 방식(처음 한 번 비밀번호 → 30일 쿠키)
  canWrite: (req, res, pw) => { if (pw) { if (!checkPw(pw)) return false; calTokSet(req, res); return true; } return calTokOk(req); } });
// 🪑 셋이서 회의실 중계 (room.js) — 클로드·메타 뮤즈가 같이 의논하는 회의실. 여기서 문제가 나도 대시보드는 그대로 켜진다
//   12/23 사용자: 회의에서 정한 것을 대시보드에 바로 반영 → 회의실 화면이 캘린더·조치이력에 '추가'할 수 있다.
//   추가만 되고 기존 항목은 고치거나 지우지 못한다. 되돌리기는 회의실이 넣은 것만. 뮤즈용 주소로는 이 기능을 쓸 수 없다
let dashQueue = Promise.resolve();
const dashTurn = (fn) => { const p = dashQueue.then(fn); dashQueue = p.catch(() => {}); return p; };   // 시트 쓰기는 한 번에 하나씩
const actionRows = async (sheets) => (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${ACTION_TAB}!A2:D` })).data.values || [];
const sameAction = (r, x) => !!(r[0] || "").trim() && normDate(r[0]) === x.date && (r[1] || "").trim() === x.videoId && (r[2] || "").trim() === x.kind && (r[3] || "").trim() === x.note;
const dash = {
  read: async () => {
    const out = { today: kstDate(Date.now()), brief: "", calendar: [], videos: [] };
    try { const b = await getBench(false); out.brief = briefText(b); out.videos = b.recent.slice(0, 30).map((v) => ({ id: v.id, date: v.kdate, title: v.title.split("#")[0].trim().slice(0, 80) })); } catch (_) {}
    const from = kstDate(Date.now() - 3 * 86400000), to = kstDate(Date.now() + 30 * 86400000);
    out.calendar = ((await calRead(getSheetsClient())) || []).filter((x) => x.id && x.kind !== "ytmeta" && x.date >= from && x.date <= to && x.status !== "보관")
      .sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : 1)).slice(0, 80)
      .map((x) => ({ date: x.date, time: x.time, who: x.kind === "event" ? "일정" : x.account, format: x.format, title: x.title.slice(0, 100), status: x.status }));
    return out;
  },
  add: (x) => dashTurn(async () => {
    const sheets = getSheetsClient();
    if (x.type === "action") {
      if ((await actionRows(sheets)).some((r) => sameAction(r, x))) return "already";
      await addActionRow(sheets, x); benchCache.at = 0; return "added";
    }
    const rows = await calRead(sheets);   // 읽기에 실패했을 때 시드로 덮어쓰지 않도록 calRows를 쓰지 않는다
    if (!rows || !rows.some((r) => r.id)) throw new Error("캘린더를 읽지 못해 넣지 않았습니다. 잠시 뒤에 다시 해 주세요.");
    if (rows.some((r) => r.id === x.id)) return "already";
    await calPut(sheets, rows, { id: x.id, kind: x.type, account: x.account, format: x.format, date: x.date, time: x.time, title: x.title, status: x.status, topic: x.topic, memo: x.memo, color: "", title_type: "" });
    return "added";
  }),
  undo: (x) => dashTurn(async () => {
    const sheets = getSheetsClient();
    if (x.type === "action") {
      const rows = await actionRows(sheets); let i = -1; rows.forEach((r, k) => { if (sameAction(r, x)) i = k; });
      if (i < 0) return "gone";
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: "sheets.properties" });
      const prop = (meta.data.sheets || []).map((t) => t.properties).find((t) => t.title === ACTION_TAB);
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ deleteDimension: { range: { sheetId: prop.sheetId, dimension: "ROWS", startIndex: i + 1, endIndex: i + 2 } } }] } });
      benchCache.at = 0; return "removed";
    }
    const i = ((await calRead(sheets)) || []).findIndex((r) => r.id === x.id);
    if (i < 0) return "gone";
    await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${CAL_TAB}!A${i + 2}:M${i + 2}` });
    return "removed";
  }),
};
try { require("./room")({ app, checkPw, dash }); } catch (e) { console.log("회의실 중계 꺼짐:", e.message); }

// 🤝 다른 클로드 작업(영상 기획·제목·대본)이 읽어 가는 요약 — 사람이 읽을 수 있는 텍스트
//   10/26 사용자: "코워크 프로젝트가 대시보드 분석 결과를 보고 앞으로 만드는 영상에 반영하면 좋겠다"
function briefText(b) {
  const L = [];
  L.push(`# 유진투자선물 유튜브 채널 — 우리 채널 기준 요약 (${kstDate(Date.now())})`, "");
  L.push("판정 기준은 유명 채널이 아니라 '우리 영상들의 중간값'이다. 시리즈마다 기준이 다르다.", "");
  L.push("## 시리즈별 기준값 (업로드 24시간 조회수 중간값 / 보통 범위 · 다 자란 조회수 중간값)");
  b.groups.forEach((g) => L.push(`- ${g.name} (${g.n}편): 24시간 ${g.v24 ? `${g.v24.med}회 (${g.v24.p25}~${g.v24.p75})` : "-"} · 다 자란 ${g.views ? g.views.med + "회" : "-"}`));
  L.push("", "## 흐름 경보");
  (b.alerts || []).length ? b.alerts.forEach((a) => { L.push(`- ${a.title} — ${a.detail}`); (a.diffs || []).forEach((d) => L.push(`  - ${d}`)); }) : L.push("- 없음");
  L.push("", "## 바꾼 것의 효과 (조치 전후, 24시간 조회수 중간값)");
  (b.actionEffects || []).length ? b.actionEffects.forEach((e) => L.push(e.thin ? `- ${e.date} ${e.kind} (${e.target}): ${e.note} — 판단 보류: ${e.reason}`
    : e.perVideo ? `- ${e.date} ${e.kind} (${e.target}): ${e.note} — 바꾸기 전 ${e.W}시간 +${e.before}회 → 바꾼 뒤 ${e.W}시간 +${e.after}회 (${e.own}배, 다른 영상 보통 ${e.typ ?? "-"}배 → ${e.change}%)`
    : `- ${e.date} ${e.kind} (${e.target}, ${e.metric}${e.until ? `, 다음 조치 ${e.until} 전까지` : ""}): ${e.note} — 전 ${e.preN}편 ${e.preMed}회 → 후 ${e.postN}편 ${e.postMed}회 (${e.change}%), 직후 3편 ${e.first3Med}회 → 구간 마지막 ${e.lastN}편 ${e.lastMed}회 · 바꾼 뒤 제목 형태 ${e.postHooks}`)) : L.push("- 없음");
  L.push("", "## 데이터가 말하는 차이");
  b.findings.forEach((x) => L.push(`- ${x.hi}이 ${x.lo}보다 ${x.ratio}배 (${x.ctx}: ${x.hiMed} vs ${x.loMed}, ${x.nHi}편·${x.nLo}편)`));
  L.push("", "## 이번 주 해볼 것");
  b.tryNext.forEach((t, i) => L.push(`${i + 1}. ${t.what} — 근거: ${t.why} — 판단: ${t.measure}`));
  L.push("", "## 최근 2주 영상 (업로드 · 시리즈 · 제목 형태 · 24시간 조회수 · 우리 기준 위치)");
  b.recent.forEach((v) => L.push(`- ${v.kdate} ${v.hour}시 · ${v.series} · ${v.hook} · ${v.v24 ?? (v.pace ? v.pace.h + "시간째 " + v.pace.v : "-")}회 · ${v.grade24 || (v.pace && v.pace.grade) || "-"} · "${v.title.split("#")[0].trim()}"`));
  L.push("", "## 운영 원칙 (운영자 결정)", "- 롱폼은 교육 영상이라 오프닝·훅은 바꾸지 않는다.", "- 수익률·배수·수익금액 숫자는 제목·썸네일·카피에 쓰지 않는다(준법).",
    "- 제목 형태 분류: '?·~까'=질문형, '왜·이유'=이유형, '~는데·~지만·~에도'=반전형, 나머지=뉴스 요약형.");
  if (aiCache.text) L.push("", `## 최근 AI 리포트 (${aiCache.date})`, aiCache.text);
  return L.join("\n");
}
app.get("/api/brief", async (req, res) => {
  try {
    const b = await getBench(false);
    res.type("text/plain; charset=utf-8").send(briefText(b));
  } catch (e) { res.status(500).type("text/plain").send("오류: " + e.message); }
});

app.get("/api/benchmarks", async (req, res) => {
  try {
    if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return res.json({ ok: false, error: "시트 연결 정보가 없습니다." });
    const fresh = req.query.fresh && Date.now() - benchCache.at > 2 * 60 * 1000;   // 새로고침은 2분에 한 번까지
    res.json({ ok: true, ...(await getBench(!!fresh)) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ===================================================================
//  인사이트 (규칙 엔진 + Claude AI 리포트) & 자동 동기화 스케줄러
// ===================================================================
const AILOG_TAB = process.env.AILOG_TAB || "분석로그";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
let aiCache = { date: null, text: null };
let ruleCache = { at: 0, data: null };

// 인사이트용 데이터 수집 (byDay 재활용 + 업로드 목록 + 구독자)
async function gatherStats() {
  const dbv = await buildDailyByVideo();
  const days = Object.keys(dbv.byDay).sort();
  const daily = days.map((d) => {
    let vid = 0, post = 0;
    dbv.byDay[d].forEach((v) => { if (v.isPost) post += v.views; else vid += v.views; });
    return { date: d, video: vid, post };
  });
  // 업로드 목록 (OAuth — 예약·비공개 포함)
  const yt = google.youtube({ version: "v3", auth: getOAuth() });
  const ch = await yt.channels.list({ part: "statistics,contentDetails", id: CHANNEL_ID });
  const subs = Number(ch.data.items?.[0]?.statistics?.subscriberCount || 0);
  const uploads = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  let videos = [];
  if (uploads) {
    const pl = await yt.playlistItems.list({ part: "contentDetails,snippet", maxResults: 10, playlistId: uploads });
    const ids = (pl.data.items || []).map((it) => it.contentDetails.videoId);
    if (ids.length) {
      const vs = await yt.videos.list({ part: "snippet,statistics,status,contentDetails", id: ids.join(",") });
      videos = (vs.data.items || []).filter((it) => it.status?.privacyStatus === "public").map((it) => ({
        id: it.id, title: it.snippet.title, publishedAt: it.snippet.publishedAt,
        durSec: isoDurToSec(it.contentDetails?.duration),
        views: Number(it.statistics?.viewCount || 0),
        likes: Number(it.statistics?.likeCount || 0),
        comments: Number(it.statistics?.commentCount || 0),
      }));
    }
  }
  // 최근 미확정일 보강: 채널스냅샷 기반 잠정 일별(영상) 조회수 — Analytics 2~3일 지연 커버
  try {
    const sheets = getSheetsClient();
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CHSNAP_TAB}!A2:E` });
    const snaps = (r.data.values || []).map(snapRow)
      .filter((x) => x.ts && x.views > 0).sort((a, b) => a.ts - b.ts);
    const firstOfDay = {}; snaps.forEach((sn) => { const dk = kstDate(sn.ts); if (firstOfDay[dk] == null) firstOfDay[dk] = sn; });
    const dks = Object.keys(firstOfDay).sort();
    const lastConfirmed = daily.length ? daily[daily.length - 1].date : null;
    const todayK0 = kstDate(Date.now());
    for (let i = 0; i < dks.length; i++) {
      const d = dks[i];
      if (lastConfirmed && d <= lastConfirmed) continue;
      if (d >= todayK0) continue; // 오늘(진행 중)은 제외
      const next = (i + 1 < dks.length) ? firstOfDay[dks[i + 1]] : null;
      if (next == null) continue;
      daily.push({ date: d, video: snapDelta(firstOfDay[d], next), post: null, 잠정: true });
    }
    daily.sort((a, b) => (a.date < b.date ? -1 : 1));
  } catch (_) { /* 스냅샷 없으면 확정분만으로 진행 */ }

  // 트래픽 소스 (최근 14일 채널 전체 + 최신 롱폼 개별)
  const SRC = { YT_SEARCH: "유튜브 검색", RELATED_VIDEO: "추천 영상", SUBSCRIBER: "홈/구독 피드", YT_CHANNEL: "채널 페이지", EXT_URL: "외부 링크", NOTIFICATION: "알림", SHORTS: "쇼츠 피드", PLAYLIST: "재생목록", NO_LINK_OTHER: "직접/기타", END_SCREEN: "끝화면", YT_OTHER_PAGE: "기타 유튜브", ADVERTISING: "광고" };
  let traffic = [], lfTraffic = [], longform = null;
  try {
    const ya = google.youtubeAnalytics({ version: "v2", auth: getOAuth() });
    const tr = await ya.reports.query({
      ids: "channel==MINE", startDate: ymd(daysAgo(14)), endDate: ymd(new Date()),
      dimensions: "insightTrafficSourceType", metrics: "views", sort: "-views",
    });
    traffic = (tr.data.rows || []).map((r) => ({ 소스: SRC[r[0]] || r[0], 조회: Number(r[1] || 0) }));
    longform = videos.filter((v) => v.durSec > 180).sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))[0] || null;
    if (longform) {
      const tr2 = await ya.reports.query({
        ids: "channel==MINE", filters: "video==" + longform.id,
        startDate: longform.publishedAt.slice(0, 10), endDate: ymd(new Date()),
        dimensions: "insightTrafficSourceType", metrics: "views", sort: "-views",
      });
      lfTraffic = (tr2.data.rows || []).map((r) => ({ 소스: SRC[r[0]] || r[0], 조회: Number(r[1] || 0) }));
    }
  } catch (_) { /* 트래픽 소스 실패해도 나머지 분석은 진행 */ }
  return { daily, videos, subs, byDay: dbv.byDay, traffic, lfTraffic, longform };
}

// 규칙 엔진 — 팩트 기반 발견사항
function buildRuleInsights(s) {
  const out = [];
  const ydayK = kstDate(Date.now() - 24 * 3600000);
  const conf = s.daily.filter((d) => d.date < ydayK); // 어제 이전(비교적 확정)
  const last = conf[conf.length - 1];
  const prev7 = conf.slice(-8, -1);
  if (last && prev7.length >= 3) {
    const avg = prev7.reduce((a, d) => a + d.video, 0) / prev7.length;
    if (avg > 5) {
      const diff = Math.round((last.video - avg) / avg * 100);
      const drivers = (s.byDay[last.date] || []).filter((x) => !x.isPost).slice(0, 2)
        .map((x) => `"${x.title.slice(0, 16)}…" ${x.views}회`).join(" · ");
      const drvTxt = drivers ? ` · 주요 기여: ${drivers}` : (last.잠정 ? " · 잠정치(영상별 내역 확정 전)" : "");
      if (diff >= 30) out.push({ level: "good", title: `영상 조회수 급증 (${last.date})`, detail: `영상 전체 합계 ${Math.round(avg)}→${last.video}회 (+${diff}%)${drvTxt}` });
      else if (diff <= -30) out.push({ level: "warn", title: `영상 조회수 하락 (${last.date})`, detail: `영상 전체 합계 ${Math.round(avg)}→${last.video}회 (${diff}%)${drvTxt}` });
    }
    const postDays = prev7.filter((d) => d.post != null);
    const pAvg = postDays.length ? postDays.reduce((a, d) => a + d.post, 0) / postDays.length : 0;
    if (last.post != null && pAvg > 5 && last.post < pAvg * 0.4) out.push({ level: "warn", title: "게시물 조회 급감", detail: `시황 게시물 조회가 평균 ${Math.round(pAvg)}회 → ${last.post}회. 게시 누락 여부 확인` });
  }
  // 업로드 공백
  if (s.videos.length) {
    const lastUp = Math.max(...s.videos.map((v) => new Date(v.publishedAt).getTime()));
    const gap = Math.floor((Date.now() - lastUp) / 86400000);
    if (gap >= 4) out.push({ level: "warn", title: `업로드 공백 ${gap}일째`, detail: "주 2~3회 리듬 유지가 알고리즘 신호에 유리해요" });
    else out.push({ level: "info", title: `마지막 업로드 ${gap}일 전`, detail: "업로드 리듬 정상 범위" });
  }
  // 최신 영상 첫 3일 성과 vs 채널 평균
  const first3 = (vid) => {
    const ds = Object.keys(s.byDay).sort();
    const mine = ds.map((d) => (s.byDay[d].find((x) => x.id === vid && !x.isPost) || {}).views || 0).filter((v) => v > 0);
    return mine.slice(0, 3).reduce((a, b) => a + b, 0);
  };
  const recent = s.videos.filter((v) => (Date.now() - new Date(v.publishedAt).getTime()) / 86400000 <= 14)
    .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  if (recent.length) {
    const newest = recent[0];
    const mine3 = first3(newest.id);
    const others = s.videos.filter((v) => v.id !== newest.id).map((v) => first3(v.id)).filter((x) => x > 0);
    if (mine3 > 0 && others.length >= 2) {
      const avg3 = others.reduce((a, b) => a + b, 0) / others.length;
      const pct = Math.round((mine3 - avg3) / avg3 * 100);
      if (pct >= 20) out.push({ level: "good", title: `최신 영상 초반 성과 우수`, detail: `"${newest.title.slice(0, 25)}…" 첫 3일 ${mine3}회 — 채널 평균 대비 +${pct}%. 이 주제·구성이 잘 통했어요(수익률·배수 숫자 표현은 빼고 재사용)` });
      else if (pct <= -30) out.push({ level: "warn", title: `최신 영상 초반 부진`, detail: `"${newest.title.slice(0, 25)}…" 첫 3일 ${mine3}회 — 채널 평균 대비 ${pct}%. 썸네일·제목 점검 필요` });
    }
    // 참여율
    if (newest.views >= 50) {
      const lr = newest.likes / newest.views * 100;
      if (lr >= 8) out.push({ level: "info", title: "최신 영상 좋아요 비율 높음", detail: `${lr.toFixed(1)}% — 우호 관객(구독자·배포망) 비중이 높다는 신호. 콜드 유입 확대 필요` });
    }
  }
  // 준법 점검 — 제목에 수익률(%)·배수(N배)가 들어간 최근 영상 감지(썸네일·제목·카피 사용 금지)
  const complRe = /([+\-]?\d+\s*%)|(\d+\s*배)/;
  const flagged = (s.videos || []).filter((v) => complRe.test(v.title || ""));
  if (flagged.length) {
    const list = flagged.slice(0, 3).map((v) => `"${v.title.slice(0, 24)}…"`).join(" · ");
    out.unshift({ level: "warn", title: `준법 점검 필요 — 제목에 수익률·배수 표현 (${flagged.length}건)`, detail: `${list} — 수익률/배수/수익금액 숫자는 제목·썸네일·카피에 쓸 수 없어요. 표현 수정 또는 준법 확인 권장` });
  }
  if (!out.length) out.push({ level: "info", title: "특이사항 없음", detail: "최근 데이터에서 큰 변동이 감지되지 않았어요" });
  return out;
}

// Claude AI 리포트 (전날까지 데이터 기준, 하루 1회)
async function runAIReport(force) {
  if (!ANTHROPIC_API_KEY) return { ok: false, error: "ANTHROPIC_API_KEY 미설정" };
  const todayK = kstDate(Date.now());
  if (!force && aiCache.date === todayK) return { ok: true, cached: true };
  const s = await gatherStats();
  const rules = buildRuleInsights(s);
  // 최근 7일(어제까지) 콘텐츠별 일별 추이
  const dates7 = s.daily.map((d) => d.date).filter((d) => d < todayK).slice(-7);
  const ct = {};
  dates7.forEach((d) => (s.byDay[d] || []).forEach((x) => {
    if (!ct[x.id]) ct[x.id] = { 제목: x.title.slice(0, 30), 형태: x.isPost ? "게시물" : "영상", 일별: {}, 합: 0 };
    ct[x.id].일별[d.slice(5)] = x.views; ct[x.id].합 += x.views;
  }));
  const topContents = Object.values(ct).sort((a, b) => b.합 - a.합).slice(0, 6);
  // 최근 7일 내 업로드된 영상 각각의 성과 (하나도 빠짐없이 다루게)
  const recentUploads = s.videos
    .filter((v) => (Date.now() - new Date(v.publishedAt).getTime()) / 86400000 <= 7.5)
    .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))
    .map((v) => {
      const pubD = v.publishedAt.slice(0, 10);
      const firstDay = ((s.byDay[pubD] || []).find((x) => x.id === v.id) || {}).views || null;
      const days = Math.max(1, Math.round((Date.now() - new Date(v.publishedAt).getTime()) / 86400000));
      return { 제목: v.title.slice(0, 30), 형태: v.durSec > 180 ? "롱폼" : "숏폼", 게시일: pubD, 게시후일수: days, 누적조회: v.views, 게시일조회: firstDay, 좋아요: v.likes, 댓글: v.comments };
    });
  // 전일 대비 비교 (어제 vs 그제) — 서버에서 확정 계산
  const conf2 = s.daily.filter((d) => d.date < todayK);
  const yD = conf2[conf2.length - 1] || null, pD = conf2[conf2.length - 2] || null;
  const pct = (a, b) => (b > 0 ? Math.round((a - b) / b * 100) + "%" : "-");
  const 전일비교 = (yD && pD) ? {
    어제: { 날짜: yD.date, 영상조회: yD.video, 게시물조회: yD.post == null ? "확정 전" : yD.post, 상태: yD.잠정 ? "잠정치(스냅샷 기반)" : "확정" },
    그제: { 날짜: pD.date, 영상조회: pD.video, 게시물조회: pD.post == null ? "확정 전" : pD.post, 상태: pD.잠정 ? "잠정치(스냅샷 기반)" : "확정" },
    증감_영상: `${yD.video - pD.video >= 0 ? "+" : ""}${yD.video - pD.video}회 (${pct(yD.video, pD.video)})`,
  } : null;
  // 10/26 사용자: "분석이 매번 같은 말" → 우리 채널 기준값·최근 영상 백분위·지난 리포트를 같이 넣고 반복을 막는다
  let bench = null; try { bench = await getBench(true); } catch (_) {}
  const 우리채널기준 = bench ? {
    설명: "중간값 = 우리 채널 영상들의 가운데 값. 상위 25%면 우리 채널에서 잘 된 편",
    그룹별: bench.groups.map((g) => ({ 구분: g.name, 편수: g.n, 업로드24시간_중간값: g.v24 ? g.v24.med : null, 업로드24시간_보통범위: g.v24 ? `${g.v24.p25}~${g.v24.p75}` : null, 다자란조회수_중간값: g.views ? g.views.med : null })),
    최근7일_영상_우리기준: bench.recent.filter((v) => v.age <= 7.5).map((v) => ({ 제목: v.title.split("#")[0].trim().slice(0, 30), 시리즈: v.series, 업로드: `${v.kdate} ${v.hour}시`,
      업로드24시간조회: v.v24, 그_위치: v.grade24 || (v.pace ? `${v.pace.h}시간째 ${v.pace.v}회(같은 시점 중간값 ${v.pace.med}회, ${v.pace.grade})` : "기록 없음"), 지금까지조회: v.views })),
    흐름경보: (bench.alerts || []).map((a) => ({ 경보: a.title, 숫자: a.detail, 차이: a.diffs, 조치이력: (a.actions || []).map((x) => `${x.date} ${x.kind} ${x.note}`),
      잘된구간: a.peak ? a.peak.영상.map((v) => `${v.date} ${v.hour}시 "${v.title}" ${v.v24}회 (${v.hook})`) : undefined,
      최근구간: a.recent ? a.recent.영상.map((v) => `${v.date} ${v.hour}시 "${v.title}" ${v.v24}회 (${v.hook})`) : undefined })),
    조치전후: (bench.actionEffects || []).map((e) => e.thin ? `${e.date} ${e.kind}(${e.target}): ${e.note} — 판단 보류: ${e.reason}`
      : e.perVideo ? `${e.date} ${e.kind}(${e.target}): ${e.note} — 바꾸기 전 ${e.W}시간 +${e.before}회 → 바꾼 뒤 ${e.W}시간 +${e.after}회(${e.own}배, 다른 영상 보통 ${e.typ ?? "-"}배 → ${e.change}%)`
      : `${e.date} ${e.kind}(${e.target}, ${e.metric}): ${e.note} — 전 ${e.preN}편 중간값 ${e.preMed}회 → 후 ${e.postN}편 ${e.postMed}회(${e.change}%), 직후 3편 ${e.first3Med}회 → 구간 마지막 ${e.lastN}편 ${e.lastMed}회, 바꾼 뒤 제목형태 ${e.postHooks}`),
    잘된것_안된것_차이: bench.findings.map((x) => `${x.hi}이 ${x.lo}보다 ${x.ratio}배 (${x.ctx}: ${x.hiMed} vs ${x.loMed}, ${x.nHi}편·${x.nLo}편)`),
    데이터에서_나온_실험후보: bench.tryNext.map((t) => `${t.what} — ${t.why} — 판단: ${t.measure}`),
    시리즈흐름: bench.trends.map((t) => `${t.series}: 최근2주 24시간 중간값 ${t.recentMed}회 (그 전 ${t.prevMed}회, ${t.change}%)`),
  } : null;
  let 지난리포트 = [];
  try {
    const r = await getSheetsClient().spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${AILOG_TAB}!A2:B` });
    지난리포트 = (r.data.values || []).slice(-3).map((x) => ({ 날짜: x[0], 내용: String(x[1] || "").slice(0, 900) }));
  } catch (_) {}
  const summary = {
    기준일: todayK, 구독자: s.subs,
    우리채널기준,
    지난리포트_최근3개: 지난리포트,
    전일비교,
    최근7일내_업로드영상_각각: recentUploads,
    최근7일_일별합계: s.daily.filter((d) => d.date < todayK).slice(-7).map((d) => ({ 날짜: d.date.slice(5), 영상: d.video, 게시물: d.post == null ? "확정 전" : d.post, 상태: d.잠정 ? "잠정" : "확정" })),
    주요콘텐츠_최근7일_일별추이: topContents,
    최신롱폼: s.longform ? { 제목: s.longform.title, 게시일: s.longform.publishedAt.slice(0, 10), 누적조회: s.longform.views, 좋아요: s.longform.likes, 트래픽소스: s.lfTraffic } : null,
    채널_트래픽소스_14일: s.traffic,
    최근영상: s.videos.slice(0, 6).map((v) => ({ 제목: v.title.slice(0, 30), 게시: v.publishedAt.slice(0, 10), 형태: v.durSec > 180 ? "롱폼" : "숏폼", 누적조회: v.views, 좋아요: v.likes, 댓글: v.comments })),
    자동감지: rules.map((r) => `${r.title}: ${r.detail}`),
  };
  const body = {
    model: "claude-sonnet-5",
    max_tokens: 2500,
    thinking: { type: "disabled" },
    system: `너는 유진투자선물(금융사, 미국주식옵션 교육 채널)의 유튜브 데이터 분석가다. 어제까지의 데이터로 데일리 리포트를 작성한다.
이 채널은 조회수가 크지 않다. 그래서 유명 채널 기준(수만 회)으로 판단하지 말고, 반드시 "우리채널기준"(우리 영상들의 중간값·보통 범위)으로 좋고 나쁨을 말한다.

형식 규칙:
1. 섹션은 정확히 [오늘 한 줄] [달라진 점] [우리 기준 성적] [이번 주 실험] 4개의 대괄호 헤더로 구분.
2. 각 섹션 첫 줄에 한 줄 요약을 **별표 두 개로 감싸서** 쓰고, 한 줄 띄운 뒤 설명. 문단이 바뀌면 빈 줄.
3. 볼드 요약과 [이번 주 실험]의 번호(1. 2.) 외에는 마크다운 기호와 이모지를 쓰지 마라.
4. 전체 900자 이내. 할 말이 없으면 짧게 끝내라. 분량을 채우려고 늘리지 마라.
5. 말투: 옆에서 말해주듯 편한 존댓말(~했어요, ~네요). 딱딱한 전문용어 금지. 쉬운 말로.

내용 규칙:
6. [오늘 한 줄]: 어제 채널이 우리 기준으로 좋았는지 나빴는지 한 문장. 이유 한 문장.
7. [달라진 점]: "지난리포트_최근3개"와 비교해 새로 생긴 변화만 쓴다. 지난 리포트에 이미 쓴 진단·문장·제안을 다시 쓰지 마라. 정말 달라진 게 없으면 "지난번과 크게 달라진 건 없어요" 한 줄로 끝내라.
   전일비교는 숫자로(증감량·증감률). 하루 합계는 어떤 영상들이 몇 회씩인지 쪼개서 말하라. "잠정"은 바뀔 수 있다고 밝혀라.
8. [우리 기준 성적]: "최근7일_영상_우리기준"의 영상을 하나도 빠뜨리지 말고, 실제 제목(앞 15자, 큰따옴표)과 함께 "우리 OO 중간값 대비" 위치(상위 25%/보통/하위 25%)로 평가하라.
   시리즈가 다르면 기준도 다르다(예: 시황 숏폼은 시황 숏폼 중간값과, 교육 숏폼은 교육 숏폼끼리). 하위로 나온 영상은 '잘된것_안된것_차이' 근거 안에서만 이유를 추정하라.
9. [이번 주 실험]: 번호 1~2개. "데이터에서_나온_실험후보" 가운데 고르거나 그 근거로 만든다. 각 항목은 한 문장 = 무엇을 할지 + (근거 숫자) + 어떻게 확인할지.
   지난 리포트에서 이미 제안한 실험이면, 그 뒤 올라온 영상으로 결과가 보이는지 먼저 말하고 계속할지 바꿀지 판단하라.
10. 30일 뒤 조회수 같은 먼 미래 예측은 하지 마라. 필요하면 "다음 영상 24시간 목표 = 그 시리즈 상위 25% 값" 정도만.
11. "꾸준히 업로드", "콘텐츠 다양화", "숏폼과 롱폼 구분" 같은 일반론 금지. 이 채널 데이터에서만 나오는 말만.
12. 준법: 수익률·배수·수익금액 숫자를 제목·썸네일·카피에 쓰라는 제안은 하지 마라.
12-1. 롱폼은 교육 영상이라 오프닝·도입부·훅을 바꾸라는 제안은 하지 마라(운영자 결정). 롱폼 평균조회율이 낮다는 지적도 하지 마라.
12-2. "흐름경보"가 있으면 [달라진 점] 맨 앞에서 반드시 다뤄라: 어느 시리즈가 언제 잘 나오다가 언제부터 떨어졌는지, 잘 된 구간과 지금 구간이 무엇이 다른지(제목 형태·업로드 시간·조치이력)를 데이터 그대로 짚고, [이번 주 실험]에 그걸 되돌리는 실험을 넣어라.
13. 데이터에 없는 것을 지어내지 마라. 숫자는 데이터에 있는 것만.`,
    messages: [{ role: "user", content: "채널 데이터:\n" + JSON.stringify(summary, null, 1) }],
  };
  const callClaude = async (b) => {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(b),
    });
    const j = await r.json();
    if (!r.ok) return { err: j.error?.message || ("HTTP " + r.status) };
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n").trim();
    if (!text) return { err: `빈 응답 (stop_reason: ${j.stop_reason}, blocks: ${(j.content || []).map((c) => c.type).join(",") || "없음"})` };
    return { text };
  };
  let out = await callClaude(body);
  if (out.err) { // 폴백: thinking 미지원/빈 응답 등 → haiku로 재시도
    const fb = { ...body, model: "claude-haiku-4-5-20251001", max_tokens: 1500 };
    delete fb.thinking;
    out = await callClaude(fb);
  }
  if (out.err) return { ok: false, error: out.err };
  const text = out.text;
  aiCache = { date: todayK, text };
  try {
    const sheets = getSheetsClient();
    await ensureTab(sheets, AILOG_TAB, ["날짜", "리포트"]);
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${AILOG_TAB}!A:B`,
      valueInputOption: "RAW", requestBody: { values: [[todayK, text]] },
    });
  } catch (_) { /* 로그 실패해도 리포트는 유지 */ }
  return { ok: true, text };
}

// ── 실시간(지금 시각) AI 피드백 ────────────────────────────────
//   - runAIReport와 달리 "오늘(진행 중)" 데이터를 포함하고, 데일리 캐시를 오염시키지 않음
//   - 남용 방지용 3분 캐시만. 오늘 데이터는 잠정임을 강하게 프레이밍.
let aiLiveCache = { at: 0, text: null };
async function runAIReportLive(force) {
  if (!ANTHROPIC_API_KEY) return { ok: false, error: "ANTHROPIC_API_KEY 미설정" };
  if (!force && aiLiveCache.text && Date.now() - aiLiveCache.at < 3 * 60 * 1000) return { ok: true, cached: true, text: aiLiveCache.text };
  const s = await gatherStats();
  let live = null; try { live = await gatherTodayLive(); } catch (_) {}
  const todayK = kstDate(Date.now());
  const nowHHMM = new Date(Date.now() + 9 * 3600000).toISOString().slice(11, 16); // KST HH:MM
  // 최근 7일 업로드 영상 각각(러닝 리포트와 동일 소스)
  const recentUploads = s.videos
    .filter((v) => (Date.now() - new Date(v.publishedAt).getTime()) / 86400000 <= 7.5)
    .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))
    .map((v) => ({ 제목: v.title.slice(0, 30), 형태: v.durSec > 180 ? "롱폼" : "숏폼", 게시일: v.publishedAt.slice(0, 10), 누적조회: v.views, 좋아요: v.likes, 댓글: v.comments }));
  let bench = null; try { bench = await getBench(false); } catch (_) {}
  const summary = {
    기준: `${todayK} ${nowHHMM} (KST, 진행 중)`, 구독자: s.subs,
    지금_올라가는_영상_우리기준: bench ? bench.videos.filter((v) => v.pace).map((v) => ({ 제목: v.title.split("#")[0].trim().slice(0, 30), 시리즈: v.series,
      업로드후: `${v.pace.h}시간`, 지금조회: v.pace.v, 같은시점_우리중간값: v.pace.med, 위치: v.pace.grade, 비교기준: v.pace.basis })) : null,
    오늘_진행중: live ? {
      지금까지_조회수: live.today.soFar,
      어제_같은시각_조회수: live.yesterday.sameTime,
      어제_하루_최종: live.yesterday.full,
      페이스_어제같은시각대비_퍼센트: live.pacePct,
      경과시간_시: live.nowHour,
      스냅샷baseline_있음: live.hasBaseline,
      오늘_영상별_반응: (live.recentToday || []).map((r) => ({ 제목: (r.title || "").slice(0, 30), 오늘조회: r.todayViews, 누적: r.total })),
    } : "오늘 스냅샷 없음(집계 대기)",
    최근7일내_업로드영상: recentUploads,
    최근7일_일별합계: s.daily.filter((d) => d.date < todayK).slice(-7).map((d) => ({ 날짜: d.date.slice(5), 영상: d.video, 상태: d.잠정 ? "잠정" : "확정" })),
    최신롱폼_트래픽소스: s.longform ? { 제목: s.longform.title.slice(0, 30), 트래픽소스: s.lfTraffic } : null,
    채널_트래픽소스_14일: s.traffic,
  };
  const body = {
    model: "claude-sonnet-5",
    max_tokens: 1600,
    thinking: { type: "disabled" },
    system: `너는 유진투자선물(금융사, 미국주식옵션 교육 채널)의 유튜브 데이터 분석가다. 지금은 ${todayK} ${nowHHMM}(KST)이고, "오늘 하루가 진행 중인 시점"에서 지금까지 쌓인 데이터로 실시간 브리핑을 한다.

형식 규칙:
1. 섹션은 정확히 [지금 상황] [오늘 페이스] [지금 할 일] 3개의 대괄호 헤더로 구분.
2. 각 섹션 첫 줄에 한 줄 요약을 **별표 두 개로 감싸서** 쓰고, 한 줄 띄운 뒤 설명 문단.
3. 볼드 요약과 [지금 할 일]의 번호(1. 2.) 외에는 마크다운/이모지 금지.
4. 전체 700자 이내.
5. 말투: 옆에서 말해주듯 편한 존댓말(~했어요, ~네요). 딱딱한 전문용어 금지.

내용 규칙:
6. 이 데이터는 "오늘 진행 중"이라 잠정이다. 반드시 "지금 ${nowHHMM} 기준"임을 밝히고, 하루가 끝나면 달라질 수 있음을 전제로 말하라. 이른 시간이면 "아직 초반이라 단정은 일러요" 같은 톤.
7. [오늘 페이스]는 "지금까지_조회수 vs 어제_같은시각_조회수"를 핵심으로: 어제 같은 시각보다 빠른지/느린지와 그 의미. 어제_하루_최종과 비교해 진행률도 언급.
8. "오늘_영상별_반응"에 값이 있으면 어떤 영상이 오늘 조회를 끌고 있는지 실제 제목(큰따옴표, 앞 15자)으로 짚어라.
8-1. "지금_올라가는_영상_우리기준"이 있으면 각 영상이 같은 시점 우리 중간값보다 빠른지 느린지를 꼭 말하라. 이 채널은 조회수가 작으니 절대 크기 말고 '우리 평소 대비'로 판단한다.
9. 스냅샷baseline_있음이 false거나 데이터가 비면 "아직 오늘 실시간 집계가 준비 중"이라고 솔직히 말하고 무리한 해석 금지.
10. [지금 할 일]은 번호 1~2개, 한 문장씩. "무엇을 + (왜)". 지금 이 시각에 실제로 할 수 있는 것(예: 반응 좋은 영상 커뮤니티 공유, 댓글 유도 고정댓글)만.
11. 준법: 이 채널은 수익률·배수·수익금액 숫자를 마케팅 문구(제목·썸네일·카피)에 쓸 수 없다. 어떤 제안에도 그런 표현을 권하지 마라.
12. 데이터에 없는 것을 지어내지 마라.`,
    messages: [{ role: "user", content: "실시간 데이터:\n" + JSON.stringify(summary, null, 1) }],
  };
  const callClaude = async (b) => {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(b),
    });
    const j = await r.json();
    if (!r.ok) return { err: j.error?.message || ("HTTP " + r.status) };
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n").trim();
    if (!text) return { err: `빈 응답 (stop_reason: ${j.stop_reason})` };
    return { text };
  };
  let out = await callClaude(body);
  if (out.err) { const fb = { ...body, model: "claude-haiku-4-5-20251001", max_tokens: 1200 }; delete fb.thinking; out = await callClaude(fb); }
  if (out.err) return { ok: false, error: out.err };
  aiLiveCache = { at: Date.now(), text: out.text };
  return { ok: true, text: out.text, at: aiLiveCache.at };
}

// 인사이트 조회 (규칙=10분 캐시, AI=오늘자 캐시/시트)
function insightVisuals(s) {
  const todayK = kstDate(Date.now());
  const trend = s.daily.filter((d) => d.date <= todayK).slice(-14)
    .map((d) => ({ date: d.date, video: d.video, post: d.post, prov: !!d.잠정 }));
  const content = [...s.videos].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt)).slice(0, 8)
    .map((v) => ({ id: v.id, title: v.title, form: v.durSec > 180 ? "롱폼" : "숏폼", views: v.views, likes: v.likes, comments: v.comments, published: v.publishedAt.slice(0, 10) }));
  return { trend, content };
}
app.get("/api/insights", async (req, res) => {
  try {
    if (!ruleCache.data || Date.now() - ruleCache.at > 10 * 60 * 1000) {
      const s = await gatherStats();
      ruleCache = { at: Date.now(), data: buildRuleInsights(s), vis: insightVisuals(s) };
    }
    if (!aiCache.text) { // 서버 재시작 후 시트에서 최신 리포트 복구
      try {
        const sheets = getSheetsClient();
        const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${AILOG_TAB}!A2:B` });
        const rows = r.data.values || [];
        if (rows.length) { const lastRow = rows[rows.length - 1]; aiCache = { date: lastRow[0], text: lastRow[1] }; }
      } catch (_) {}
    }
    res.json({ ok: true, rules: ruleCache.data, vis: ruleCache.vis || null, ai: aiCache.text ? { date: aiCache.date, text: aiCache.text } : null, aiEnabled: !!ANTHROPIC_API_KEY });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// 수동 실행 (규칙 새로고침 / body.ai=true면 데일리 AI / body.live=true면 실시간 AI)
app.post("/api/insights/run", async (req, res) => {
  try {
    // 실시간 AI만 요청된 경우: 규칙 재계산 없이 빠르게 실시간 리포트만
    if (req.body && req.body.live) {
      const r = await runAIReportLive(true);
      return res.json({ ok: true, live: r.ok ? { at: r.at || Date.now(), text: aiLiveCache.text } : { error: r.error } });
    }
    const s = await gatherStats();
    ruleCache = { at: Date.now(), data: buildRuleInsights(s), vis: insightVisuals(s) };
    let ai = null;
    if (req.body && req.body.ai) { const r = await runAIReport(true); ai = r.ok ? { date: aiCache.date, text: aiCache.text } : { error: r.error }; }
    res.json({ ok: true, rules: ruleCache.data, vis: ruleCache.vis, ai });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 스케줄러: 매일 KST 09:00 동기화+AI리포트, 18:00 동기화
const schedDone = {};
setInterval(async () => {
  const now = new Date(Date.now() + 9 * 3600000); // KST
  const hh = now.getUTCHours(), key = now.toISOString().slice(0, 10) + "-" + hh;
  if (hh === 9 && !schedDone["s" + key]) {
    schedDone["s" + key] = 1;
    try { await runSync(); console.log("⏰ 자동 동기화(09시) 완료"); } catch (e) { console.log("자동 동기화 실패:", e.message); }
    try { const r = await runAIReport(false); console.log("🤖 AI 리포트:", r.ok ? "완료" : r.error); } catch (e) { console.log("AI 리포트 실패:", e.message); }
    try { const s = await gatherStats(); ruleCache = { at: Date.now(), data: buildRuleInsights(s) }; } catch (_) {}
  }
  if (hh === 18 && !schedDone["s" + key]) {
    schedDone["s" + key] = 1;
    try { await runSync(); console.log("⏰ 자동 동기화(18시) 완료"); } catch (e) { console.log("자동 동기화 실패:", e.message); }
  }
}, 60 * 1000);

// 수동 채널 스냅샷 트리거
app.post("/api/channel-snapshot", async (req, res) => {
  try { const ok = await channelSnapshotJob(); res.json({ ok: true, recorded: ok }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 자동 스냅샷 (서버 항상 켜져 있으니 별도 Cron 불필요)
// 10/26: 실시간 체감용으로 영상별 30분·채널 15분 간격 (Data API 하루 약 1,200단위 — 한도 10,000의 12%)
setInterval(() => snapshotJob().catch((e) => console.log("snapshot err:", e.message)), 30 * 60 * 1000);
setTimeout(() => snapshotJob().catch(() => {}), 15000); // 서버 켜지고 15초 뒤 1회
// 채널 스냅샷 15분마다 + 시작 직후 1회 (일일 실시간용)
setInterval(() => channelSnapshotJob().catch((e) => console.log("ch-snapshot err:", e.message)), 15 * 60 * 1000);
setTimeout(() => channelSnapshotJob().catch(() => {}), 20000);

// ===================================================================
//  링크 유입 추적 (optionsguide 통합 사이트) + 관리자 방문 집계
//   - ?src=youtube|instagram|plus|blog|etc 로 유입경로 구분
//   - 방문 시 /api/track 호출 → 메모리 버퍼 → 30초마다 시트에 일괄 append
//   - /api/visits (관리자) 로 날짜·경로별 방문수 집계 조회
// ===================================================================
const VISIT_TAB = process.env.VISIT_TAB || "링크방문로그";
const VISIT_MONTH_TAB = process.env.VISIT_MONTH_TAB || "링크방문월집계";
const VISIT_SRCS = ["youtube", "instagram", "plus", "blog", "chatmenu", "chatbtn", "etc"];
const VISIT_DSTS = ["sihwang", "youtube", "guide", "blog", "edu"];   // 아웃바운드 카드(클릭 대상)
// 유입경로 관리자 전용 비밀번호(대시보드 ADMIN_PASSWORD와 분리). 미설정 시 대시보드 비번으로 폴백.
const VISITS_PW = process.env.VISITS_PW || "";
function checkVisitsPw(pw) { const p = VISITS_PW || ADMIN_PASSWORD; return !!p && pw === p; }
let visitBuffer = [];  // {ts, src}
function normSrc(s) { s = String(s || "").toLowerCase().trim(); return VISIT_SRCS.includes(s) ? s : "etc"; }

// 방문/클릭 기록(비콘) — vid=방문자ID(중복제거), dst=아웃바운드 클릭 대상(있으면 클릭, 없으면 페이지방문)
app.get("/api/track", (req, res) => {
  try {
    visitBuffer.push({
      ts: new Date().toISOString(),
      src: normSrc(req.query.src),
      vid: String(req.query.vid || "").slice(0, 40),
      dst: String(req.query.dst || "").slice(0, 20),
    });
  } catch (_) {}
  res.set("Cache-Control", "no-store");
  res.status(204).end();
});

// 버퍼 → 시트 일괄 기록 (30초 간격). 실패 시 버퍼 복원
async function flushVisits() {
  if (!visitBuffer.length || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  const batch = visitBuffer; visitBuffer = [];
  try {
    const sheets = getSheetsClient();
    await ensureTab(sheets, VISIT_TAB, ["타임스탬프", "유입경로", "방문자ID", "클릭대상"]);
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${VISIT_TAB}!A:D`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: batch.map((v) => [v.ts, v.src, v.vid || "", v.dst || ""]) },
    });
  } catch (e) { visitBuffer = batch.concat(visitBuffer); console.log("flushVisits err:", e.message); }
}
setInterval(() => flushVisits().catch(() => {}), 30 * 1000);

// 관리자: 유입경로별·날짜별 방문수 집계
app.get("/api/visits", async (req, res) => {
  try {
    if (!checkVisitsPw(req.query.pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const from = String(req.query.from || "2000-01-01");
    const to = String(req.query.to || "2999-12-31");
    let rows = [];
    try {
      const sheets = getSheetsClient();
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VISIT_TAB}!A2:D` });
      rows = r.data.values || [];
    } catch (_) { /* 탭 없음 */ }
    // 아직 시트에 안 내려간 버퍼도 합산 (실시간 정확도)
    const all = rows.map((x) => ({ ts: x[0], src: x[1], vid: x[2], dst: x[3] })).concat(visitBuffer);

    const totals = {}, uniques = {}, vidSet = {}, anon = {};
    const allVid = new Set(); let allAnon = 0, total = 0;
    VISIT_SRCS.forEach((s) => { totals[s] = 0; uniques[s] = 0; vidSet[s] = new Set(); anon[s] = 0; });
    const byDate = {}, byDateVid = {}, byDateAnon = {};   // 일별 방문수 / 일별 순방문용 Set / 일별 익명
    const byMonth = {};                                  // 월별 인바운드 총 {visits, vids, anon}
    const byMonthSrc = {};                               // 월별 경로별 {src:{v,vids,anon}}
    const clicks = {}, clkVid = {}, clkAnon = {};        // 클릭대상별 클릭수/순클릭
    VISIT_DSTS.forEach((k) => { clicks[k] = 0; clkVid[k] = new Set(); clkAnon[k] = 0; });
    const byDateClick = {}, byDateClickVid = {}, byDateClickAnon = {};   // 일별 클릭/순클릭
    const byMonthDst = {};                               // 월별 링크별 {dst:{c,vids,anon}}
    const clkSD = {}, clkSDvid = {}, clkSDanon = {};     // 유입경로×메뉴 클릭 {src:{dst:...}}
    const allClkVid = new Set(); let allClkAnon = 0;     // 클릭한 순방문자(사람 수, 메뉴 무관 중복제거)
    const clkrVid = {}, clkrAnon = {};                   // 경로별 클릭한 순방문자

    for (const v of all) {
      if (!v.ts) continue;
      const d = kstDate(new Date(v.ts).getTime());   // KST 날짜 기준
      if (d < from || d > to) continue;
      const vid = String(v.vid || "").trim();
      const dst = String(v.dst || "").trim();
      const m = d.slice(0, 7);
      const src = normSrc(v.src);

      if (dst) {   // 아웃바운드 클릭(방문 카운트에서 제외)
        if (!(dst in clicks)) { clicks[dst] = 0; clkVid[dst] = new Set(); clkAnon[dst] = 0; }
        clicks[dst]++; if (vid) clkVid[dst].add(vid); else clkAnon[dst]++;
        // 일별 클릭
        (byDateClick[d] = byDateClick[d] || {})[dst] = ((byDateClick[d] || {})[dst] || 0) + 1;
        byDateClickVid[d] = byDateClickVid[d] || {};
        if (!byDateClickVid[d][dst]) byDateClickVid[d][dst] = new Set();
        if (vid) byDateClickVid[d][dst].add(vid);
        else { byDateClickAnon[d] = byDateClickAnon[d] || {}; byDateClickAnon[d][dst] = (byDateClickAnon[d][dst] || 0) + 1; }
        // 월별 클릭
        const mdd = byMonthDst[m] || (byMonthDst[m] = {});
        const da = mdd[dst] || (mdd[dst] = { c: 0, vids: new Set(), anon: 0 });
        da.c++; if (vid) da.vids.add(vid); else da.anon++;
        // 유입경로×메뉴 클릭
        (clkSD[src] = clkSD[src] || {})[dst] = ((clkSD[src] || {})[dst] || 0) + 1;
        clkSDvid[src] = clkSDvid[src] || {};
        if (!clkSDvid[src][dst]) clkSDvid[src][dst] = new Set();
        if (vid) clkSDvid[src][dst].add(vid);
        else { clkSDanon[src] = clkSDanon[src] || {}; clkSDanon[src][dst] = (clkSDanon[src][dst] || 0) + 1; }
        // 클릭한 순방문자(사람) — 메뉴 무관 중복제거 + 경로별
        if (vid) { allClkVid.add(vid); (clkrVid[src] = clkrVid[src] || new Set()).add(vid); }
        else { allClkAnon++; clkrAnon[src] = (clkrAnon[src] || 0) + 1; }
        continue;
      }

      totals[src]++; total++;
      (byDate[d] = byDate[d] || {})[src] = ((byDate[d] || {})[src] || 0) + 1;
      if (vid) { vidSet[src].add(vid); allVid.add(vid); } else { anon[src]++; allAnon++; }

      byDateVid[d] = byDateVid[d] || {};
      if (!byDateVid[d][src]) byDateVid[d][src] = new Set();
      if (vid) byDateVid[d][src].add(vid);
      else { byDateAnon[d] = byDateAnon[d] || {}; byDateAnon[d][src] = (byDateAnon[d][src] || 0) + 1; }

      const mo = byMonth[m] || (byMonth[m] = { visits: 0, vids: new Set(), anon: 0 });
      mo.visits++; if (vid) mo.vids.add(vid); else mo.anon++;
      const ms = byMonthSrc[m] || (byMonthSrc[m] = {});
      const sa = ms[src] || (ms[src] = { v: 0, vids: new Set(), anon: 0 });
      sa.v++; if (vid) sa.vids.add(vid); else sa.anon++;
    }

    VISIT_SRCS.forEach((s) => (uniques[s] = vidSet[s].size + anon[s]));
    const uTotal = allVid.size + allAnon;

    const byDateU = {};   // 일별 순방문(숫자)
    Object.keys(byDateVid).forEach((d) => {
      byDateU[d] = {};
      Object.keys(byDateVid[d]).forEach((s) => { byDateU[d][s] = byDateVid[d][s].size + ((byDateAnon[d] && byDateAnon[d][s]) || 0); });
    });
    const byDateClickU = {};   // 일별 순클릭(숫자)
    Object.keys(byDateClickVid).forEach((d) => {
      byDateClickU[d] = {};
      Object.keys(byDateClickVid[d]).forEach((k) => { byDateClickU[d][k] = byDateClickVid[d][k].size + ((byDateClickAnon[d] && byDateClickAnon[d][k]) || 0); });
    });

    const monthly = Object.keys(byMonth).sort().map((m) => ({ month: m, visits: byMonth[m].visits, unique: byMonth[m].vids.size + byMonth[m].anon }));
    // 월별 경로 비율(인바운드): 경로별 방문/순방문 + 월 총계(비율은 프론트에서 계산)
    const monthlyBySrc = Object.keys(byMonthSrc).sort().map((m) => {
      const rec = { month: m, visits: {}, uniques: {}, total: byMonth[m] ? byMonth[m].visits : 0, uTotal: byMonth[m] ? (byMonth[m].vids.size + byMonth[m].anon) : 0 };
      VISIT_SRCS.forEach((s) => { rec.visits[s] = 0; rec.uniques[s] = 0; });
      Object.keys(byMonthSrc[m]).forEach((s) => { const a = byMonthSrc[m][s]; rec.visits[s] = a.v; rec.uniques[s] = a.vids.size + a.anon; });
      return rec;
    });
    // 월별 링크 비율(아웃바운드)
    const monthlyByDst = Object.keys(byMonthDst).sort().map((m) => {
      const rec = { month: m, clicks: {}, uniques: {}, total: 0 };
      Object.keys(byMonthDst[m]).forEach((k) => { const a = byMonthDst[m][k]; rec.clicks[k] = a.c; rec.uniques[k] = a.vids.size + a.anon; rec.total += a.c; });
      return rec;
    });

    const clicksU = {}; Object.keys(clicks).forEach((k) => (clicksU[k] = clkVid[k].size + clkAnon[k]));
    const clickTotal = Object.keys(clicks).reduce((a, k) => a + clicks[k], 0);

    // 유입경로별 아웃바운드(경로×메뉴) 클릭/순클릭
    const clicksBySrc = {}, clicksBySrcU = {};
    Object.keys(clkSD).forEach((s) => {
      clicksBySrc[s] = {}; clicksBySrcU[s] = {};
      Object.keys(clkSD[s]).forEach((k) => {
        clicksBySrc[s][k] = clkSD[s][k];
        clicksBySrcU[s][k] = clkSDvid[s][k].size + ((clkSDanon[s] && clkSDanon[s][k]) || 0);
      });
    });

    // 클릭한 순방문자(사람 수) 총계 + 경로별
    const clickerU = allClkVid.size + allClkAnon;
    const clickerBySrc = {};
    new Set([...Object.keys(clkrVid), ...Object.keys(clkrAnon)]).forEach((s) => {
      clickerBySrc[s] = ((clkrVid[s] && clkrVid[s].size) || 0) + (clkrAnon[s] || 0);
    });

    res.json({ ok: true, from, to, srcs: VISIT_SRCS, dsts: VISIT_DSTS, totals, uniques, total, uTotal, byDate, byDateU, byDateClick, byDateClickU, monthly, monthlyBySrc, monthlyByDst, clicks, clicksU, clickTotal, clicksBySrc, clicksBySrcU, clickerU, clickerBySrc });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 월별 집계 아카이빙: 방문로그 → 월×경로 방문/순방문 요약 탭 저장(하루 1회 + 시작 후 1회). 원본 로그는 유지.
async function rollupMonthly() {
  if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  try {
    const sheets = getSheetsClient();
    let rows = [];
    try { const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VISIT_TAB}!A2:D` }); rows = r.data.values || []; } catch (_) {}
    const agg = {};
    for (const x of rows) {
      if (!x || !x[0]) continue;
      if (String(x[3] || "").trim()) continue;   // 클릭 제외, 방문만
      const m = kstDate(new Date(x[0]).getTime()).slice(0, 7);
      const src = normSrc(x[1]); const vid = String(x[2] || "").trim();
      const k = m + "|" + src;
      const a = agg[k] || (agg[k] = { v: 0, vids: new Set(), anon: 0 });
      a.v++; if (vid) a.vids.add(vid); else a.anon++;
    }
    const out = Object.keys(agg).sort().map((k) => { const p = k.split("|"); const a = agg[k]; return [p[0], p[1], a.v, a.vids.size + a.anon]; });
    await ensureTab(sheets, VISIT_MONTH_TAB, ["월", "경로", "방문", "순방문"]);
    await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${VISIT_MONTH_TAB}!A2:D` });
    if (out.length) await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${VISIT_MONTH_TAB}!A2`, valueInputOption: "USER_ENTERED", requestBody: { values: out } });
    console.log("📆 월별 집계 갱신:", out.length, "행");
  } catch (e) { console.log("rollupMonthly err:", e.message); }
}
setInterval(() => rollupMonthly().catch(() => {}), 24 * 60 * 60 * 1000);
setTimeout(() => rollupMonthly().catch(() => {}), 60 * 1000);

// ===================================================================
//  영상별 탭 중복 행 정리 (1회성 · 관리자 전용)
//   제목 기준 매칭 버그로 같은 영상이 옛 제목/새 제목 각각 한 행씩 쌓였다.
//   같은 영상ID 중 "가장 아래 행"이 현재 제목·최신 수치를 갖고 있으므로 그 행만 남긴다.
//   ⚠️ 지우지 않고 "영상별_구제목보관" 탭으로 먼저 옮긴 뒤 삭제한다(원본 보존).
//   ⚠️ 손으로 넣은 노출수·CTR은 옛 제목 시점의 값이라 새 행으로 합치지 않는다.
//      기간이 섞이면 제목 변경 판정이 오염된다. 보관 탭에 남겨두고 필요하면 사람이 판단.
//   기본은 dry-run. 실제 반영은 ?apply=true
// ===================================================================
const VIDEO_ARCHIVE_TAB = process.env.VIDEO_ARCHIVE_TAB || "영상별_구제목보관";

app.post("/api/dedupe-videos", async (req, res) => {
  try {
    const pw = req.query.pw || (req.body && req.body.pw);
    if (!ADMIN_PASSWORD || pw !== ADMIN_PASSWORD) {
      return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    }
    const apply = String(req.query.apply || "") === "true";
    const sheets = getSheetsClient();

    const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const sheetMeta = (meta.data.sheets || []).find((s) => s.properties.title === VIDEO_TAB);
    if (!sheetMeta) return res.status(404).json({ ok: false, error: `${VIDEO_TAB} 탭이 없습니다.` });

    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID, range: `${VIDEO_TAB}!A${VIDEO_FIRST_ROW}:W`,
    });
    const rows = r.data.values || [];

    // 영상ID별 등장 행 모으기
    const byId = {};
    rows.forEach((row, i) => {
      const id = (row[0] || "").toString().trim();
      if (!id) return;
      (byId[id] = byId[id] || []).push({ row: VIDEO_FIRST_ROW + i, data: row });
    });

    const keep = [], archive = [];
    Object.keys(byId).forEach((id) => {
      const list = byId[id];
      if (list.length < 2) return;
      const last = list[list.length - 1];          // 가장 아래 = 현재 제목·최신 수치
      keep.push({ id, row: last.row, title: last.data[3] || "" });
      list.slice(0, -1).forEach((x) => {
        archive.push({
          id, row: x.row,
          title: x.data[3] || "",
          노출수: x.data[5] || "", CTR: x.data[6] || "", 조회수: x.data[8] || "",
          수동입력있음: !!((x.data[5] || "").trim() || (x.data[6] || "").trim()),
          data: x.data,
        });
      });
    });

    const summary = {
      전체행: rows.length,
      고유영상: Object.keys(byId).length,
      중복영상: keep.length,
      보관대상행: archive.length,
      수동입력이있는보관행: archive.filter((a) => a.수동입력있음).length,
    };

    if (!apply) {
      return res.json({
        ok: true, dryRun: true, summary,
        남길행: keep,
        보관할행: archive.map(({ data, ...x }) => x),
        안내: "실제 반영하려면 같은 요청에 ?apply=true 를 붙이세요.",
      });
    }
    if (!archive.length) return res.json({ ok: true, applied: true, summary, message: "정리할 중복이 없습니다." });

    // 1) 보관 탭에 먼저 복사 (삭제 전에 반드시 성공해야 함)
    await ensureTab(sheets, VIDEO_ARCHIVE_TAB, ["보관일시", "원본행", "영상ID", "업로드일", "형태", "옛제목", "길이", "노출수", "CTR", "평균조회율", "조회수", "좋아요", "댓글", "공유", "구독전환"]);
    const now = new Date().toISOString();
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${VIDEO_ARCHIVE_TAB}!A:O`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: archive.map((a) => [now, a.row, ...a.data.slice(0, 13)]) },
    });

    // 2) 아래에서 위로 삭제 (위부터 지우면 행번호가 밀린다)
    const sheetId = sheetMeta.properties.sheetId;
    const targets = archive.map((a) => a.row).sort((x, y) => y - x);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        requests: targets.map((row) => ({
          deleteDimension: { range: { sheetId, dimension: "ROWS", startIndex: row - 1, endIndex: row } },
        })),
      },
    });

    res.json({ ok: true, applied: true, summary, 보관탭: VIDEO_ARCHIVE_TAB, 삭제한행: targets });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ===================================================================
//  채널 링크 추적 (외부 배치용 리다이렉트)
//   - 거래앱(카카오페이 · 옵션허브)의 마이페이지 / 사전교육 페이지에 붙이는 유튜브 채널 링크
//     ※ 여기서 "옵션허브"는 통합 사이트(/optionsguide)가 아니라 거래 어플 이름이다
//   - 외부 사이트라 JS 비콘(/api/track)을 심을 수 없다 → 서버 리다이렉트로 집계
//   - GET /y/:key → 클릭 1건 기록 후 유튜브 채널로 302
//   - 시트·집계를 링크허브(VISIT_*)와 완전히 분리한다.
//     같은 로그에 넣으면 normSrc()가 kakaopay/edu를 "etc"로 뭉개서 기존 통계가 오염됨
// ===================================================================
const CH_TAB = process.env.CH_LINK_TAB || "채널링크로그";
const CH_YT_URL = process.env.CH_YT_URL || "https://www.youtube.com/@%EC%9C%A0%EC%A7%84%ED%88%AC%EC%9E%90%EC%84%A0%EB%AC%BC_official";
// key는 링크 주소(/y/키)라 한 번 배포하면 바꾸지 말 것 — 이미 붙인 링크가 죽는다.
// 표시 이름과 목적지는 환경변수로 바꿀 수 있다(재배포 불필요).
const CH_LINKS = {
  kakaopay: { name: process.env.CH_NAME_KAKAOPAY || "카카오페이 · 마이페이지",   url: process.env.CH_URL_KAKAOPAY || CH_YT_URL },
  edu:      { name: process.env.CH_NAME_EDU      || "카카오페이 · 사전교육",     url: process.env.CH_URL_EDU      || CH_YT_URL },
  hubmy:    { name: process.env.CH_NAME_HUBMY    || "옵션허브 · 마이페이지",     url: process.env.CH_URL_HUBMY    || CH_YT_URL },
  hubedu:   { name: process.env.CH_NAME_HUBEDU   || "옵션허브 · 사전교육",       url: process.env.CH_URL_HUBEDU   || CH_YT_URL },
};
const CH_KEYS = Object.keys(CH_LINKS);

// 링크 목록(키·이름·목적지)은 비밀이 아니다(링크 자체가 공개) → 관리자 화면이 비번 없이 목록을 그릴 수 있게 공개
app.get("/api/channel-links/keys", (req, res) => {
  res.json({ ok: true, keys: CH_KEYS.map((k) => ({ k, name: CH_LINKS[k].name, url: CH_LINKS[k].url, video: CH_LINKS[k].video || "" })) });
});

let chBuffer = [];   // {ts, key, vid, ref}

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

// 클릭 → 기록 → 유튜브로 이동
app.get("/y/:key", (req, res) => {
  const key = String(req.params.key || "").toLowerCase();
  const link = CH_LINKS[key];
  // 오타/폐기된 키로 들어와도 사람은 채널로 보낸다(막다른 길 금지). 다만 집계엔 넣지 않는다.
  if (!link) { res.set("Cache-Control", "no-store"); return res.redirect(302, CH_YT_URL); }

  let vid = readCookie(req, "cvid");
  if (!vid) {
    vid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    res.cookie("cvid", vid, { maxAge: 400 * 24 * 3600 * 1000, httpOnly: true, sameSite: "lax", path: "/" });
  }
  try {
    chBuffer.push({
      ts: new Date().toISOString(),
      key,
      vid,
      ref: String(req.get("referer") || "").slice(0, 120),
    });
  } catch (_) {}
  res.set("Cache-Control", "no-store");
  res.redirect(302, link.url);
});

// ===================================================================
//  영상 링크 추적 (알림톡 등 발송용) — 특정 영상으로 보내는 링크의 클릭을 센다
//   - GET /v/:key → 클릭 1건 기록 후 youtu.be/영상ID 로 302
//   - 채널 링크(/y/, 외부 배치)와는 목적이 다르다(영상 자체 성과) → 시트 탭·집계·화면 모두 분리
//     · 시트: 영상링크로그 · 화면: 메인 대시보드(/) 탐색 → 알림톡 링크
//   - env VIDEO_LINKS="키=영상ID=표시명;키2=영상ID2=표시명2" 로 재배포 없이 추가/변경
//     키는 소문자·영숫자만(경로에서 lowercase 처리). 영상ID는 대소문자 구분되니 키로 쓰지 말 것.
//   - 배포한 키는 바꾸지 말 것 — 이미 발송된 알림톡의 링크가 죽는다
//     (키가 가리키는 영상은 POST /api/video-links/update 로 바꿀 수 있다)
// ===================================================================
const VL_TAB = process.env.VIDEO_LINK_TAB || "영상링크로그";
const VL_CFG_TAB = process.env.VIDEO_LINK_CFG_TAB || "영상링크";   // 링크 목록: 키 · 영상ID · 표시명 · 등록일 · 재생목록ID · 구분(라이브) · 삭제
const VL_CFG_HEAD = ["링크키", "영상ID", "표시명", "등록일", "재생목록ID", "구분", "삭제"];
const VL_DEFAULT = "osl1=jdV7XdTCytA=Options Story 1편";
// 링크 목록 = env(기본) + 시트 '영상링크' 탭(대시보드에서 추가한 것). 시트가 우선.
const VL_LINKS = {};
//  list(재생목록ID)를 주면 watch?v=…&list=… 로 보낸다 — 영상이 끝나면 재생목록 다음 편으로 이어진다.
//  (youtu.be 단축 주소는 list 파라미터를 무시하는 앱이 있어 전체 주소를 쓴다)
//  kind: "live" = 시황 라이브 링크(대시보드 '라이브 링크' 탭에서 날짜별로 따로 집계).
//        구분 칸이 비어 있는 옛 행은 표시명에 '라이브'가 있으면 라이브로 본다.
//  deleted: 관리자 페이지에서 지운 링크(시트 G열 "삭제"). 목록·집계에서는 빠지지만 /v/키 주소는 계속 열린다
//           (이미 보낸 알림톡·문자 링크가 죽지 않게). 같은 키는 다시 쓸 수 없다.
function vlAdd(k, vidId, name, created, list, kind, deleted) {
  k = String(k || "").toLowerCase().trim(); vidId = String(vidId || "").trim();
  list = String(list || "").trim();
  if (!k || !vidId || !/^[a-z0-9_-]{2,30}$/.test(k) || !/^[A-Za-z0-9_-]{11}$/.test(vidId)) return false;
  if (list && !/^(PL|UU|OL|RD|LL|FL)[A-Za-z0-9_-]{8,}$/.test(list)) list = "";
  VL_LINKS[k] = {
    k, name: (name || "").trim() || vidId, video: vidId, list,
    url: list ? `https://www.youtube.com/watch?v=${vidId}&list=${list}` : `https://youtu.be/${vidId}`,
    created: created || "",
    kind: String(kind || "").trim() === "live" || (!String(kind || "").trim() && /라이브/.test(name || "")) ? "live" : "",
    deleted: !!deleted,
  };
  return true;
}
for (const item of String(process.env.VIDEO_LINKS || VL_DEFAULT).split(";")) {
  const [k, vidId, name, list] = item.split("=");   // 키=영상ID=표시명[=재생목록ID]
  vlAdd(k, vidId, name, "", list);
}
async function loadVideoLinkCfg() {
  if (!GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  try {
    const sheets = getSheetsClient();
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A2:G` });
    for (const row of r.data.values || []) vlAdd(row[0], row[1], row[2], row[3] || "", row[4] || "", row[5] || "", String(row[6] || "").trim() === "삭제");
  } catch (_) { /* 탭 없음 = env만 사용 */ }
}
loadVideoLinkCfg().catch(() => {});
const vlKeys = () => Object.keys(VL_LINKS).filter((k) => !VL_LINKS[k].deleted).sort((a, b) => (VL_LINKS[b].created || "") < (VL_LINKS[a].created || "") ? -1 : 1);   // 최근 등록이 위
let vlBuffer = [];   // {ts, key, video, vid, ref}

// 링크 추가 (관리자) — 대시보드 '알림톡 링크' 탭에서. 키를 비우면 자동 생성
app.post("/api/video-links", async (req, res) => {
  try {
    const { pw, videoId, name } = req.body || {};
    // 재생목록ID: 그대로 넣어도 되고, 재생목록 주소를 붙여넣어도 뽑아낸다
    let key = String((req.body || {}).key || "").toLowerCase().trim();
    // optionsguide/admin은 '방문 분석' 비밀번호를 쓰므로 둘 중 하나면 통과시킨다(같은 운영자)
    if (!checkPw(pw) && !checkVisitsPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const vidId = String(videoId || "").trim().match(/[A-Za-z0-9_-]{11}/);   // URL을 붙여넣어도 ID만 뽑음
    if (!vidId) return res.status(400).json({ ok: false, error: "영상 ID(11자)를 확인하세요." });
    if (key && !/^[a-z0-9_-]{2,30}$/.test(key)) return res.status(400).json({ ok: false, error: "키는 소문자·숫자·-_ 2~30자만 가능합니다." });
    if (key && VL_LINKS[key]) return res.status(400).json({ ok: false, error: `'${key}'는 이미 쓰는 키입니다.` });
    if (!key) { do { key = "v" + Math.random().toString(36).slice(2, 7); } while (VL_LINKS[key]); }
    const created = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const nm = String(name || "").trim() || vidId[0];
    const listRaw = String((req.body || {}).list || "").trim();
    const list = (listRaw.match(/(?:list=)?((?:PL|UU|OL|RD|LL|FL)[A-Za-z0-9_-]{8,})/) || [])[1] || "";
    if (listRaw && !list) return res.status(400).json({ ok: false, error: "재생목록 ID를 확인하세요 (PL… 로 시작)" });
    // 라이브: 체크했거나, youtube.com/live/… 주소를 붙여넣었거나, 표시명에 '라이브'
    const kRaw = (req.body || {}).kind;
    const kind = kRaw === "live" || kRaw === true || /\/live\//.test(String(videoId || "")) || /라이브/.test(nm) ? "live" : "";
    // 시트에 먼저 쓰고(재시작해도 남게), 성공하면 메모리에 반영
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      const sheets = getSheetsClient();
      await ensureTab(sheets, VL_CFG_TAB, VL_CFG_HEAD);
      await sheets.spreadsheets.values.append({
        spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A:F`, valueInputOption: "RAW",
        requestBody: { values: [[key, vidId[0], nm, created, list, kind || "일반"]] },
      });
    }
    if (!vlAdd(key, vidId[0], nm, created, list, kind || "일반")) return res.status(400).json({ ok: false, error: "값이 올바르지 않습니다." });
    res.json({ ok: true, link: VL_LINKS[key] });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 라이브 여부 바꾸기 (관리자) — 잘못 분류된 링크 고칠 때. 시트 '영상링크' F열에 기록
app.post("/api/video-links/kind", async (req, res) => {
  try {
    const { pw } = req.body || {};
    if (!checkPw(pw) && !checkVisitsPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const key = String((req.body || {}).key || "").toLowerCase().trim();
    const L = VL_LINKS[key];
    if (!L) return res.status(404).json({ ok: false, error: "없는 링크입니다." });
    const kind = (req.body || {}).kind === "live" ? "live" : "";
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      const sheets = getSheetsClient();
      let rows = [];
      try { rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A2:A` })).data.values || []; } catch (_) {}
      const i = rows.findIndex((r) => String(r[0] || "").toLowerCase().trim() === key);
      if (i < 0) return res.status(400).json({ ok: false, error: "환경변수로 등록된 링크는 여기서 바꿀 수 없어요." });
      await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!F${i + 2}`, valueInputOption: "RAW", requestBody: { values: [[kind || "일반"]] } });
    }
    L.kind = kind;
    res.json({ ok: true, key, kind });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 연결 영상 바꾸기 (관리자) — 링크 키(/v/키)는 그대로 두고 보내는 영상만 바꾼다.
//   이미 발송된 링크도 새 영상으로 간다. 지난 클릭 기록은 클릭 당시 영상ID로 남아 있어 섞이지 않는다.
//   시트 '영상링크' 행의 B(영상ID)·C(표시명)·E(재생목록ID)를 고친다. 환경변수로만 있던 링크는 같은 키로 시트에 한 줄 추가(시트가 우선).
app.post("/api/video-links/update", async (req, res) => {
  try {
    const b = req.body || {};
    if (!checkPw(b.pw) && !checkVisitsPw(b.pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const key = String(b.key || "").toLowerCase().trim();
    const L = VL_LINKS[key];
    if (!L) return res.status(404).json({ ok: false, error: "없는 링크입니다." });
    const vidId = (String(b.videoId || "").trim().match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/video\/|^)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/) || [])[1];
    if (!vidId) return res.status(400).json({ ok: false, error: "새 영상의 유튜브 주소나 영상 ID(11자)를 확인하세요." });
    const nm = String(b.name == null ? L.name : b.name).trim() || L.name;
    let list = L.list || "";
    if (b.list !== undefined) {
      const listRaw = String(b.list || "").trim();
      list = (listRaw.match(/(?:list=)?((?:PL|UU|OL|RD|LL|FL)[A-Za-z0-9_-]{8,})/) || [])[1] || "";
      if (listRaw && !list) return res.status(400).json({ ok: false, error: "재생목록 ID를 확인하세요 (PL… 로 시작)" });
    }
    const kindCell = L.kind === "live" ? "live" : "일반";
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      const sheets = getSheetsClient();
      await ensureTab(sheets, VL_CFG_TAB, VL_CFG_HEAD);
      let rows = [];
      try { rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A2:A` })).data.values || []; } catch (_) {}
      // 같은 키가 여러 줄이면 마지막 줄이 적용되므로 마지막 줄을 고친다
      let i = -1; rows.forEach((r, n) => { if (String(r[0] || "").toLowerCase().trim() === key) i = n; });
      if (i >= 0) {
        await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: "RAW", data: [
          { range: `${VL_CFG_TAB}!B${i + 2}:C${i + 2}`, values: [[vidId, nm]] },
          { range: `${VL_CFG_TAB}!E${i + 2}`, values: [[list]] },
        ] } });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A:F`, valueInputOption: "RAW",
          requestBody: { values: [[key, vidId, nm, L.created || "", list, kindCell]] },
        });
      }
    }
    const prev = L.video;
    if (!vlAdd(key, vidId, nm, L.created || "", list, kindCell, L.deleted)) return res.status(400).json({ ok: false, error: "값이 올바르지 않습니다." });
    console.log(`video-link retarget: ${key} ${prev} -> ${vidId}`);
    res.json({ ok: true, link: VL_LINKS[key], prev });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 링크 삭제 (관리자) — optionsguide 관리자 페이지의 '삭제' 버튼에서만 쓴다.
//   시트 '영상링크' 행 G열에 "삭제"를 적어 목록·집계에서 뺀다(행과 클릭 기록은 남김).
//   /v/키 주소는 계속 연결 영상으로 보낸다 — 이미 보낸 알림톡·문자 링크가 죽지 않게.
//   환경변수로만 있던 링크는 같은 키로 시트에 한 줄 추가해 지운다(시트가 우선).
app.post("/api/video-links/delete", async (req, res) => {
  try {
    const b = req.body || {};
    if (!checkPw(b.pw) && !checkVisitsPw(b.pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const key = String(b.key || "").toLowerCase().trim();
    const L = VL_LINKS[key];
    if (!L || L.deleted) return res.status(404).json({ ok: false, error: "없는 링크입니다." });
    const kindCell = L.kind === "live" ? "live" : "일반";
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      const sheets = getSheetsClient();
      await ensureTab(sheets, VL_CFG_TAB, VL_CFG_HEAD);
      let rows = [];
      try { rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A1:G` })).data.values || []; } catch (_) {}
      if (!String((rows[0] || [])[6] || "").trim()) {
        await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!G1`, valueInputOption: "RAW", requestBody: { values: [["삭제"]] } });
      }
      // 같은 키가 여러 줄이면 모두 표시(마지막 줄이 적용되므로 하나만 고치면 다시 살아날 수 있음)
      const idx = [];
      rows.forEach((r, n) => { if (n > 0 && String(r[0] || "").toLowerCase().trim() === key) idx.push(n + 1); });
      if (idx.length) {
        await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: "RAW",
          data: idx.map((rn) => ({ range: `${VL_CFG_TAB}!G${rn}`, values: [["삭제"]] })) } });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId: SHEET_ID, range: `${VL_CFG_TAB}!A:G`, valueInputOption: "RAW",
          requestBody: { values: [[key, L.video, L.name, L.created || "", L.list || "", kindCell, "삭제"]] },
        });
      }
    }
    L.deleted = true;
    console.log(`video-link deleted: ${key} (${L.video})`);
    res.json({ ok: true, key });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/v/:key", (req, res) => {
  const key = String(req.params.key || "").toLowerCase();
  const link = VL_LINKS[key];
  res.set("Cache-Control", "no-store");
  if (!link) return res.redirect(302, CH_YT_URL);   // 모르는 키 → 채널 홈 (막다른 길 금지)
  let vid = readCookie(req, "cvid");
  if (!vid) {
    vid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    res.cookie("cvid", vid, { maxAge: 400 * 24 * 3600 * 1000, httpOnly: true, sameSite: "lax", path: "/" });
  }
  try { vlBuffer.push({ ts: new Date().toISOString(), key, video: link.video, vid, ref: String(req.get("referer") || "").slice(0, 120) }); } catch (_) {}

  // 카톡 인앱 브라우저는 302를 따라가면 유튜브 앱이 아니라 인앱 웹뷰 안에서 열린다.
  // → 카톡일 때만 앱으로 넘기는 페이지를 준다. 그 외(PC·일반 브라우저)는 그대로 302.
  const ua = String(req.get("user-agent") || "");
  if (/KAKAOTALK/i.test(ua)) return res.type("html").send(kakaoOpenPage(link));
  res.redirect(302, link.url);
});

// 카톡 인앱 → 유튜브 앱 열기
//   Android: intent:// (카톡 웹뷰가 처리. 앱 없으면 browser_fallback_url로)
//   iOS:     kakaotalk://web/openExternal 로 시스템에 넘기면 유니버설 링크가 유튜브 앱을 연다
//   둘 다 안 되면 1.5초 뒤 유튜브 웹으로 이동 + 화면의 버튼
function kakaoOpenPage(link) {
  const web = link.url;                                    // https://youtu.be/ID
  const watch = `https://www.youtube.com/watch?v=${link.video}`;
  const intent = `intent://www.youtube.com/watch?v=${link.video}#Intent;scheme=https;package=com.google.android.youtube;S.browser_fallback_url=${encodeURIComponent(watch)};end`;
  const ext = `kakaotalk://web/openExternal?url=${encodeURIComponent(web)}`;
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${link.name}</title>
<style>body{margin:0;font-family:-apple-system,"Noto Sans KR",sans-serif;background:#fff;color:#191f28;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box}
.b{display:inline-block;margin-top:14px;padding:14px 22px;border-radius:12px;background:#ff0000;color:#fff;font-weight:700;text-decoration:none;font-size:16px}
.s{margin-top:10px;font-size:13px;color:#8b95a1}</style></head><body><div>
<div style="font-size:15px;font-weight:700">${link.name}</div>
<div class="s">유튜브 앱으로 여는 중…</div>
<a class="b" id="go" href="${web}">▶ 유튜브에서 열기</a>
<div class="s">앱이 안 열리면 위 버튼을 눌러주세요</div></div>
<script>
(function(){
  var ua=navigator.userAgent, and=/Android/i.test(ua), ios=/iPhone|iPad|iPod/i.test(ua);
  var go=document.getElementById("go");
  var target = and ? ${JSON.stringify(intent)} : ios ? ${JSON.stringify(ext)} : ${JSON.stringify(web)};
  go.href = target;
  var t=setTimeout(function(){ location.href=${JSON.stringify(web)}; }, 1500);
  document.addEventListener("visibilitychange",function(){ if(document.hidden) clearTimeout(t); });
  try{ location.href = target; }catch(e){}
})();
</script></body></html>`;
}

async function flushVideoLinks() {
  if (!vlBuffer.length || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  const batch = vlBuffer; vlBuffer = [];
  try {
    const sheets = getSheetsClient();
    await ensureTab(sheets, VL_TAB, ["타임스탬프", "링크키", "영상ID", "방문자ID", "리퍼러"]);
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${VL_TAB}!A:E`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: batch.map((v) => [v.ts, v.key, v.video || "", v.vid || "", v.ref || ""]) },
    });
  } catch (e) { vlBuffer = batch.concat(vlBuffer); console.log("flushVideoLinks err:", e.message); }
}
setInterval(() => flushVideoLinks().catch(() => {}), 30 * 1000);

// 클릭 기록 초기화 (관리자) — key 지정 시 그 영상만, 없으면 전체. 테스트 클릭 지울 때 씀
app.post("/api/video-links/reset", async (req, res) => {
  try {
    const { pw } = req.body || {};
    const key = String((req.body || {}).key || "").toLowerCase().trim();
    if (!checkPw(pw) && !checkVisitsPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const before = vlBuffer.length;
    vlBuffer = key ? vlBuffer.filter((v) => v.key !== key) : [];
    let removed = before - vlBuffer.length;
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      const sheets = getSheetsClient();
      let rows = [];
      try { rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_TAB}!A2:E` })).data.values || []; } catch (_) {}
      const keep = key ? rows.filter((r) => String(r[1] || "").toLowerCase() !== key) : [];
      removed += rows.length - keep.length;
      if (rows.length) {
        await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${VL_TAB}!A2:E` });
        if (keep.length) await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${VL_TAB}!A2`, valueInputOption: "RAW", requestBody: { values: keep } });
      }
    }
    res.json({ ok: true, removed });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 메인 대시보드용 집계 (공개 — 대시보드 다른 읽기 API와 동일)
//   링크별: 총 클릭 · 순클릭 · 오늘/어제 클릭 · 일별 · 시간대별(KST)
app.get("/api/video-links", async (req, res) => {
  try {
    const from = String(req.query.from || "2000-01-01");
    const to = String(req.query.to || "2999-12-31");
    let rows = [];
    try {
      const sheets = getSheetsClient();
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${VL_TAB}!A2:E` });
      rows = r.data.values || [];
    } catch (_) { /* 탭 없음 = 아직 클릭 0 */ }
    const all = rows.map((x) => ({ ts: x[0], key: x[1], vid: x[3] })).concat(vlBuffer);

    // 날짜·시간은 한국시간 기준(ts는 UTC ISO)
    const kst = (ts) => { const t = Date.parse(ts); if (isNaN(t)) return null; const d = new Date(t + 9 * 3600 * 1000); return { d: d.toISOString().slice(0, 10), h: String(d.getUTCHours()).padStart(2, "0") }; };
    const today = kst(new Date().toISOString()).d;
    const yday = kst(new Date(Date.now() - 86400000).toISOString()).d;

    const links = {};
    const keys = vlKeys();
    keys.forEach((k) => { links[k] = { k, name: VL_LINKS[k].name, video: VL_LINKS[k].video, list: VL_LINKS[k].list || "", url: VL_LINKS[k].url, link: `/v/${k}`, created: VL_LINKS[k].created || "", kind: VL_LINKS[k].kind || "",
      total: 0, unique: 0, today: 0, yday: 0, first: "", last: "", byDate: {}, byHour: {}, byDateHour: {}, _v: new Set(), _anon: 0 }; });
    for (const v of all) {
      const L = links[v.key]; if (!L) continue;
      const t = kst(v.ts); if (!t) continue;
      if (t.d === today) L.today++;      // 오늘·어제는 조회 기간과 무관하게 항상
      if (t.d === yday) L.yday++;
      if (t.d < from || t.d > to) continue;
      L.total++;
      if (v.vid) L._v.add(v.vid); else L._anon++;
      L.byDate[t.d] = (L.byDate[t.d] || 0) + 1;
      L.byHour[t.h] = (L.byHour[t.h] || 0) + 1;
      L.byDateHour[t.d] = L.byDateHour[t.d] || {}; L.byDateHour[t.d][t.h] = (L.byDateHour[t.d][t.h] || 0) + 1;   // 날짜별 시간대
      if (!L.first || t.d < L.first) L.first = t.d;
      if (!L.last || t.d > L.last) L.last = t.d;
    }
    const out = keys.map((k) => { const L = links[k]; L.unique = L._v.size + L._anon; delete L._v; delete L._anon; return L; });
    res.json({ ok: true, from, to, today, links: out });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 버퍼 → 시트 일괄 기록 (30초 간격). 실패 시 버퍼 복원
async function flushChLinks() {
  if (!chBuffer.length || !GOOGLE_SERVICE_ACCOUNT || !SHEET_ID) return;
  const batch = chBuffer; chBuffer = [];
  try {
    const sheets = getSheetsClient();
    await ensureTab(sheets, CH_TAB, ["타임스탬프", "링크키", "방문자ID", "리퍼러"]);
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${CH_TAB}!A:D`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: batch.map((v) => [v.ts, v.key, v.vid || "", v.ref || ""]) },
    });
  } catch (e) { chBuffer = batch.concat(chBuffer); console.log("flushChLinks err:", e.message); }
}
setInterval(() => flushChLinks().catch(() => {}), 30 * 1000);

// 관리자: 링크별·날짜별 클릭수 집계
app.get("/api/channel-links", async (req, res) => {
  try {
    if (!checkVisitsPw(req.query.pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    const from = String(req.query.from || "2000-01-01");
    const to = String(req.query.to || "2999-12-31");
    let rows = [];
    try {
      const sheets = getSheetsClient();
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CH_TAB}!A2:D` });
      rows = r.data.values || [];
    } catch (_) { /* 탭 없음 = 아직 클릭 0 */ }
    // 아직 시트에 안 내려간 버퍼도 합산 (실시간 정확도)
    const all = rows.map((x) => ({ ts: x[0], key: x[1], vid: x[2] })).concat(chBuffer);

    const totals = {}, vidSet = {}, anon = {};
    CH_KEYS.forEach((k) => { totals[k] = 0; vidSet[k] = new Set(); anon[k] = 0; });
    const byDate = {}, byDateVid = {}, byDateAnon = {}, byMonth = {}, byHour = {};
    const allVid = new Set(); let allAnon = 0, total = 0;

    for (const v of all) {
      if (!v.ts) continue;
      const d = String(v.ts).slice(0, 10);
      if (d < from || d > to) continue;
      const k = v.key;
      if (!CH_KEYS.includes(k)) continue;
      const m = d.slice(0, 7);
      total++; totals[k]++;
      // 시간대(한국시간 0~23시). ts는 UTC ISO → +9h 후 시간만 취함
      const tms = Date.parse(v.ts);
      if (!isNaN(tms)) {
        const hh = String(new Date(tms + 9 * 3600 * 1000).getUTCHours()).padStart(2, "0");
        byHour[hh] = byHour[hh] || {}; byHour[hh][k] = (byHour[hh][k] || 0) + 1;
      }
      if (v.vid) { vidSet[k].add(v.vid); allVid.add(v.vid); } else { anon[k]++; allAnon++; }

      byDate[d] = byDate[d] || {}; byDate[d][k] = (byDate[d][k] || 0) + 1;
      byDateVid[d] = byDateVid[d] || {}; byDateVid[d][k] = byDateVid[d][k] || new Set();
      byDateAnon[d] = byDateAnon[d] || {};
      if (v.vid) byDateVid[d][k].add(v.vid); else byDateAnon[d][k] = (byDateAnon[d][k] || 0) + 1;

      byMonth[m] = byMonth[m] || {};
      byMonth[m][k] = byMonth[m][k] || { c: 0, vids: new Set(), anon: 0 };
      byMonth[m][k].c++; if (v.vid) byMonth[m][k].vids.add(v.vid); else byMonth[m][k].anon++;
    }

    const uniques = {}; CH_KEYS.forEach((k) => (uniques[k] = vidSet[k].size + anon[k]));
    const byDateU = {};
    Object.keys(byDate).forEach((d) => {
      byDateU[d] = {};
      CH_KEYS.forEach((k) => {
        const s = byDateVid[d] && byDateVid[d][k];
        byDateU[d][k] = (s ? s.size : 0) + ((byDateAnon[d] && byDateAnon[d][k]) || 0);
      });
    });
    const monthly = Object.keys(byMonth).sort().map((m) => {
      const rec = { month: m, clicks: {}, uniques: {}, total: 0 };
      CH_KEYS.forEach((k) => {
        const a = byMonth[m][k];
        rec.clicks[k] = a ? a.c : 0;
        rec.uniques[k] = a ? a.vids.size + a.anon : 0;
        rec.total += rec.clicks[k];
      });
      return rec;
    });

    res.json({
      ok: true, from, to,
      keys: CH_KEYS.map((k) => ({ k, name: CH_LINKS[k].name, url: CH_LINKS[k].url, video: CH_LINKS[k].video || "" })),
      totals, uniques, total, uTotal: allVid.size + allAnon,
      byDate, byDateU, monthly, byHour,
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ===================================================================
//  옵션 링크허브 설정 (배경/폰트/앰블럼/메뉴) — 공개 GET, 관리자 POST
//  저장: "허브설정" 탭 key-value (이미지는 커서 셀 분리 저장, 셀당 5만자 한도)
// ===================================================================
const HUB_TAB = process.env.HUB_TAB || "허브설정";
const HUB_DEFAULT = {
  bg: { type: "gradient", c1: "#4b45d1", c2: "#6d6ef0", c3: "#9294f7", angle: 313 },
  font: "noto",
  title: "유진투자선물",
  subtitle: "유진투자선물 공식 링크 허브",
  emblem: "",
  sepDivider: false,
  sepSoft: false,
  cards: [
    { id: "sihwang", title: "시황", desc: "데일리 옵션 마켓 시황", url: "https://eugeneoptions.pages.dev/?s=1", icon: "chart", tint: "#f59e0b", opacity: 12, cardBg: "#ffffff", textColor: "#ffffff", cardStyle: "fill", imgOpacity: 100, rotY: 0, rotX: 0, img: "" },
    { id: "youtube", title: "유튜브", desc: "옵션 개념·전략 영상", url: "https://www.youtube.com/@유진투자선물_official", icon: "youtube", tint: "#ef4444", opacity: 12, cardBg: "#ffffff", textColor: "#ffffff", cardStyle: "fill", imgOpacity: 100, rotY: 0, rotX: 0, img: "" },
    { id: "guide", title: "가이드북", desc: "미국주식옵션 입문", url: "https://options.eugenefutures.com/usoguide/index.html", icon: "book", tint: "#0ea5e9", opacity: 12, cardBg: "#ffffff", textColor: "#ffffff", cardStyle: "fill", imgOpacity: 100, rotY: 0, rotX: 0, img: "" },
    { id: "blog", title: "블로그", desc: "옵션 기초 개념·용어", url: "https://blog.naver.com/eugenefutures", icon: "feather", tint: "#10b981", opacity: 12, cardBg: "#ffffff", textColor: "#ffffff", cardStyle: "fill", imgOpacity: 100, rotY: 0, rotX: 0, img: "" },
    { id: "edu", title: "사전교육 · 모의거래", desc: "거래 전 필수 · 무료", url: "https://options.eugenefutures.com/wts/works/MK_0001", icon: "grad", tint: "#475569", opacity: 12, cardBg: "#ffffff", textColor: "#ffffff", cardStyle: "fill", imgOpacity: 100, rotY: 0, rotX: 0, img: "" },
  ],
};

// 서버 메모리 캐시: 방문마다 시트를 읽지 않도록(느림) 60초간 재사용. 저장(POST) 시 무효화.
let hubCache = { at: 0, config: null };
const HUB_CACHE_MS = 60 * 1000;

app.get("/api/hub-config", async (req, res) => {
  try {
    const now = Date.now();
    if (hubCache.config && (now - hubCache.at) < HUB_CACHE_MS) {
      res.set("Cache-Control", "public, max-age=20");
      return res.json({ ok: true, config: hubCache.config });
    }
    let config = HUB_DEFAULT;
    if (GOOGLE_SERVICE_ACCOUNT && SHEET_ID) {
      try {
        const sheets = getSheetsClient();
        const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${HUB_TAB}!A:B` });
        const rows = r.data.values || [];
        const map = {};
        rows.forEach((x) => { if (x && x[0]) map[x[0]] = x[1] || ""; });
        if (map.meta) {
          const meta = JSON.parse(map.meta);
          meta.emblem = map.img_emblem || "";
          (meta.cards || []).forEach((c) => { c.img = map["img_" + c.id] || ""; });
          config = meta;
        }
      } catch (_) { /* 탭 없음/파싱 실패 → 기본값 */ }
    }
    hubCache = { at: now, config };
    res.set("Cache-Control", "public, max-age=20");
    res.json({ ok: true, config });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post("/api/hub-config", async (req, res) => {
  try {
    const { pw, config } = req.body || {};
    if (!checkVisitsPw(pw)) return res.status(401).json({ ok: false, error: "비밀번호가 올바르지 않습니다." });
    if (!config || typeof config !== "object") return res.status(400).json({ ok: false, error: "config 없음" });
    const emblem = String(config.emblem || "");
    const cards = Array.isArray(config.cards) ? config.cards : [];
    const tooBig = [emblem, ...cards.map((c) => String(c.img || ""))].find((s) => s.length > 49000);
    if (tooBig) return res.status(413).json({ ok: false, error: "이미지가 너무 큽니다. 더 작은 파일이나 이미지 URL을 사용하세요." });
    const meta = {
      bg: config.bg || HUB_DEFAULT.bg,
      font: config.font || "noto",
      title: String(config.title || ""),
      subtitle: String(config.subtitle || ""),
      sepDivider: !!config.sepDivider,
      sepSoft: !!config.sepSoft,
      cards: cards.map((c) => ({
        id: String(c.id || "").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 24) || ("c" + Math.random().toString(36).slice(2, 8)),
        title: String(c.title || ""), desc: String(c.desc || ""), url: String(c.url || ""),
        urlYoutube: String(c.urlYoutube || ""), urlInstagram: String(c.urlInstagram || ""),
        icon: String(c.icon || "link"), tint: String(c.tint || "#6366f1"), opacity: Math.max(0, Math.min(100, Number(c.opacity) || 0)),
        cardBg: String(c.cardBg || "#ffffff"), textColor: String(c.textColor || "#ffffff"),
        cardStyle: ["fill", "outline", "none"].indexOf(c.cardStyle) >= 0 ? c.cardStyle : "fill",
        imgOpacity: c.imgOpacity == null ? 100 : Math.max(0, Math.min(100, Number(c.imgOpacity) || 0)),
        rotY: Math.max(-180, Math.min(180, Number(c.rotY) || 0)),
        rotX: Math.max(-90, Math.min(90, Number(c.rotX) || 0)),
      })),
    };
    const values = [["meta", JSON.stringify(meta)], ["img_emblem", emblem]];
    meta.cards.forEach((c, i) => values.push(["img_" + c.id, String((cards[i] && cards[i].img) || "")]));
    const sheets = getSheetsClient();
    await ensureTabExists(sheets, HUB_TAB);
    await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `${HUB_TAB}!A:B` });
    await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${HUB_TAB}!A1`, valueInputOption: "RAW", requestBody: { values } });
    hubCache = { at: 0, config: null };   // 저장 즉시 캐시 무효화
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 대시보드 실행 중: http://localhost:${PORT}`));
