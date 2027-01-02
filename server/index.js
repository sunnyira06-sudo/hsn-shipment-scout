import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 8787;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json());

const API = "https://comtradeapi.un.org/public/v1/preview/C/A/HS";

app.get("/api/research", async (req, res) => {
  const { reporterCode, reporterName, hsCode, startYear, endYear } = req.query;
  if (!/^\d{4,6}$/.test(String(hsCode || ""))) {
    return res.status(400).json({ error: "Enter a valid 4–6 digit HS code for this HS classification." });
  }
  if (!/^\d+$/.test(String(reporterCode || ""))) {
    return res.status(400).json({ error: "Select a valid reporting country." });
  }
  const start = Number(startYear), end = Number(endYear);
  const currentYear = new Date().getUTCFullYear();
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 2000 || end > currentYear || start > end || end-start > 9) {
    return res.status(400).json({ error: "Choose a valid period of up to 10 years." });
  }
  const periods = Array.from({length:end-start+1}, (_,i)=>start+i).join(",");
  const common = { reporterCode, period: periods, cmdCode: hsCode };

  async function fetchFlow(flowCode, partnerCode) {
    const params = new URLSearchParams({ ...common, flowCode });
    if (partnerCode !== undefined) params.set("partnerCode", partnerCode);
    const url = `${API}?${params.toString()}`;
    const response = await fetch(url, { headers: { "Accept": "application/json" } });
    if (!response.ok) {
      const detail = await response.text().catch(()=> "");
      throw new Error(`UN Comtrade returned HTTP ${response.status}. ${detail.slice(0,180)}`);
    }
    const body = await response.json();
    return { rows: Array.isArray(body.data) ? body.data : [], count: body.count ?? 0, url };
  }

  try {
    // World-partner aggregate and partner detail are separate queries.
    const [importsTotal, exportsTotal, importsPartners, exportsPartners] = await Promise.all([
      fetchFlow("M", "0"), fetchFlow("X", "0"),
      fetchFlow("M"), fetchFlow("X")
    ]);
    const clean = (r) => ({
      year: Number(String(r.period).slice(0,4)),
      period: r.period,
      flow: r.flowCode,
      partnerCode: r.partnerCode,
      partner: r.partnerDesc || (Number(r.partnerCode) === 0 ? "World" : "Unspecified"),
      hsCode: r.cmdCode,
      product: r.cmdDesc || `HS ${r.cmdCode}`,
      tradeValue: Number(r.primaryValue) || 0,
      netWeight: r.netWgt == null ? null : Number(r.netWgt),
      quantity: r.qty == null ? null : Number(r.qty),
      quantityUnit: r.qtyUnitAbbr || null,
      reporter: r.reporterDesc || reporterName
    });
    const totals = [...importsTotal.rows.map(clean), ...exportsTotal.rows.map(clean)];
    const partners = [...importsPartners.rows.map(clean), ...exportsPartners.rows.map(clean)]
      .filter(r => Number(r.partnerCode) !== 0 && Number.isFinite(r.tradeValue))
      .sort((a,b)=>b.tradeValue-a.tradeValue);
    const sourceUrls = [...new Set([importsTotal.url,exportsTotal.url,importsPartners.url,exportsPartners.url])];
    res.json({
      reporterName, reporterCode: Number(reporterCode), hsCode, startYear:start, endYear:end,
      totals, partners,
      source: "UN Comtrade public preview API",
      sourceUrls,
      retrievedAt: new Date().toISOString(),
      limits: {
        previewRowsPerCall: 500,
        note: "The unauthenticated preview API is limited to 500 rows per request. Partner details may be incomplete for high-volume queries."
      }
    });
  } catch (error) {
    res.status(502).json({ error: error.message || "Unable to retrieve trade data from UN Comtrade." });
  }
});

app.get("/api/health", (_req,res)=>res.json({ok:true}));
if (process.env.NODE_ENV === "production") {
  const dist = path.resolve(__dirname, "../dist");
  app.use(express.static(dist));
  app.get("*", (_req,res)=>res.sendFile(path.join(dist,"index.html")));
}
app.listen(PORT, ()=>console.log(`HSN Shipment Scout server listening on ${PORT}`));
