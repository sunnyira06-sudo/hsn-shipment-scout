import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import countries from "i18n-iso-countries";
import en from "i18n-iso-countries/langs/en.json";
import { Search, Globe2, ArrowDownToLine, FileSpreadsheet, FileText, ExternalLink, RefreshCw, Database, TrendingUp, Package, AlertTriangle, CheckCircle2 } from "lucide-react";
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, Legend } from "recharts";
import * as XLSX from "xlsx";
import { geoNaturalEarth1, geoPath, geoCentroid, geoInterpolate } from "d3-geo";
import { feature } from "topojson-client";
import world from "world-atlas/countries-110m.json";
import "./style.css";

countries.registerLocale(en);
const countryOptions = Object.entries(countries.getNames("en", {select:"official"}))
  .map(([alpha2,name])=>({code:Number(countries.alpha2ToNumeric(alpha2)),name,iso3:countries.alpha2ToAlpha3(alpha2)}))
  .filter(c=>Number.isFinite(c.code))
  .sort((a,b)=>a.name.localeCompare(b.name));
const fmt = (n) => new Intl.NumberFormat("en-US",{maximumFractionDigits:0}).format(n || 0);
const money = (n) => new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",notation:"compact",maximumFractionDigits:2}).format(n || 0);
const compact = (n) => new Intl.NumberFormat("en-US",{notation:"compact",maximumFractionDigits:2}).format(n || 0);
const productCatalog = [
["Leather handbags","420221"],["Travel bags and suitcases","420211"],["Sports bags","420292"],["Cotton T-shirts","610910"],["Men's woven shirts","620520"],["Women's woven blouses","620640"],["Leather footwear","640399"],["Sports footwear","640411"],["Laptops and portable computers","847130"],["Mobile phones","851713"],["Computer parts","847330"],["Electrical transformers","850440"],["Lithium-ion batteries","850760"],["Passenger motor cars","870323"],["Motor vehicle parts","870899"],["Car tyres","401110"],["Medicaments","300490"],["Human vaccines","300241"],["Beauty and skincare preparations","330499"],["Perfumes","330300"],["Plastic packaging articles","392390"],["Polyethylene polymers","390120"],["Paperboard cartons","481910"],["Coffee","090111"],["Tea","090240"],["Rice","100630"],["Wheat","100199"],["Refined sugar","170199"],["Furniture","940360"],["Solar photovoltaic cells","854143"]
];

function App(){
  const [hsCode,setHsCode] = useState("850440");
  const [productQuery,setProductQuery] = useState("850440");
  const [showProductMatches,setShowProductMatches] = useState(false);
  const [countryCode,setCountryCode] = useState("356");
  const [startYear,setStartYear] = useState("2021");
  const [endYear,setEndYear] = useState("2025");
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState("");
  const [data,setData] = useState(null);
  const [tab,setTab] = useState("overview");
  const country = countryOptions.find(c=>String(c.code)===countryCode);
  const productMatches = useMemo(()=>{const q=productQuery.trim().toLowerCase();if(!q||/^\d+$/.test(q))return [];return productCatalog.filter(([name,code])=>name.toLowerCase().includes(q)||code.includes(q)).slice(0,8);},[productQuery]);
  function chooseProduct(name,code){setHsCode(code);setProductQuery(name+" ("+code+")");setShowProductMatches(false);}

  async function submit(e){
    e?.preventDefault();
    setError(""); setData(null); setLoading(true);
    try{
      const typedCode=productQuery.trim();
      const codeMatch=typedCode.match(/\b\d{4}(?:\d{2}){0,2}\b/);
      const resolvedCode=codeMatch?codeMatch[0]:hsCode.trim();
      if(!/^\d{4}(?:\d{2}){0,2}$/.test(resolvedCode))throw new Error("Enter a 4-, 6- or 8-digit HS code, or choose a product suggestion.");
      const q = new URLSearchParams({reporterCode:countryCode,reporterISO:country?.iso3 || "",reporterName:country?.name || "",hsCode:resolvedCode,startYear,endYear});
      const apiPath = countryCode === "840" ? "/api/census-research" : "/api/research";
      if(countryCode === "840" && resolvedCode.length === 8) throw new Error("US Census supports 4- or 6-digit HS codes in this search. Please use the 6-digit HS code.");
      const response = await fetch(`${apiPath}?${q}`);
      const body = await response.json();
      if(!response.ok) throw new Error(body.error || "Research request failed.");
      setData(body); setTab("overview");
    }catch(err){setError(err.message || "Unable to retrieve data.");}
    finally{setLoading(false);}
  }

  const totals = useMemo(()=>{
    if(!data) return [];
    const map = new Map();
    for(const r of data.totals){
      const k=`${r.year}-${r.flow}`;
      const item=map.get(k)||{year:r.year,flow:r.flow,value:0,quantity:0,weight:0,hasQuantity:false,hasWeight:false};
      item.value += r.tradeValue;
      if(r.quantity!==null){item.quantity+=r.quantity;item.hasQuantity=true;}
      if(r.netWeight!==null){item.weight+=r.netWeight;item.hasWeight=true;}
      map.set(k,item);
    }
    return [...map.values()];
  },[data]);
  const chartData = useMemo(()=>{
    const years=[...new Set(totals.map(x=>x.year))].sort();
    return years.map(year=>({
      year:String(year),
      Imports:totals.filter(x=>x.year===year && x.flow==="M").reduce((s,x)=>s+x.value,0),
      Exports:totals.filter(x=>x.year===year && x.flow==="X").reduce((s,x)=>s+x.value,0)
    }));
  },[totals]);
  const totalFor=(flow)=>totals.filter(x=>x.flow===flow).reduce((s,x)=>s+x.value,0);
  const importPartners=data?.partners.filter(x=>x.flow==="M").sort((a,b)=>b.tradeValue-a.tradeValue) || [];
  const exportPartners=data?.partners.filter(x=>x.flow==="X").sort((a,b)=>b.tradeValue-a.tradeValue) || [];
  const topImports=importPartners, topExports=exportPartners;

  function exportExcel(){
    if(!data)return;
    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(totals.map(x=>({Year:x.year,Flow:x.flow==="M"?"Import":"Export","Trade value USD":x.value,"Quantity":x.hasQuantity?x.quantity:"","Net weight":x.hasWeight?x.weight:""}))),"Annual Summary");
    XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(data.partners.map(x=>({Year:x.year,Flow:x.flow==="M"?"Import":"Export",Partner:x.partner,"Trade value USD":x.tradeValue,Quantity:x.quantity??"", "Net weight":x.netWeight??""}))),"Partner Details");
    XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet([{HSCode:data.hsCode,Country:data.reporterName,StartYear:data.startYear,EndYear:data.endYear,Source:data.source,RetrievedAt:data.retrievedAt}]),"Metadata");
    XLSX.writeFile(wb,`HSN-${data.hsCode}-${data.reporterName}-trade-data.xlsx`);
  }
  function exportCsv(){
    if(!data)return;
    const rows=[["Year","Flow","Partner","Trade value USD","Quantity","Net weight"],...data.partners.map(x=>[x.year,x.flow==="M"?"Import":"Export",x.partner,x.tradeValue,x.quantity??"",x.netWeight??""])];
    const csv=rows.map(r=>r.map(v=>`"${String(v??"").replaceAll('"','""')}"`).join(",")).join("\n");
    const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([csv],{type:"text/csv"}));a.download=`HSN-${data.hsCode}-partner-data.csv`;a.click();URL.revokeObjectURL(a.href);
  }

  return <div className="app-shell">
    <header className="topbar"><a className="brand" href="#"><span className="brand-mark"><Package size={21}/></span><span>HSN <b>Shipment Scout</b></span></a><div className="top-meta"><span className="live-dot"/> Official trade data research <span className="top-divider"/> <span>UN Comtrade + US Census</span></div></header>
    <main className="main">
      <section className="hero"><div className="eyebrow"><Globe2 size={14}/> GLOBAL TRADE INTELLIGENCE</div><h1>Explore import & export data.</h1><p>Search international merchandise trade statistics by HS code and reporting country, using UN Comtrade and the US Census Bureau where available.</p></section>
      <section className="search-card">
        <div className="search-heading"><div><h2>Start your research</h2><p>Enter a product code and select the reporting country.</p></div><span className="secure-label"><Database size={14}/> Live source connection</span></div>
        <form onSubmit={submit} className="search-form">
          <label>Product name or HS code<div className="product-search-wrap"><input value={productQuery} onFocus={()=>setShowProductMatches(true)} onChange={e=>{setProductQuery(e.target.value);setHsCode(e.target.value.replace(/\D/g,""));setShowProductMatches(true);}} required placeholder="e.g. leather handbags or 420221" autoComplete="off"/>{showProductMatches&&productMatches.length>0&&<div className="product-suggestions">{productMatches.map(([name,code])=><button type="button" key={name} onClick={()=>chooseProduct(name,code)}><span>{name}</span><b>{code}</b></button>)}</div>}</div><small>Search by product name or enter a 4-, 6- or 8-digit HS code.</small></label>
          <label>Reporting country<select value={countryCode} onChange={e=>setCountryCode(e.target.value)}>{countryOptions.map(c=><option key={c.code} value={c.code}>{c.name}</option>)}</select><small>Country whose trade flows are being reported.</small></label>
          <label>From year<select value={startYear} onChange={e=>setStartYear(e.target.value)}>{Array.from({length:25},(_,i)=>2025-i).map(y=><option key={y}>{y}</option>)}</select></label>
          <label>To year<select value={endYear} onChange={e=>setEndYear(e.target.value)}>{Array.from({length:25},(_,i)=>2025-i).map(y=><option key={y}>{y}</option>)}</select></label>
          <button className="submit-btn" type="submit" disabled={loading}>{loading?<><RefreshCw className="spin" size={17}/> Researching...</>:<><Search size={17}/> Submit research</>}</button>
        </form>
        {error&&<div className="error"><AlertTriangle size={17}/><span>{error}</span></div>}
        {loading&&<GlobalFetchAnimation country={country?.name || "Selected country"} countryCode={countryCode}/>}
      </section>

      {!data&&!loading&&<section className="how-grid"><div><span className="step">01</span><h3>Submit your search</h3><p>Search a product name or HS code, reporting country and period.</p></div><div><span className="step">02</span><h3>Retrieve official data</h3><p>Query import and export records from UN Comtrade.</p></div><div><span className="step">03</span><h3>Review the results</h3><p>Compare trade values, quantities and partner markets.</p></div></section>}

      {data&&<section className="results">
        <div className="result-head"><div><div className="eyebrow"><CheckCircle2 size={14}/> RESEARCH COMPLETE</div><h2>{data.reporterName} <span>·</span> HS {data.hsCode}</h2><p>Annual trade statistics · {data.startYear}–{data.endYear} · Retrieved {new Date(data.retrievedAt).toLocaleString()}</p></div><div className="export-actions"><button onClick={exportExcel} className="outline-btn"><FileSpreadsheet size={16}/> Excel</button><button onClick={exportCsv} className="outline-btn"><ArrowDownToLine size={16}/> CSV</button></div></div>
        <div className="notice"><AlertTriangle size={16}/><span>{data.source.includes("Census") ? "US Census data covers US-reported trade only. Monthly values are aggregated into annual totals; quantities and net weights are not included in this integration." : "UN Comtrade public preview is limited to 500 records per request. Partner details may be incomplete. Missing values are not estimated."}</span></div>
        <div className="metric-grid">
          <Metric label="Total imports · selected years" value={money(totalFor("M"))} sub="Reported trade value, USD" icon={<ArrowDownToLine/>}/>
          <Metric label="Total exports · selected years" value={money(totalFor("X"))} sub="Reported trade value, USD" icon={<TrendingUp/>}/>
          <Metric label="Trade balance" value={money(totalFor("X")-totalFor("M"))} sub="Exports minus imports, USD" icon={<Globe2/>}/>
        </div>
        <div className="tabs"><button className={tab==="overview"?"active":""} onClick={()=>setTab("overview")}>Overview</button><button className={tab==="imports"?"active":""} onClick={()=>setTab("imports")}>Import partners</button><button className={tab==="exports"?"active":""} onClick={()=>setTab("exports")}>Export partners</button><button className={tab==="sources"?"active":""} onClick={()=>setTab("sources")}>Sources & methodology</button></div>
        {tab==="overview"&&<div className="panel-grid"><div className="panel chart-panel"><div className="panel-title"><div><h3>Annual trade value</h3><p>Imports versus exports · USD</p></div></div>{chartData.length?<ResponsiveContainer width="100%" height={300}><BarChart data={chartData} margin={{top:12,right:10,left:8,bottom:4}}><CartesianGrid strokeDasharray="3 3" vertical={false}/><XAxis dataKey="year"/><YAxis tickFormatter={compact} width={65}/><Tooltip formatter={v=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(v)}/><Legend/><Bar dataKey="Imports" fill="#2e7dcb" radius={[5,5,0,0]}/><Bar dataKey="Exports" fill="#21a58b" radius={[5,5,0,0]}/></BarChart></ResponsiveContainer>:<Empty text="No annual trade data returned for this selection."/>}</div><div className="panel"><div className="panel-title"><div><h3>Annual summary</h3><p>As reported by UN Comtrade</p></div></div><div className="table-wrap"><table><thead><tr><th>Year</th><th>Imports</th><th>Exports</th></tr></thead><tbody>{chartData.map(r=><tr key={r.year}><td>{r.year}</td><td>{money(r.Imports)}</td><td>{money(r.Exports)}</td></tr>)}</tbody></table></div></div></div>}
        {tab==="imports"&&<PartnerTable rows={topImports} label="All import partner countries"/>}
        {tab==="exports"&&<PartnerTable rows={topExports} label="All export destination countries"/>}
        {tab==="sources"&&<div className="panel methodology"><h3>Sources & methodology</h3><p><b>Primary source:</b> {data.source}, official merchandise trade statistics, HS classification.</p><p><b>Reporter:</b> {data.reporterName}. <b>Product:</b> HS {data.hsCode}. <b>Period:</b> {data.startYear}–{data.endYear}.</p><p><b>Flows:</b> Imports (M) and exports (X). Trade value is the reported primary value in USD. Quantity and net weight are displayed only when supplied by the source.</p><p><b>Important:</b> This is aggregated country-level trade data, not individual customs declarations or shipment-level buyer/supplier records. {data.source.includes("Census") ? "Census data represents the United States as reporter and is available at 4- and 6-digit HS levels in this integration." : "Partner detail is subject to the 500-row public preview cap."}</p><div className="source-links">{data.sourceUrls.map((u,i)=><a key={i} href={u} target="_blank" rel="noreferrer">Open source API request <ExternalLink size={13}/></a>)}</div></div>}
        <div className="footnote">Source: {data.source} · Retrieved {new Date(data.retrievedAt).toISOString()} · No missing data has been estimated.</div>
      </section>}
    </main>
    <footer><span>HSN Shipment Scout</span><span>Trade statistics sourced from UN Comtrade · <a href="https://comtrade.un.org/en/api-docs" target="_blank" rel="noreferrer">API documentation <ExternalLink size={12}/></a></span></footer>
  </div>;
}

function GlobalFetchAnimation({country,countryCode}){
  const worldFeatures=useMemo(()=>feature(world,world.objects.countries).features,[]);
  const projection=useMemo(()=>geoNaturalEarth1().fitSize([900,420],{type:"FeatureCollection",features:worldFeatures}),[worldFeatures]);
  const path=useMemo(()=>geoPath(projection),[projection]);
  const originFeature=worldFeatures.find(f=>Number(f.id)===Number(countryCode));
  const origin=originFeature?geoCentroid(originFeature):[78,22];
  const destinations=[840,156,392,276,250,36,76,643,710,124,484,826].filter(code=>code!==Number(countryCode)).map(code=>worldFeatures.find(f=>Number(f.id)===code)).filter(Boolean);
  const originPoint=projection(origin);
  const routes=destinations.map((dest,i)=>{
    const target=geoCentroid(dest), interpolate=geoInterpolate(origin,target);
    const points=Array.from({length:25},(_,j)=>projection(interpolate(j/24))).filter(Boolean);
    const d=points.map((p,j)=>(j?"L":"M")+p[0].toFixed(1)+" "+p[1].toFixed(1)).join(" ");
    return {d,target:projection(target),key:String(dest.id||i),delay:i*.15};
  });
  return <div className="global-fetch" role="status" aria-live="polite">
    <div className="global-fetch-head"><div><span className="fetch-live-dot"/> LIVE GLOBAL DATA ROUTING</div><span>CONNECTING · {country.toUpperCase()}</span></div>
    <svg className="world-graphic" viewBox="0 0 900 420" aria-hidden="true">
      <defs><linearGradient id="routeGlow" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stopColor="#48d9ff"/><stop offset="100%" stopColor="#4385ff"/></linearGradient><radialGradient id="originGlow"><stop offset="0%" stopColor="#6af0ff" stopOpacity=".85"/><stop offset="100%" stopColor="#6af0ff" stopOpacity="0"/></radialGradient></defs>
      <g className="map-countries">{worldFeatures.map(f=><path key={f.id} d={path(f)||""} className={Number(f.id)===Number(countryCode)?"map-country selected-country":"map-country"}/>)}</g>
      <g className="route-lines">{routes.map(r=><path key={r.key} className="route-path" style={{animationDelay:r.delay+"s"}} d={r.d}/>)}</g>
      <g className="destination-points">{routes.map(r=><circle key={r.key} cx={r.target[0]} cy={r.target[1]} r="3.2" style={{animationDelay:r.delay+"s"}}/>)}</g>
      {originPoint&&<><circle className="origin-halo" cx={originPoint[0]} cy={originPoint[1]} r="34"/><circle className="origin-pulse" cx={originPoint[0]} cy={originPoint[1]} r="10"/><circle className="origin-core" cx={originPoint[0]} cy={originPoint[1]} r="5"/></>}
    </svg>
    <div className="global-fetch-foot"><span><i/> Fetching import & export records</span><span>SYNCING WORLDWIDE SOURCES</span></div>
  </div>;
}
function Metric({label,value,sub,icon}){return <div className="metric"><div className="metric-top"><span>{label}</span><span className="metric-icon">{icon}</span></div><strong>{value}</strong><small>{sub}</small></div>}
function PartnerTable({rows,label}){return <div className="panel"><div className="panel-title"><div><h3>{label}</h3><p>All available partner-country records, ranked by reported trade value. No top-10 limit.</p></div></div>{rows.length?<div className="table-wrap"><table><thead><tr><th>Rank</th><th>Partner country</th><th>Year</th><th>Trade value (USD)</th><th>Quantity</th><th>Net weight</th></tr></thead><tbody>{rows.map((r,i)=><tr key={`${r.year}-${r.partnerCode}-${i}`}><td>{i+1}</td><td className="country-cell">{r.partner}</td><td>{r.year}</td><td>{fmt(r.tradeValue)}</td><td>{r.quantity==null?"—":fmt(r.quantity)}</td><td>{r.netWeight==null?"—":fmt(r.netWeight)}</td></tr>)}</tbody></table></div>:<Empty text="No partner-level records were returned for this selection."/>}</div>}
function Empty({text}){return <div className="empty">{text}</div>}
createRoot(document.getElementById("root")).render(<App/>);
