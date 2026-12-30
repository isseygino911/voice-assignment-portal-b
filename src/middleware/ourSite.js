import { HttpError } from '../lib/http.js';

const SITES = [new URL(process.env.APP_URL).origin, 'http://localhost:5190'];

// The website may live on a sibling address (portal.x.com, api.x.com). Only that address and the development website may
// read answers with the session cookie or send changes. Browsers always send these headers and a page cannot alter them.
const ourSite = (req, res, next) => {
  const origin = req.get('origin');
  const fetchSite = req.get('sec-fetch-site');
  res.vary('Origin');
  if (SITES.includes(origin)) res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' });
  else if (!['GET', 'HEAD'].includes(req.method) && (origin || fetchSite) && fetchSite !== 'same-origin') throw new HttpError(403, 'Request came from another site');
  if (req.method !== 'OPTIONS') return next();
  res.set({ 'Access-Control-Allow-Methods': 'GET, POST, PUT', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' }).sendStatus(204);
};

export { ourSite };
