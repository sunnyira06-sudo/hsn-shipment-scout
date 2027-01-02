import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 8787;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json());

const BASE = "https://comtradeapi.un.org";
const API_KEY = process.env.UN_COMTRADE_API_KEY || "";
const CACHE_TTL_MS = 15 * 60 * 1000;
const MIN_REQUEST_GAP_MS = 1100;
const MAX_RETRIES = 4;
const cache = new Map();
const inFlight = new Map();
let reporterReferenceCache = { fetchedAt: 0, byIso3: new Map() };
let partnerReferenceCache = { fetchedAt: 0, byCode: new Map() };

async function getComtradePartnerNames() {
  const now = Date.now();
  if (now - partnerReferenceCache.fetchedAt > 24 * 60 * 60 * 1000 || partnerReferenceCache.byCode.size === 0) {
    const response = await fetch("https://comtradeapi.un.org/files/v1/app/reference/partnerAreas.json");
    if (!response.ok) throw new Error("Unable to load UN Comtrade partner reference (HTTP " + response.status + ").");
    const body = await response.json();
    const items = Array.isArray(body) ? body : (body.results || []);
    const byCode = new Map();
    for (const item of items) {
      const code = Number(item.PartnerCode ?? item.id);
      const name = String(item.PartnerDesc || item.text || "").trim();
      if (Number.isFinite(code) && name) byCode.set(code, name);
    }
    partnerReferenceCache = { fetchedAt: now, byCode };
  }
  return partnerReferenceCache.byCode;
}

async function getComtradeReporterCode(iso3) {
  const now = Date.now();
  if (now - reporterReferenceCache.fetchedAt > 24 * 60 * 60 * 1000 || reporterReferenceCache.byIso3.size === 0) {
    const response = await fetch("https://comtradeapi.un.org/files/v1/app/reference/Reporters.json");
    if (!response.ok) throw new Error(`Unable to load UN Comtrade reporter reference (HTTP ${response.status}).`);
    const body = await response.json();
    const byIso3 = new Map();
    for (const item of (body.results || [])) {
      if (item.isGroup || item.entryExpiredDate) continue;
      const key = String(item.reporterCodeIsoAlpha3 || "").trim().toUpperCase();
      if (key) byIso3.set(key, Number(item.reporterCode));
    }
    reporterReferenceCache = { fetchedAt: now, byIso3 };
  }
  const code = reporterReferenceCache.byIso3.get(String(iso3).trim().toUpperCase());
  if (!code) throw new Error(`UN Comtrade reporter code was not found for country ISO code ${iso3}.`);
  return code;
}
let lastUpstreamRequestAt = 0;
let requestQueue = Promise.resolve();

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function pacedFetch(url) {
  const run = async () => {
    const gap = MIN_REQUEST_GAP_MS - (Date.now() - lastUpstreamRequestAt);
    if (gap > 0) await wait(gap);
    let attempt = 0;
    while (true) {
      lastUpstreamRequestAt = Date.now();
      const response = await fetch(url, {
        headers: {
          Accept: "application/json",
          ...(API_KEY ? { "Ocp-Apim-Subscription-Key": API_KEY } : {})
        }
      });
      if (response.status !== 429 || attempt >= MAX_RETRIES) {
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          const error = new Error(`UN Comtrade returned HTTP ${response.status}. ${detail.slice(0, 220)}`);
          error.status = response.status;
          throw error;
        }
        return response.json();
      }
      const retryHeader = Number(response.headers.get("Retry-After"));
      const bodyText = await response.text().catch(() => "");
      const bodyDelay = bodyText.match(/try again in (\d+(?:\.\d+)?) seconds?/i);
      const delay = Number.isFinite(retryHeader) && retryHeader > 0
        ? retryHeader * 1000
        : bodyDelay ? Number(bodyDelay[1]) * 1000 : Math.min(1500 * (2 ** attempt), 12000);
      attempt += 1;
      await wait(delay + 250);
    }
  };
  const task = requestQueue.then(run, run);
  requestQueue = task.catch(() => {});
  return task;
}

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.createdAt > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return item.value;
}

function saveCache(key, value) {
  if (cache.size >= 500) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, { value, createdAt: Date.now() });
}

app.get("/api/research", async (req, res) => {
  const { reporterCode, reporterName, reporterISO, hsCode, startYear, endYear } = req.query;
  const code = String(hsCode || "");
  if (!/^\d{4}(?:\d{2}){0,2}$/.test(code)) {
    return res.status(400).json({ error: "Enter a valid 4-, 6- or 8-digit HS code." });
  }
  if (!/^\d+$/.test(String(reporterCode || ""))) {
    return res.status(400).json({ error: "Select a valid reporting country." });
  }
  let resolvedReporterCode = String(reporterCode);
  if (reporterISO) {
    if (!/^[A-Za-z]{3}$/.test(String(reporterISO))) return res.status(400).json({ error: "Invalid reporter ISO-3 country code." });
    try { resolvedReporterCode = String(await getComtradeReporterCode(reporterISO)); }
    catch (error) { return res.status(502).json({ error: error.message }); }
  }
  if (code.length === 8 && !API_KEY) {
    return res.status(503).json({ error: "Eight-digit tariff-line searches require your UN Comtrade API key. Add it to Render as UN_COMTRADE_API_KEY, then redeploy." });
  }
  const start = Number(startYear), end = Number(endYear);
  const currentYear = new Date().getUTCFullYear();
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 2000 || end > currentYear || start > end || end - start > 9) {
    return res.status(400).json({ error: "Choose a valid period of up to 10 years." });
  }

  const periods = Array.from({ length: end - start + 1 }, (_, i) => start + i).join(",");
  const cacheKey = [resolvedReporterCode, code, start, end, API_KEY ? "keyed" : "preview"].join("|");
  const cached = getCached(cacheKey);
  if (cached) return res.json({ ...cached, cache: "hit" });
  if (inFlight.has(cacheKey)) {
    try { return res.json({ ...(await inFlight.get(cacheKey)), cache: "coalesced" }); }
    catch (error) { return res.status(error.status || 502).json({ error: error.message }); }
  }

  const job = (async () => {
    const tariffline = code.length === 8;
    const endpoint = API_KEY
      ? (tariffline ? "/data/v1/getTariffline/C/A/HS" : "/data/v1/get/C/A/HS")
      : "/public/v1/preview/C/A/HS";
    async function fetchFlow(flowCode, partnerCode) {
      const params = new URLSearchParams({
        reporterCode: resolvedReporterCode,
        period: periods,
        cmdCode: code,
        flowCode
      });
      if (partnerCode !== undefined) params.set("partnerCode", partnerCode);
      if (API_KEY && tariffline) params.set("maxRecords", "100000");
      const url = BASE + endpoint + "?" + params.toString();
      const body = await pacedFetch(url);
      return { rows: Array.isArray(body.data) ? body.data : [], count: body.count ?? 0, url };
    }

    // Keep the four upstream calls sequential to avoid bursts and 429 responses.
    const importsTotal = await fetchFlow("M", "0");
    const exportsTotal = await fetchFlow("X", "0");
    const importsPartners = await fetchFlow("M");
    const exportsPartners = await fetchFlow("X");

    const partnerNames = await getComtradePartnerNames();
    const clean = (r) => ({
      year: Number(String(r.period).slice(0, 4)),
      period: r.period,
      flow: r.flowCode,
      partnerCode: r.partnerCode,
      partner: r.partnerDesc || (Number(r.partnerCode) === 0 ? "World" : partnerNames.get(Number(r.partnerCode)) || "Unmapped partner (" + r.partnerCode + ")"),
      hsCode: r.cmdCode,
      product: r.cmdDesc || `HS ${r.cmdCode}`,
      tradeValue: Number(r.primaryValue) || 0,
      netWeight: r.netWgt == null ? null : Number(r.netWgt),
      quantity: r.qty == null ? null : Number(r.qty),
      quantityUnit: r.qtyUnitAbbr || null,
      reporter: r.reporterDesc || reporterName
    });
    const totals = [...importsTotal.rows.map(clean), ...exportsTotal.rows.map(clean)];
    const partnerRows = [...importsPartners.rows.map(clean), ...exportsPartners.rows.map(clean)]
      .filter(r => Number(r.partnerCode) !== 0 && Number.isFinite(r.tradeValue));
    // Remove only exact duplicate observations returned by the upstream API.
    // Keep distinct years, partners, flows, periods, and values intact.
    const seenPartnerObservations = new Set();
    const partners = partnerRows.filter(r => {
      const fingerprint = [
        r.year, r.period, r.flow, r.partnerCode, r.hsCode,
        r.tradeValue, r.quantity, r.netWeight, r.quantityUnit
      ].join("|");
      if (seenPartnerObservations.has(fingerprint)) return false;
      seenPartnerObservations.add(fingerprint);
      return true;
    }).sort((a, b) => b.tradeValue - a.tradeValue);
    const result = {
      reporterName,
      reporterCode: Number(resolvedReporterCode),
      hsCode: code,
      startYear: start,
      endYear: end,
      totals,
      partners,
      source: tariffline ? "UN Comtrade tariff-line API" : API_KEY ? "UN Comtrade authenticated API" : "UN Comtrade public preview API",
      sourceUrls: [...new Set([importsTotal.url, exportsTotal.url, importsPartners.url, exportsPartners.url])],
      retrievedAt: new Date().toISOString(),
      cache: "miss",
      limits: {
        previewRowsPerCall: API_KEY ? null : 500,
        note: API_KEY
          ? (tariffline ? "Eight-digit results depend on whether the reporting country publishes tariff-line data at this level." : "Authenticated UN Comtrade trade data.")
          : "Public preview is limited to 500 records per request. Add an API key in Render for authenticated access and tariff-line searches."
      }
    };
    saveCache(cacheKey, result);
    return result;
  })();

  inFlight.set(cacheKey, job);
  try {
    res.json(await job);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Unable to retrieve data from UN Comtrade." });
  } finally {
    inFlight.delete(cacheKey);
  }
});


const CENSUS_API_KEY = process.env.CENSUS_API_KEY || "";

app.get("/api/census-check", async (req, res) => {
  if (!CENSUS_API_KEY) {
    return res.status(503).json({ ok: false, error: "CENSUS_API_KEY is not configured in Render." });
  }
  const code = String(req.query.hsCode || "850440");
  const year = String(req.query.year || "2025");
  if (!/^(?:\d{4}|\d{6}|\d{10})$/.test(code)) {
    return res.status(400).json({ ok: false, error: "Invalid Census code received by server.", receivedCode: code, receivedLength: code.length, query: req.query });
  }
  if (!/^20\d{2}$/.test(year)) {
    return res.status(400).json({ ok: false, error: "Enter a four-digit year." });
  }
  async function check(flow) {
    const isImport = flow === "imports";
    const url = new URL(`https://api.census.gov/data/timeseries/intltrade/${flow}/hs`);
    url.searchParams.set("get", isImport
      ? "I_COMMODITY,I_COMMODITY_LDESC,CTY_CODE,CTY_NAME,GEN_VAL_MO"
      : "E_COMMODITY,E_COMMODITY_LDESC,CTY_CODE,CTY_NAME,ALL_VAL_MO");
    url.searchParams.set("time", `${year}-01`);
    url.searchParams.set(isImport ? "I_COMMODITY" : "E_COMMODITY", code);
    url.searchParams.set("key", CENSUS_API_KEY);
    const response = await fetch(url);
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`Census ${flow} API returned HTTP ${response.status}: ${text.slice(0, 180)}`);
      error.status = response.status;
      throw error;
    }
    let rows;
    try { rows = JSON.parse(text); } catch { throw new Error("Census returned an unreadable response."); }
    return { rows: Array.isArray(rows) ? Math.max(0, rows.length - 1) : 0, sample: Array.isArray(rows) ? rows.slice(0, 3) : [], endpoint: url.origin + url.pathname };
  }
  try {
    const imports = await check("imports");
    const exports = await check("exports");
    res.json({ ok: true, source: "US Census Bureau", hsCode: code, year, imports, exports, note: "Connection test uses January only. Full integration will retrieve all requested months and preserve source-specific reporting." });
  } catch (error) {
    res.status(error.status || 502).json({ ok: false, error: error.message });
  }
});


const censusResearchCache = new Map();
const censusResearchInFlight = new Map();
const CENSUS_RESEARCH_TTL = 15 * 60 * 1000;

async function censusFetchMonth(flow, code, period) {
  const isImport = flow === "M";
  const url = new URL(`https://api.census.gov/data/timeseries/intltrade/${isImport ? "imports" : "exports"}/hs`);
  url.searchParams.set("get", isImport
    ? "CTY_CODE,CTY_NAME,I_COMMODITY,I_COMMODITY_LDESC,GEN_VAL_MO"
    : "CTY_CODE,CTY_NAME,E_COMMODITY,E_COMMODITY_LDESC,ALL_VAL_MO");
  url.searchParams.set("time", period);
  url.searchParams.set("SUMMARY_LVL", "DET");
  url.searchParams.set(isImport ? "I_COMMODITY" : "E_COMMODITY", code);
  url.searchParams.set("key", CENSUS_API_KEY);

  let attempt = 0;
  while (attempt < 4) {
    const response = await fetch(url);
    if (response.status === 204) return [];
    if (response.status === 429 || response.status >= 500) {
      attempt += 1;
      if (attempt >= 4) {
        const error = new Error(`Census API remained unavailable (HTTP ${response.status}). Please retry shortly.`);
        error.status = 502;
        throw error;
      }
      await wait(Math.min(1000 * (2 ** attempt), 8000));
      continue;
    }
    const bodyText = await response.text();
    if (!response.ok) {
      const error = new Error(`Census API returned HTTP ${response.status}: ${bodyText.slice(0, 180)}`);
      error.status = response.status;
      throw error;
    }
    let rows;
    try { rows = JSON.parse(bodyText); }
    catch { throw new Error("Census returned an unreadable response."); }
    if (!Array.isArray(rows) || rows.length < 2) return [];
    const headers = rows[0];
    return rows.slice(1).map(values => Object.fromEntries(headers.map((key, index) => [key, values[index]])));
  }
  return [];
}

async function runLimited(items, limit, worker) {
  const output = new Array(items.length);
  let next = 0;
  async function runner() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return output;
}

app.get("/api/census-research", async (req, res) => {
  if (!CENSUS_API_KEY) return res.status(503).json({ error: "Census API key is not configured." });
  const code = String(req.query.hsCode || "");
  const reporterCode = String(req.query.reporterCode || "");
  const reporterName = String(req.query.reporterName || "United States");
  const start = Number(req.query.startYear), end = Number(req.query.endYear);
  if (reporterCode !== "840") return res.status(400).json({ error: "The Census source provides US-reported trade data. Select United States as the reporting country." });
  if (!/^\d{4}(?:\d{2})?$/.test(code)) return res.status(400).json({ error: "US Census HS searches support 4- or 6-digit HS codes. Eight-digit codes are not available in this HS dataset." });
  const currentYear = new Date().getUTCFullYear();
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 2010 || end > currentYear || start > end || end - start > 9) {
    return res.status(400).json({ error: "US Census monthly trade data is available from 2010 onward. Choose a period of up to 10 years." });
  }
  const cacheKey = [code, start, end].join("|");
  const cached = censusResearchCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < CENSUS_RESEARCH_TTL) return res.json({ ...cached.value, cache: "hit" });
  if (censusResearchInFlight.has(cacheKey)) {
    try { return res.json({ ...(await censusResearchInFlight.get(cacheKey)), cache: "coalesced" }); }
    catch (error) { return res.status(error.status || 502).json({ error: error.message }); }
  }

  const job = (async () => {
    const periods = [];
    for (let year = start; year <= end; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        periods.push(`${year}-${String(month).padStart(2, "0")}`);
      }
    }
    const monthly = await runLimited(periods, 3, async period => {
      const [imports, exports] = await Promise.all([
        censusFetchMonth("M", code, period),
        censusFetchMonth("X", code, period)
      ]);
      return { period, imports, exports };
    });

    const partnerMap = new Map();
    const worldTotals = new Map();
    let productName = `HS ${code}`;
    for (const month of monthly) {
      for (const [flow, rows, valueField] of [
        ["M", month.imports, "GEN_VAL_MO"],
        ["X", month.exports, "ALL_VAL_MO"]
      ]) {
        for (const row of rows) {
          productName = row.I_COMMODITY_LDESC || row.E_COMMODITY_LDESC || productName;
          const value = Number(row[valueField]);
          if (!Number.isFinite(value)) continue;
          const year = Number(month.period.slice(0, 4));
          const partnerCode = String(row.CTY_CODE ?? "");
          const partner = String(row.CTY_NAME || "Unspecified");
          if (partner.toUpperCase().includes("TOTAL FOR ALL COUNTRIES") || partnerCode === "-") {
            const key = `${year}-${flow}`;
            worldTotals.set(key, (worldTotals.get(key) || 0) + value);
            continue;
          }
          const key = [year, flow, partnerCode].join("|");
          const item = partnerMap.get(key) || {
            year, period: month.period, flow, partnerCode, partner,
            hsCode: code, product: productName, tradeValue: 0,
            netWeight: null, quantity: null, reporter: "United States"
          };
          item.tradeValue += value;
          partnerMap.set(key, item);
        }
      }
    }
    const partners = [...partnerMap.values()].sort((a, b) => b.tradeValue - a.tradeValue);
    const yearFlowTotals = new Map();
    for (const row of partners) {
      const key = `${row.year}-${row.flow}`;
      yearFlowTotals.set(key, (yearFlowTotals.get(key) || 0) + row.tradeValue);
    }
    const totals = [];
    for (let year = start; year <= end; year += 1) {
      for (const flow of ["M", "X"]) {
        const key = `${year}-${flow}`;
        const value = worldTotals.has(key) ? worldTotals.get(key) : (yearFlowTotals.get(key) || 0);
        if (value > 0) totals.push({
          year, period: String(year), flow, partnerCode: "0", partner: "World",
          hsCode: code, product: productName, tradeValue: value,
          netWeight: null, quantity: null, reporter: "United States"
        });
      }
    }
    const result = {
      reporterName: "United States",
      reporterCode: 840,
      hsCode: code,
      startYear: start,
      endYear: end,
      totals,
      partners,
      source: "US Census Bureau International Trade API",
      sourceUrls: [
        "https://api.census.gov/data/timeseries/intltrade/imports/hs",
        "https://api.census.gov/data/timeseries/intltrade/exports/hs"
      ],
      retrievedAt: new Date().toISOString(),
      cache: "miss",
      limits: {
        note: "US-reported monthly trade statistics from January 2010 onward. Census HS dataset supports 4- and 6-digit HS codes; 8-digit codes are not supported. Quantities and net weights are not included in this initial integration."
      }
    };
    censusResearchCache.set(cacheKey, { value: result, createdAt: Date.now() });
    if (censusResearchCache.size > 100) censusResearchCache.delete(censusResearchCache.keys().next().value);
    return result;
  })();

  censusResearchInFlight.set(cacheKey, job);
  try { res.json(await job); }
  catch (error) { res.status(error.status || 502).json({ error: error.message || "Unable to retrieve US Census trade data." }); }
  finally { censusResearchInFlight.delete(cacheKey); }
});

app.get("/api/health", (_req, res) => res.json({
  ok: true,
  apiKeyConfigured: Boolean(API_KEY),
  censusApiKeyConfigured: Boolean(CENSUS_API_KEY),
  wtoStandardKeyConfigured: Boolean(process.env.WTO_TTD_API_KEY)
}));
if (process.env.NODE_ENV === "production") {
  const dist = path.resolve(__dirname, "../dist");
  app.use(express.static(dist));
  app.get("*", (_req, res) => res.sendFile(path.join(dist, "index.html")));
}
app.listen(PORT, () => console.log(`HSN Shipment Scout server listening on ${PORT}`));
