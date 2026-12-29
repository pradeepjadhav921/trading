const logger = require('./logger'); // Import the logger
const { SmartAPI, WebSocketV2 } = require("smartapi-javascript");
const {  TOTP,  NobleCryptoPlugin,  ScureBase32Plugin,} = require("otplib");
const { getAllIndices , getTradingHolidays, getNseAdvance, getdataFromNSE, getNseAdvanceWithRetry, getdataFromYahoo } = require('./nsewebmethods');
const fs = require('fs');
const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');
const axios = require('axios');
const cheerio = require('cheerio');

const BASE = 'https://www.niftyindices.com';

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

const indexlist = [
        "NIFTY BANK", "NIFTY AUTO", "NIFTY FINANCIAL SERVICES", "NIFTY FMCG",
        "NIFTY IT", "NIFTY MEDIA", "NIFTY METAL", "NIFTY PHARMA",
        "NIFTY PSU BANK", "NIFTY PRIVATE BANK", "NIFTY REALTY", "Nifty HEALTHCARE",
        "NIFTY CONSUMER DURABLES", "NIFTY OIL AND GAS INDEX", "NIFTY ENERGY", "NIFTY NEXT 50",
        "Nifty India Defence", "NIFTY PSE", "NIFTY CAPITAL MARKETS","NIFTY 500","NIFTY MIDCAP SELECT",
    ] //Oil & gas, Finanacial services, Private bank, Healthcare index


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

const toHHMM = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;


function extractIndexConstituentUrl(html) {
  const $ = cheerio.load(html);

  let result = null;

  $('a#exportArchives').each((_, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (text === 'Index Constituent') {
      result = $(el).attr('href');
    }
  });

  return result;
}


const normalize = s => s.toLowerCase().replace(/\s+/g, ' ').trim();

async function fetchIndexStocks(){

  const jar = new CookieJar();
  const client = wrapper(axios.create({jar, timeout: 30000, headers: browserHeaders, }));

  try {

    const res = await client.get(`${BASE}/`);
    const html = res.data;                          // axios body is .data (string)
    const Links = await extractEquityIndexLinks(html);
    const out = {};   // { "NIFTY 50": "https://.../ind_nifty50list.csv", ... }
    let numS = 0
    // 2. If you want it as a Set for O(1) lookup
    const indexSet = new Set(indexlist.map(s => s.toLowerCase().trim()));
    for (const [indexName, indexPath] of Object.entries(Links)) {
      try {
        
        if (indexSet.has(normalize(indexName))){
          const url = indexPath.startsWith('http') ? indexPath : `${BASE}${indexPath}`;
          const res = await client.get(url);
          const html = res.data;

          const csvUrl = extractIndexConstituentUrl(html);
          if (csvUrl) {
            out[indexName] = csvUrl;
            numS += 1;
          } else {
            console.warn(`No Index Constituent link found for ${indexName}`);
          }
        }
      } catch (err) {
        console.error(`Failed for ${indexName}: ${err.message}`);
      }
      await sleep(100);
    }
    logger.info(`indices ${numS} Links ${JSON.stringify(out)}  `);


     // URL for Angel One script master
    const url = 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';
    logger.info(`Fetching data from ${url}...`);

    let response = await fetch(url, { signal: AbortSignal.timeout(900000) });
    // if (!response.ok) throw new Error(`HTTP error: ${response.status} ${response.statusText}`); // raise_for_status
    const data = await response.json();

    // Build name -> token mapping
    const tokanToName = {};
    for (const scrip of data) {
      const token = scrip.token;
      const name = (scrip.name ?? '').trim();
      const symbol = (scrip.symbol ?? '').trim();
      const exchSeg = (scrip.exch_seg ?? '').trim();

      // Skip invalid entries
      if (!token || !name) continue;

      // Store by name for symbols ending with -EQ, -BE, -SM, -ST and NSE segment
      if ((symbol.endsWith('-EQ') || symbol.endsWith('-BE') || symbol.endsWith('-SM') || symbol.endsWith('-ST') || symbol.endsWith('-RR')) && exchSeg === 'NSE') {
        tokanToName[name] = token;
      }
    }

    logger.info(`Token to name loaded: ${Object.keys(tokanToName).length} entries`);




    const processedStocks = [];
    let indicesCount = 0;

      // Download CSV (try each name variant until one works)
      
    for (const [indexName, url] of Object.entries(out)) {
      let rows = null; // reset per index so a failed index never reuses the previous index's data
      try {
        // logger.info(`Fetching ${url}`);
        const r = await client.get(url);               // axios response
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const csvText = typeof r.data === 'string' ? r.data : String(r.data);
        rows = readCsvAsObjects(csvText);
        logger.info(`Fetched ${url} | Count in file: ${rows.length}`);
      } catch (e) {
        logger.error(`Error fetching index: ${indexName} ${url} - ${e.message}`);
      }
      

      try {
        if (!rows) throw new Error('No CSV could be downloaded for any name variant');

        let stockCount = 0;
        for (const row of rows) {
          // CSV columns: Company Name, Industry, Symbol, Series, ISIN Code
          const symbol = (row.Symbol ?? '').trim();
          if (!symbol) continue;

          // Skip if symbol is the index itself
          if (symbol === indexName) continue;

          // Get Angel One token
          const angelToken = tokanToName[symbol];
          if (!angelToken) {
            logger.error(`⚠️ Warning: No Angel One token found for ${symbol}. Skipping.`);
            continue;
          }

          stockCount += 1;

          // Prepare data block
          const rowData = {
            name: symbol,
            symbol: symbol,
            indices: indexName,
            token: angelToken,
            series: row.Series ?? '',
            identifier: `${symbol}EQN`,
          };

          processedStocks.push(rowData);

          // logger.info(`Processed: ${symbol} | Index: ${indexName} | Token: ${angelToken} | row_data ${JSON.stringify(rowData)}`);

        }
        indicesCount += 1;
        logger.info(`Got ${stockCount} stocks from ${indexName} remaning indices ${indices.length - indicesCount}`);
      } catch (e) {
        logger.error(`Error in fetchIndexStocks fetching index: ${indexName} - ${e.message}`);
      }

      await sleep(100); // Rate limiting
    }

    // Send data to external API
    if (processedStocks.length > 0) {
      logger.info(`Sending ${processedStocks.length} stocks to the database...`);
      logger.info(`Sending ${JSON.stringify(processedStocks)}`);
      try {
        // Send the entire list as a single JSON payload
        response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/save_token.php', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(processedStocks),
          signal: AbortSignal.timeout(900000), // 900s
        });

        if (response.status === 200) {
          logger.info(`Server Response: ${JSON.stringify(await response.json())}`);
        } else {
          logger.error(`Failed to save bulk data. Status: ${response.status}`);
        }
      } catch (e) {
        logger.error(`Bulk request failed: ${e.message}`);
      }
    }


  } catch (err) {
    console.error('getAllIndices failed:', err.response?.status ?? err.code, err.message);
    // throw err;                       // let the caller decide what to do
  } finally {
    // runs on success AND on error
    client.defaults.httpAgent?.destroy();
    client.defaults.httpsAgent?.destroy();
    logger.info('getAllIndices Connections closed');
  }


}


// Parse the HTML (browser: use document; Node.js: use cheerio/jsdom)
// The structure:
// - "Equity" is a <p class="hdng"> heading
// - Each category is an <li><a href="#..."> under that heading
// - The actual index links live inside <div class="tab-pane" id="..."> matching the href anchors
//   #home-2     -> BROAD BASED INDICES
//   #profile-2  -> SECTORAL INDICES
//   #messages-2 -> THEMATIC INDICES
//   #settings-2 -> STRATEGY INDICES
function extractEquityIndexLinks(html) {
  const $ = cheerio.load(html);
  const EQUITY_CATS = [
    'BROAD BASED INDICES',
    'SECTORAL INDICES',
    'THEMATIC INDICES',
    'STRATEGY INDICES'
  ];

  // 1. Map category text -> tab-pane id from the nav-pills anchors
  const categoryMap = {}; // { "BROAD BASED INDICES": "home-2", ... }
  $('ul.nav-pills.nav-stacked li > a').each((_, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (EQUITY_CATS.includes(text)) {
      const href = $(el).attr('href'); // "#home-2"
      if (href && href.startsWith('#')) {
        categoryMap[text] = href.slice(1);
      }
    }
  });

  // 2. Collect links inside each tab-pane
  const result = {};

  // EQUITY_CATS.forEach(c => (result.Equity[c] = []));

  Object.entries(categoryMap).forEach(([catName, paneId]) => {
    const pane = $('#' + paneId);
    pane.find('ul.tabinsaidmenu li a').each((_, el) => {
      const key = $(el).text().replace(/\s+/g, ' ').trim();
      const href = $(el).attr('href');
      if (key && href) {
        // result.Equity[catName].push({ [key]: href });
        result[key] = href;
      }
    });
  });

  return result;
}



//--------------------------------------------------
// restore the stocks of the indices
//-----------------------------------------------

// ---------------------------------------------------------
// Small CSV helpers (replacement for pd.read_csv / df.to_csv)
// ---------------------------------------------------------
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

// Returns an array of row objects keyed by header name (like df.iterrows())
function readCsvAsObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error('Empty CSV'); // pandas raises EmptyDataError
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
}






















const api_key = 'lco3vRX5';
const client_code = "AACG491349";
const password = "1996";
const totp_secret = "XOIO4ZTTUAGBBGPSB7YW7OEJGE";
let smartApi = null;

const totp = new TOTP({
  secret: totp_secret,
  crypto: new NobleCryptoPlugin(),
  base32: new ScureBase32Plugin(),
  digits: 6,
  period: 30,
});

async function generateOTP() {
  const otp = await totp.generate();
//   logger.info("Current OTP:", otp);
  return otp;
}



// const CLOSE_PRICE_API =    "https://api2.nextorbitals.in/api/tradingAPI/closeprice_api.php";

const MISSING_DATE_API =    "https://api2.nextorbitals.in/api/tradingAPI/missingDate.php";


// ------------------------------------------
// GET MISSING DATES
// ------------------------------------------

async function getMissingClosePriceDates() {

    const response = await fetch(MISSING_DATE_API);

    if (!response.ok) {
        throw new Error(`GET API Error: ${response.status}`);
    }

    const result = await response.json();

    if (!result.success) {
        throw new Error(result.message || "Failed to get missing dates");
    }

    return result.payload || [];
}


// ------------------------------------------
// SAVE COMPLETED DATA TO PHP SERVER
// ------------------------------------------

async function saveMissingClosePriceData(items) {

    if (!items.length) {
        return null;
    }

    const response = await fetch(MISSING_DATE_API, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        body: JSON.stringify(items),
        signal: AbortSignal.timeout(9000000), // 30s per chunk
    });

    const result = await response.json();

    if (!response.ok || !result.success) {
        throw new Error(`Save API failed: ${JSON.stringify(result)}`);
    }

    return result;
}


// ------------------------------------------
// FETCH HISTORICAL CANDLES
// ------------------------------------------

async function getHistoricalCandles(smartApi, token, exchange, interval, date) {

    const fromDate = `${date} 09:15`;
    const toDate = `${date} 15:30`;
    
    const params = {
        exchange: exchange,
        symboltoken: String(token),
        interval: interval,
        fromdate: fromDate,
        todate: toDate
    };

    const result = await smartApi.getCandleData(params);

    // logger.info(`Completed fetching token ${token} for ${date} | ${interval} close: ${ JSON.stringify(result)}`);

    if (!result || !result.status || !Array.isArray(result.data)) {

        // logger.info( `No candle data for token ${token}, date ${date}, interval ${interval}`);

        return [];
    }

    return result.data;
}


// ------------------------------------------
// CONVERT CANDLES INTO TIME-VALUE OBJECT
// ------------------------------------------
function convertCandlesToObject(candles) {
    const output = {};

    for (const candle of candles) {

        let time;
        let close;

        if (Array.isArray(candle)) {
            // SmartAPI format:
            // [timestamp, open, high, low, close, volume]

            const timestamp = new Date(candle[0]);

            if (isNaN(timestamp.getTime())) continue;

            time = timestamp.toLocaleTimeString("en-GB", {
                timeZone: "Asia/Kolkata",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false
            });

            close = Number(Number(candle[4]).toFixed(2));

        } else {
            // Yahoo Finance converted format:
            // { timestamp, date, time, open, high, low, close, volume }

            time = candle.time;
            close = Number(Number(candle.close).toFixed(2));
        }

        if (!time || !Number.isFinite(close)) continue;

        output[time] = close;
    }

    return output;
}


function fillMissing5mCloses(close5m) {
  const filled = {};
  let lastValue = null;

  // Find the first available value so leading gaps (if any) have a baseline
  const sortedTimes = Object.keys(close5m).sort((a, b) => toMinutes(a) - toMinutes(b));
  for (const t of sortedTimes) {
    if (typeof close5m[t] === "number" && !Number.isNaN(close5m[t])) {
      lastValue = close5m[t];
      break;
    }
  }

  if (lastValue === null) {
    return filled; // Nothing to carry forward if the whole object is empty
  }

  // Standard 5m session slots from 09:15 to 15:25 (75 slots total)
  const SESSION_END_MIN = 15 * 60 + 25;

  for (let mins = MARKET_OPEN_MIN; mins <= SESSION_END_MIN; mins += 5) {
    const slot = toHHMM(mins);
    const val = close5m[slot];

    if (typeof val === "number" && !Number.isNaN(val)) {
      lastValue = val;
      filled[slot] = val;
    } else {
      // Missing slot -> carry forward previous value
      filled[slot] = lastValue;
    }
  }

  return filled;
}

/**
 * Groups a { "HH:MM": close } object into buckets of `sizeMin` minutes starting at 09:15.
 * With close-only data, a bucket's close is the close of its LAST 5m candle.
 */
function aggregateCloses(close5m, sizeMin) {
  const out = {};
  const entries = Object.entries(close5m).sort((a, b) => toMinutes(a[0]) - toMinutes(b[0]));

  for (const [time, close] of entries) {
    const mins = toMinutes(time);
    const bucketStart = MARKET_OPEN_MIN + Math.floor((mins - MARKET_OPEN_MIN) / sizeMin) * sizeMin;
    out[toHHMM(bucketStart)] = close; // later candles overwrite earlier ones, so the last close wins
  }
  return out;
}

function buildHigherTimeframes(close5m) {
  return {
    close15m: aggregateCloses(close5m, 15),
    close60m: aggregateCloses(close5m, 60),
  };
}




// ------------------------------------------
// FETCH TOKEN SYMBOL MAP WITH RETRIES
// ------------------------------------------
async function getTokenSymbolMap() {
  const url =    "https://api2.nextorbitals.in/api/tradingAPI/save_token.php";

  const maxRetries = 5;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(
        `Fetching token symbol map | Attempt ${attempt}/${maxRetries}`
      );

      const response = await axios.get(url, {
        timeout: 90000,
        headers: {
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0",
          Connection: "keep-alive",
        },
        // validateStatus: status => status >= 200 && status < 300,
      });

      const tokenMap = response.data?.token_symbol_map;
      logger.info(`Token 7: ${tokenMap}`);
      if (!tokenMap || typeof tokenMap !== "object") {
        throw new Error("Invalid token_symbol_map in API response");
      }

      logger.info(`Token symbol map loaded successfully. Total tokens: ${Object.keys(tokenMap).length}` );

      logger.info(`Token 7: ${tokenMap["7"]}`);

      return tokenMap;

    } catch (error) {
      logger.error(`Token map fetch failed | Attempt ${attempt}/${maxRetries} | ${error.response?.status || error.code || "ERROR"} | ${error.message}`);

      // if (attempt === maxRetries) {
      //   throw error;
      // }

      // Exponential retry delay
      // await new Promise(resolve =>
      //   setTimeout(resolve, attempt * 3000)
      // );
    }
  }
}


// ------------------------------------------
// PROCESS ALL MISSING DATES
// ------------------------------------------

async function processMissingClosePrices() {


    // const tokens = await fetch('https://api2.nextorbitals.in/api/tradingAPI/save_token.php');
    // const tokenSymbolMap = await tokens.json();
    const tokenMap = await getTokenSymbolMap();

    const missingData = await getMissingClosePriceDates();

    logger.info(`Total missing records: ${missingData.length}`);
    // Initialize SmartAPI
    smartApi = new SmartAPI({api_key: api_key});
    
    // Generate TOTP
    const totpToken = await generateOTP();
    logger.info(`TOTP generated: ${totpToken}`);
    
    // THIS NEEDS AWAIT - Add proper error handling
    let sessionData;
    try {
        sessionData = await smartApi.generateSession(client_code, password, totpToken);
        logger.info(`Session data received: ${JSON.stringify(sessionData)}`);
    } catch (sessionError) {
        logger.error(`Session generation failed: ${sessionError}`);
        resolveWebSocketPromise(`Authentication failed: ${sessionError.message}`);
        return;
    }
    
    // Validate session data
    if (!sessionData || !sessionData.status) {
        const errorMsg = sessionData?.message || 'Unknown authentication error';
        logger.error(`Session invalid: ${errorMsg}`);
        resolveWebSocketPromise(`Authentication failed: ${errorMsg}`);
        return;
    }
    
    const authToken = sessionData.data.jwtToken;
    const feedToken = sessionData.data.feedToken;
    
    if (!authToken || !feedToken) {
        logger.error("Missing tokens in session data");
        resolveWebSocketPromise('Authentication failed: Missing tokens');
        return;
    }

    // logger.info("Authentication successful, fetching tokens...");

    const completedRecords = [];
    let totalmissing = missingData.length;
    let processed = 0;

    for (const item of missingData) {

        try {

            const [token, date] = item.key.split("_");
            const exchange = "NSE";
            
            var candles5m;

            // Fetch 5-minute candles.
            candles5m = await getHistoricalCandles(
                smartApi,
                token,
                exchange,
                "FIVE_MINUTE",
                date
            );
            
            // If no 5-minute candles, don't save an empty record.
            if (!candles5m.length) {
                logger.info(`No historical data found: ${item.key}`);
                await sleep(1000);
                candles5m = await getdataFromYahoo(`${tokenMap[`${token}`]}.NS`,date);
                // const candles5m = await getdataFromNSE();
                if (!candles5m.length) {
                  logger.info(`No historical data found: ${item.key}`);
                  continue;
              }
            }

            const close5mOLD = await convertCandlesToObject(candles5m);
            const close5m =  await fillMissing5mCloses(close5mOLD);
            const { close15m, close60m } = buildHigherTimeframes(close5m);

            // Last 5-minute candle closing price.
            const closeValues = Object.values(close5mOLD);
            const dayClose = closeValues.length ? Number(closeValues[closeValues.length - 1].toFixed(2)) : 0;
            // logger.info(`${JSON.stringify(close5m)}`)
            // logger.info(`${JSON.stringify(close15m)}`)
            // logger.info(`${JSON.stringify(close60m)}`)
            completedRecords.push({
                key: item.key,

                value: {
                    "5m": close5m,
                    "15m": close15m,
                    "60m": close60m,
                    "day": dayClose,
                    "isDirty": false
                }
            });
            processed += 1;
            // logger.info(`Processed ${processed}/${totalmissing}: ${item.key}`);
            logger.info(`Fetched token ${token} for ${date} Remaning ${totalmissing - processed} records and Processed ${processed}/${totalmissing}`);
            await sleep(500);
            // if(completedRecords.length > 0){
            //   break;
            // }
        } catch (error) { 

            logger.info(  `Failed processing ${item.key}: ${error.message}` );
        }
    }
    
    // logger.info(`Completed processing. Total completed records: ${JSON.stringify(completedRecords)}`);
    // ------------------------------------------
    // SEND COMPLETED RECORDS TO PHP
    // ------------------------------------------
    if (completedRecords.length > 0) {

        const chunkSize = 600;

        for (let i = 0; i < completedRecords.length;  i += chunkSize ) {

            const chunk = completedRecords.slice(i, i + chunkSize );
            // logger.info(`chunk ${JSON.stringify(chunk)}`)
            try {

                const saveResult = await saveMissingClosePriceData(chunk);

                logger.info( `Saved ${chunk.length} records: ${JSON.stringify(saveResult)}`);

            } catch (error) {

                logger.error(`Failed saving chunk: ${error.message}`);
            }
        }
    }

    logger.info(`Processing completed. Total saved candidates: ${completedRecords.length}`);

    return completedRecords;
}






module.exports = { processMissingClosePrices,fetchIndexStocks};