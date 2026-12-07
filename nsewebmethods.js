const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');
const axios = require('axios');
const logger = require('./logger'); // Import the logger

const BASE = 'https://www.nseindia.in';

const browserHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',          // zstd removed: older axios can't decode it
  'Accept-Language': 'en-US,en;q=0.9,hi;q=0.8',
  'sec-ch-ua': '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};


// ------------------------------------------
// GET THE DATA ALL INDEXES OF NSE EX. NIFT 50 ,..
// ------------------------------------------
async function getAllIndices() {
  const jar = new CookieJar();
  const client = wrapper(axios.create({
    jar,
    timeout: 30000,
    headers: browserHeaders,
  }));

  try {
    await client.get(`${BASE}/`);

    const res = await client.get(`${BASE}/api/allIndices`, {
      headers: { 'sec-fetch-site': 'same-origin', Referer: `${BASE}/` },
    });

    const data = res.data?.data ?? [];
    logger.info(`Fetched all indices: ${res.status} | Data length: ${data.length}`);
    return data;
  } catch (err) {
    console.error('getAllIndices failed:', err.response?.status ?? err.code, err.message);
    throw err;                       // let the caller decide what to do
  } finally {
    // runs on success AND on error
    client.defaults.httpAgent?.destroy();
    client.defaults.httpsAgent?.destroy();
    logger.info('getAllIndices Connections closed');
  }
}


// ------------------------------------------
// GET THE DATA ALL INDEXES OF NSE EX. NIFT 50 ,..
// ------------------------------------------
async function getTradingHolidays(year = new Date().getFullYear()) {
  const url = `${BASE}/api/holiday-master?year=${year}&type=trading`;
  logger.info(`Fetching NSE holiday calendar for ${year} from ${url}...`);
  const jar = new CookieJar();
  const client = wrapper(axios.create({
    jar,
    timeout: 30000,
    headers: browserHeaders,
  }));

  try {

    await client.get(`${BASE}/`);

    const response = await client.get(url, {
      headers: { 'sec-fetch-site': 'same-origin', Referer: `${BASE}/` },
    });
    
    const rawJson = response.data;
    const cmList = Array.isArray(rawJson?.CM) ? rawJson.CM : [];
    logger.info(`Fetched ${cmList} CM holidays`);
    return cmList;
    
  } catch (err) {
    console.error('getAllIndices failed:', err.response?.status ?? err.code, err.message);
    throw err;                       // let the caller decide what to do
  } finally {
    // runs on success AND on error
    client.defaults.httpAgent?.destroy();
    client.defaults.httpsAgent?.destroy();
    logger.info('getTradingHolidays Connections closed');
  }
}




// ------------------------------------------
// GET advance and decline data of NSE
// ------------------------------------------
async function getNseAdvance() {
  const nowStr = () => new Date().toISOString().replace('T', ' ').substring(0, 19);
  const jar = new CookieJar();
  const client = wrapper(axios.create({
    jar,
    timeout: 30000,
    headers: browserHeaders,
  }));

  try {

      const res = await client.get(`${BASE}/api/live-analysis-advance`, {
        headers: {
          'sec-fetch-site': 'same-origin',
          Referer: `${BASE}/market-data/live-equity-market`,
        },
      });

      const nscData = res.data ?? {};
      const counts = nscData?.advance?.count ?? {};

      const nscadvance = {
        time: nscData.timestamp ?? nowStr(),
        Advances: Number(counts.Advances ?? 0),
        Unchange: Number(counts.Unchange ?? 0),
        Declines: Number(counts.Declines ?? 0),
        Total: Number(counts.Total ?? 0),
      };

      logger.info(`NSE advance/decline: ${JSON.stringify(nscadvance)}`);
      return nscadvance;

  } catch (nseError) {
    const status = nseError.response?.status;
    logger.error(`Non-blocking exception gathering data from NSE scrape: ${status ?? nseError.code ?? ''} ${nseError.message}`);
    return null;                      // caller continues with its own data
  } finally {
    // runs on success AND on error
    client.defaults.httpAgent?.destroy();
    client.defaults.httpsAgent?.destroy();
    logger.info('getNseAdvance Connections closed');
  }
}



async function getNseAdvanceWithRetry() {

    await getAllIndices();
    await new Promise(resolve => setTimeout(resolve, 5000));
    await getTradingHolidays();
    await new Promise(resolve => setTimeout(resolve, 5000));
    await getNseAdvance();
    }





module.exports = { getAllIndices , getTradingHolidays, getNseAdvance, getNseAdvanceWithRetry};