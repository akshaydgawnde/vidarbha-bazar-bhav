// Fetches daily mandi prices (Agmarknet via data.gov.in) for Vidarbha
// and writes public/prices.json. Runs in GitHub Actions; the API key
// comes from the DATA_GOV_API_KEY secret and never reaches the browser.
import { readFile, writeFile, mkdir } from "node:fs/promises";

const API_KEY = process.env.DATA_GOV_API_KEY;
if (!API_KEY) {
  console.error("DATA_GOV_API_KEY is not set.");
  process.exit(1);
}

const RESOURCE = "9ef84268-d588-465a-a308-a864a43d0070";
const OUT = "public/prices.json";

// A district/crop with no fresh price keeps its last known price for this many days
const MAX_STALE_DAYS = 14;

const DISTRICTS = {
  akola: ["akola"],
  amravati: ["amravati", "amaravati"],
  yavatmal: ["yavatmal", "yeotmal"],
  nagpur: ["nagpur"],
  wardha: ["wardha"],
  buldhana: ["buldhana", "buldana"],
};

const CROPS = {
  cotton: (c) => /^cotton/i.test(c),
  soybean: (c) => /^soy?a?bean/i.test(c),
  orange: (c) => /^orange/i.test(c),
  tur: (c) => /arhar|tur\b|red gram/i.test(c),
  gram: (c) => /bengal gram|^gram|chana/i.test(c),
};

const PAGE = 500;
const MAX_PAGES = 20;

async function fetchMaharashtra() {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`https://api.data.gov.in/resource/${RESOURCE}`);
    url.searchParams.set("api-key", API_KEY);
    url.searchParams.set("format", "json");
    url.searchParams.set("limit", String(PAGE));
    url.searchParams.set("offset", String(page * PAGE));
    url.searchParams.set("filters[state.keyword]", "Maharashtra");

    const res = await fetch(url);
    if (!res.ok) throw new Error(`API error ${res.status}`);
    const json = await res.json();
    const batch = json.records ?? [];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return rows;
}

const num = (v) => {
  const n = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

const avg = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;

// "18/12/2026" -> "2026-12-18"
const isoDate = (d) => {
  const m = String(d ?? "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

function build(rows) {
  const out = {};
  for (const [districtId, names] of Object.entries(DISTRICTS)) {
    const inDistrict = rows.filter((r) =>
      names.includes(String(r.district ?? "").trim().toLowerCase())
    );
    for (const [cropId, match] of Object.entries(CROPS)) {
      const hits = inDistrict
        .filter((r) => match(String(r.commodity ?? "")))
        .map((r) => ({
          date: isoDate(r.arrival_date),
          market: String(r.market ?? "").trim(),
          min: num(r.min_price),
          max: num(r.max_price),
          modal: num(r.modal_price),
        }))
        .filter((r) => r.date && r.min && r.max && r.modal);
      if (!hits.length) continue;

      // keep only the latest date available for this district + crop
      const latest = hits.map((h) => h.date).sort().pop();
      const day = hits.filter((h) => h.date === latest);

      // one price per market (a market can report several varieties)
      const byMarket = new Map();
      for (const h of day) {
        const m = byMarket.get(h.market) ?? { mins: [], maxs: [], modals: [] };
        m.mins.push(h.min);
        m.maxs.push(h.max);
        m.modals.push(h.modal);
        byMarket.set(h.market, m);
      }
      const marketPrices = [...byMarket.entries()]
        .map(([market, m]) => ({
          market,
          min: Math.min(...m.mins),
          max: Math.max(...m.maxs),
          modal: Math.round(avg(m.modals)),
        }))
        .sort((a, b) => b.modal - a.modal); // highest modal price first

      out[districtId] ??= {};
      out[districtId][cropId] = {
        date: latest,
        markets: marketPrices.map((m) => m.market),
        min: Math.min(...marketPrices.map((m) => m.min)),
        max: Math.max(...marketPrices.map((m) => m.max)),
        modal: Math.round(avg(marketPrices.map((m) => m.modal))),
        marketPrices,
      };
    }
  }
  return out;
}

async function loadPrevious() {
  try {
    return JSON.parse(await readFile(OUT, "utf8")).districts ?? {};
  } catch {
    return {};
  }
}

const rows = await fetchMaharashtra();
console.log(`Fetched ${rows.length} Maharashtra rows`);
// ---- All crops, every APMC, per district -> public/apmc-prices.json
{
  const acc = {};
  for (const r of rows) {
    const districtId = Object.keys(DISTRICTS).find((id) =>
      DISTRICTS[id].includes(String(r.district ?? "").trim().toLowerCase())
    );
    if (!districtId) continue;
    const date = isoDate(r.arrival_date);
    const min = num(r.min_price), max = num(r.max_price), modal = num(r.modal_price);
    const market = String(r.market ?? "").trim();
    const commodity = String(r.commodity ?? "").trim();
    if (!date || !min || !max || !modal || !market || !commodity) continue;

    const slot = (((acc[districtId] ??= {})[market] ??= {})[commodity] ??= {
      date, mins: [], maxs: [], modals: [],
    });
    if (date > slot.date) {
      slot.date = date; slot.mins = []; slot.maxs = []; slot.modals = [];
    }
    if (date === slot.date) {
      slot.mins.push(min); slot.maxs.push(max); slot.modals.push(modal);
    }
  }

  const allOut = {};
  for (const [d, markets] of Object.entries(acc)) {
    for (const [market, crops] of Object.entries(markets)) {
      for (const [commodity, s] of Object.entries(crops)) {
        (((allOut[d] ??= {})[market]) ??= {})[commodity] = {
          date: s.date,
          min: Math.min(...s.mins),
          max: Math.max(...s.maxs),
          modal: Math.round(avg(s.modals)),
        };
      }
    }
  }
  await mkdir("public", { recursive: true });
  await writeFile(
    "public/apmc-prices.json",
    JSON.stringify({
      updatedAt: new Date().toISOString(),
      source: "Agmarknet via data.gov.in",
      districts: allOut,
    }) + "\n"
  );
  console.log("Wrote public/apmc-prices.json");
}

const fresh = build(rows);
if (!Object.keys(fresh).length) {
  console.error("No matching Vidarbha rows found; keeping the existing file.");
  process.exit(1);
}

// Trend arrows need yesterday's numbers: when the date moves forward,
// the old "current" values become "prev".
const old = await loadPrevious();
for (const [d, crops] of Object.entries(fresh)) {
  for (const [c, cur] of Object.entries(crops)) {
    const o = old?.[d]?.[c];
    if (o && o.date !== cur.date) {
      cur.prevMin = o.min;
      cur.prevMax = o.max;
      cur.prevModal = o.modal;
    } else if (o && o.date === cur.date) {
      cur.prevMin = o.prevMin;
      cur.prevMax = o.prevMax;
      cur.prevModal = o.prevModal;
    }
  }
}

// Keep the last known price (with its own date) for any district/crop
// the feed has nothing for today, unless it is too old.
let carried = 0;
for (const [d, crops] of Object.entries(old)) {
  for (const [c, o] of Object.entries(crops)) {
    if (fresh[d]?.[c]) continue;
    const ageDays = (Date.now() - new Date(o.date).getTime()) / 86400000;
    if (Number.isFinite(ageDays) && ageDays <= MAX_STALE_DAYS) {
      fresh[d] ??= {};
      fresh[d][c] = o;
      carried++;
    }
  }
}
console.log(`Carried forward ${carried} older district/crop prices`);
// ---- Price history (last 30 reports per district/crop) -> public/price-history.json
{
  const HISTORY_FILE = "public/price-history.json";
  const MAX_POINTS = 30;
  let hist = {};
  try {
    hist = JSON.parse(await readFile(HISTORY_FILE, "utf8")).districts ?? {};
  } catch {}

  for (const [d, crops] of Object.entries(fresh)) {
    for (const [c, e] of Object.entries(crops)) {
      const list = ((hist[d] ??= {})[c] ??= []);
      const point = { date: e.date, min: e.min, max: e.max, modal: e.modal };
      const i = list.findIndex((p) => p.date === e.date);
      if (i >= 0) list[i] = point;
      else list.push(point);
      list.sort((a, b) => a.date.localeCompare(b.date));
      if (list.length > MAX_POINTS) list.splice(0, list.length - MAX_POINTS);
    }
  }

  await writeFile(
    HISTORY_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), districts: hist }) + "\n"
  );
  console.log("Wrote public/price-history.json");
}
await mkdir("public", { recursive: true });
await writeFile(
  OUT,
  JSON.stringify(
    {
      updatedAt: new Date().toISOString(),
      source: "Agmarknet via data.gov.in",
      districts: fresh,
    },
    null,
    2
  ) + "\n"
);
console.log(`Wrote ${OUT}`);
