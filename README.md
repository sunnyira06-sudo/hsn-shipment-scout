# HSN Shipment Scout

A deployable React + Express web application that retrieves annual import/export trade statistics from the UN Comtrade public preview API.

## Requirements
- Node.js 20 or newer
- npm

## Run locally
```bash
npm install
npm run dev
```
Open http://localhost:5173

## Production build
```bash
npm install
npm run build
npm start
```
The Express server serves the built frontend and exposes `/api/research`.

## Data and limitations
- Source: UN Comtrade public preview API (`https://comtradeapi.un.org/public/v1/preview/C/A/HS`)
- The public preview API requires no key and is limited to 500 rows per request.
- The server makes separate aggregate and partner-detail requests for imports (`M`) and exports (`X`).
- Partner detail can be truncated at the public preview limit. The app flags this.
- This app reports aggregated trade statistics, not individual customs declarations or shipment-level importer/exporter names.
- The app does not estimate missing values.
- Quantity and net weight are shown only when returned by the source.
- Country numeric codes are derived from ISO-3166 numeric codes; these generally align with UN M49 reporter codes, but should be validated for territories/special areas before production use.

## Deployment
Deploy as a Node.js web service on Render, Railway, Fly.io, or another host that supports Node.js. Set the build command to `npm install && npm run build` and start command to `npm start`. No API key is required for the public preview endpoint.

For production use, consider adding:
- server-side cache and request throttling;
- a selectable HS classification (HS 2012/2017/2022) and reporter reference validation;
- a free registered UN Comtrade API key stored as a server environment secret to access the authenticated free tier and its higher limits;
- stronger country reference mapping and API availability checks;
- user authentication and saved searches if needed.
