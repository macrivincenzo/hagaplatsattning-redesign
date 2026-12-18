/**
 * Verifierar att projektets SEO-API:er svarar med riktig data.
 *
 *   npm run seo:verify
 *
 * Status: OK | FALLBACK (reservkälla svarade) | SAKNAS (nyckel saknas) | FEL
 * Exit-kod 0 bara om alla tjänster är OK eller FALLBACK.
 * Nycklar skrivs aldrig ut. En körning kostar några ören hos DataForSEO.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { google } from 'googleapis';

// override: projektets .env ska vinna över globala Google-variabler på datorn.
dotenv.config({
  path: process.env.DOTENV_CONFIG_PATH ?? fileURLToPath(new URL('../../.env', import.meta.url)),
  override: true,
  quiet: true,
});

const {
  DATAFORSEO_LOGIN,
  DATAFORSEO_PASSWORD,
  GOOGLE_APPLICATION_CREDENTIALS,
  GOOGLE_API_KEY,
  GSC_SITE_URL = 'https://www.hagaplattsattning.se/',
} = process.env;

const DOMAIN = 'hagaplattsattning.se';
const PAGE_URL = `https://www.${DOMAIN}/`;
const BUSINESS_QUERY = 'Haga Plattsättning Sollentuna';
const SWEDEN = 2752;

const ok = (detail) => ({ status: 'OK', detail });
const fallback = (detail) => ({ status: 'FALLBACK', detail });
const missing = (detail) => ({ status: 'SAKNAS', detail });

/** Tar bort hemligheter ur feltexter innan de skrivs ut. */
function redact(text) {
  return [GOOGLE_API_KEY, DATAFORSEO_PASSWORD, DATAFORSEO_LOGIN]
    .filter(Boolean)
    .reduce((out, secret) => out.replaceAll(secret, '***'), String(text));
}

async function requestJson(url, options = {}, timeoutMs = 60_000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = body.error?.message ?? body.status_message ?? res.statusText;
    throw Object.assign(new Error(`HTTP ${res.status}: ${message}`), { httpStatus: res.status });
  }
  return body;
}

/** DataForSEO svarar HTTP 200 även vid fel, så statuskoden per task måste kontrolleras. */
async function dataForSeo(endpoint, payload, retries = 1) {
  const auth = Buffer.from(`${DATAFORSEO_LOGIN}:${DATAFORSEO_PASSWORD}`).toString('base64');
  const body = await requestJson(
    `https://api.dataforseo.com/v3/${endpoint}`,
    {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([payload]),
    },
  );
  const task = body.tasks?.[0];
  // 40101 och 5xxxx är tillfälliga serverfel hos DataForSEO.
  if (retries > 0 && (task?.status_code === 40101 || task?.status_code >= 50000)) {
    return dataForSeo(endpoint, payload, retries - 1);
  }
  if (task?.status_code !== 20000) {
    throw new Error(`${task?.status_code ?? body.status_code}: ${task?.status_message ?? body.status_message}`);
  }
  const result = task.result?.[0];
  if (!result?.items?.length) throw new Error('Svarade, men utan data');
  return result;
}

async function checkSearchConsole() {
  if (!GOOGLE_APPLICATION_CREDENTIALS) return missing('GOOGLE_APPLICATION_CREDENTIALS saknas i .env');
  if (!existsSync(GOOGLE_APPLICATION_CREDENTIALS)) throw new Error('Service account-filen finns inte på angiven sökväg');

  const credentials = JSON.parse(readFileSync(GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
  });
  const searchconsole = google.searchconsole({ version: 'v1', auth });

  const { data: siteList } = await searchconsole.sites.list();
  const sites = (siteList.siteEntry ?? []).map((s) => s.siteUrl);
  if (!sites.includes(GSC_SITE_URL)) {
    throw new Error(
      `${credentials.client_email} saknar åtkomst till ${GSC_SITE_URL}. Åtkomliga egendomar: ${sites.join(', ') || 'inga'}`,
    );
  }

  const day = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const { data } = await searchconsole.searchanalytics.query({
    siteUrl: GSC_SITE_URL,
    requestBody: { startDate: day(30), endDate: day(3) },
  });
  const row = data.rows?.[0];
  if (!row) throw new Error('Svarade, men utan data för perioden');
  return ok(
    `${day(30)} till ${day(3)}: ${row.clicks} klick, ${row.impressions} visningar, snittposition ${row.position.toFixed(1)}`,
  );
}

async function checkDataForSeo() {
  if (!DATAFORSEO_LOGIN || !DATAFORSEO_PASSWORD) return missing('DATAFORSEO_LOGIN/PASSWORD saknas i .env');
  const result = await dataForSeo('dataforseo_labs/google/ranked_keywords/live', {
    target: DOMAIN,
    location_code: SWEDEN,
    language_code: 'sv',
    limit: 1,
    order_by: ['keyword_data.keyword_info.search_volume,desc'],
  });
  const top = result.items[0];
  return ok(
    `${result.total_count} rankade sökord, störst: "${top.keyword_data.keyword}" (position ${top.ranked_serp_element.serp_item.rank_group})`,
  );
}

async function checkPageSpeed(strategy, retries = 1) {
  const url = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  url.searchParams.set('url', PAGE_URL);
  url.searchParams.set('strategy', strategy);
  for (const category of ['performance', 'seo']) url.searchParams.append('category', category);
  if (GOOGLE_API_KEY) url.searchParams.set('key', GOOGLE_API_KEY);

  let data;
  try {
    data = await requestJson(url);
  } catch (error) {
    // Lighthouse misslyckas ibland tillfälligt med att ladda sidan.
    if (retries > 0 && (/Lighthouse returned error/.test(error.message) || error.httpStatus >= 500)) {
      return checkPageSpeed(strategy, retries - 1);
    }
    // Utan nyckel delar alla på en gemensam kvot, som oftast är slut.
    if (!GOOGLE_API_KEY) return missing(`GOOGLE_API_KEY saknas i .env (försök utan nyckel: ${error.message.slice(0, 60)})`);
    throw error;
  }
  const { categories, audits } = data.lighthouseResult ?? {};
  if (categories?.performance?.score == null) throw new Error('Svarade, men utan poäng');
  const score = (category) => Math.round(category.score * 100);
  return ok(
    `prestanda ${score(categories.performance)}, SEO ${score(categories.seo)}, LCP ${audits['largest-contentful-paint'].displayValue}${GOOGLE_API_KEY ? '' : ' (utan nyckel)'}`,
  );
}

async function placesSearch() {
  const data = await requestJson('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': GOOGLE_API_KEY,
      'X-Goog-FieldMask': 'places.displayName,places.rating,places.userRatingCount,places.websiteUri',
    },
    body: JSON.stringify({ textQuery: BUSINESS_QUERY, languageCode: 'sv', regionCode: 'SE' }),
  });
  const place = data.places?.find((p) => p.websiteUri?.includes(DOMAIN));
  if (!place) throw new Error(`Svarade, men utan träff på ${DOMAIN}`);
  return `${place.displayName.text}: betyg ${place.rating ?? 'saknas'}, ${place.userRatingCount ?? 0} omdömen`;
}

async function checkPlaces() {
  let reason = 'GOOGLE_API_KEY saknas';
  if (GOOGLE_API_KEY) {
    try {
      return ok(await placesSearch());
    } catch (error) {
      // 403 = billing eller API:t är inte aktiverat, 429 = kvot. Allt annat är ett riktigt fel.
      if (![403, 429].includes(error.httpStatus)) throw error;
      reason = `Places: ${error.message}`;
    }
  }
  if (!DATAFORSEO_LOGIN || !DATAFORSEO_PASSWORD) throw new Error(`${reason}, och DataForSEO saknas som reserv`);

  let business;
  try {
    const result = await dataForSeo('business_data/google/my_business_info/live', {
      keyword: BUSINESS_QUERY,
      location_code: SWEDEN,
      language_code: 'sv',
    });
    business = result.items.find((item) => item.domain?.includes(DOMAIN));
    if (!business) throw new Error(`Svarade, men utan träff på ${DOMAIN}`);
  } catch (error) {
    throw new Error(`${reason}. Reserven DataForSEO: ${error.message}`);
  }
  return fallback(
    `${business.title}: ${business.address}, ${business.rating?.value ? `betyg ${business.rating.value}, ${business.rating.votes_count} omdömen` : 'inget betyg i svaret'}, via DataForSEO (${reason})`,
  );
}

const checks = [
  ['Google Search Console', checkSearchConsole],
  ['DataForSEO', checkDataForSeo],
  ['PageSpeed mobil', () => checkPageSpeed('mobile')],
  ['PageSpeed desktop', () => checkPageSpeed('desktop')],
  ['Google Places (New)', checkPlaces],
];

console.log(`Verifierar SEO-API:er för ${DOMAIN} (kan ta upp till en minut)...\n`);

const results = await Promise.all(
  checks.map(async ([name, run]) => {
    try {
      return { name, ...(await run()) };
    } catch (error) {
      return { name, status: 'FEL', detail: error.message };
    }
  }),
);

for (const { name, status, detail } of results) {
  console.log(`${status.padEnd(9)} ${name.padEnd(22)} ${redact(detail)}`);
}

const working = results.filter((r) => ['OK', 'FALLBACK'].includes(r.status)).length;
console.log(`\n${working} av ${results.length} kontroller svarade med riktig data.`);
process.exitCode = working === results.length ? 0 : 1;
