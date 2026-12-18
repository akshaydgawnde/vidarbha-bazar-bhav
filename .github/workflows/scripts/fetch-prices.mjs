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

      const latest = hits.map((h) => h.date).sort().pop();
      const day = hits.filter((h) => h.date === latest);
      const modal = Math.round(day.reduce((s, h) => s + h.modal, 0) / day.length);

      out[districtId] ??= {};
      out[districtId][cropId] = {
        date: latest,
        markets: [...new Set(day.map((h) => h.market))],
        min: Math.min(...day.map((h) => h.min)),
        max: Math.max(...day.map((h) => h.max)),
        modal,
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

const fresh = build(rows);
if (!Object.keys(fresh).length) {
  console.error("No matching Vidarbha rows found; keeping the existing file.");
  process.exit(1);
}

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
