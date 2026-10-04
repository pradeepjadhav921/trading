// CommonJS imports
const YahooFinance = require("yahoo-finance2").default;
const { writeFileSync } = require("fs");
const axios = require("axios");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");
let { SmartAPI } = require('smartapi-javascript');
const { TOTP } = require("totp-generator");
const { exit } = require("process");

// Extend dayjs with plugins
dayjs.extend(utc);
dayjs.extend(timezone);



// 🔥 Add this global reference variable to hold the resolver hook
let resolveWebSocketPromise = null;
let isWebSocketConnected = false;
let web_socket = null;
const api_key = 'FSlBIKVA';
const client_code = "G44313";
const password = "3580";
const totp_secret = "XSKZLKYBW455YGANM2CMDLAUPU";
let smartApi = new SmartAPI({
	api_key: api_key, // PROVIDE YOUR API KEY HERE
	// OPTIONAL : If user has valid access token and refresh token then it can be directly passed to the constructor.
	// access_token: "YOUR_ACCESS_TOKEN",
	// refresh_token: "YOUR_REFRESH_TOKEN"
});

async function login() {
  try {
    const totpToken = await TOTP.generate(totp_secret);
    const session = await smartApi.generateSession(client_code, password, totpToken.otp);
    // console.log("Session:", session);

    // const profile = await smartApi.getProfile();
    // console.log("Profile:", profile);

    console.log("Login successful!");
    return session;
  } catch (err) {
    console.error("Login failed:", err);
  }
}

async function logOut() {
  const session = await smartApi.logout()
}


const yahooFinance = new YahooFinance();

// Helper: Delay execution to prevent rate limiting
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


async function fetchYearlyData(symbol, fromDate, toDate, retries = 2) {

  try {
     const jar = new CookieJar();
    const client = wrapper(
        axios.create({
        jar,
        // NO withCredentials: true
        headers: {
            'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
            Accept: 'application/json, text/plain, */*',
            'Accept-Language': 'en-US,en;q=0.9',
            Referer: 'https://www.nseindia.com/',
            Origin: 'https://www.nseindia.com',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
        },
        })
    );

    // 1) Initialize session
    const homeRes = await client.get('https://www.nseindia.com/', {
        headers: { Host: 'www.nseindia.com' },
    });

    console.log('Home status:', homeRes.status); 
    console.log('Set-Cookie:', homeRes.headers['set-cookie']);

    await new Promise(r => setTimeout(r, 800));

    // 2) API call (same client & jar)
    const url =
        'https://www.nseindia.com/api/NextApi/apiClient/GetQuoteApi' +
        '?functionName=getHistoricalTradeData' +
        `&symbol=${symbol}` +
        '&series=BL,T0,EQ,AF' +
        `&fromDate=${fromDate}` +
        `&toDate=${toDate}`;

    const res = await client.get(url, {
        headers: { Host: 'www.nseindia.com' },
    });

    console.log(res.data);
  } catch (error) {
    // If blocked with 403, re-initialize the session and retry
    if (error.response && error.response.status === 403 && retries > 0) {
      console.warn(`[403 Blocked] Re-initializing session for ${symbol}... (${retries} retries left)`);
      await sleep(3000); // Wait 3 seconds before re-authenticating
      await initSession();
      return fetchYearlyData(symbol, fromDate, toDate, retries - 1);
    }

    console.error(`Error fetching ${symbol}:`, error.message);
    return [];
  }
}

async function fetch25Years(symbol) {
  const allData = [];
  const end = dayjs(); // today
  const start = end.subtract(25, "year");

  // Loop year by year
  for (let year = start.year(); year <= end.year(); year++) {
    // Calculate from and to dates
    // const fromDate = dayjs(`${year}-01-01`).format("DD-MM-YYYY");
    // const toDate = year === end.year() ? end.format("DD-MM-YYYY") : dayjs(`${year}-12-31`).format("DD-MM-YYYY");
    const fromDate = `01-07-${year}`;
    const toDate   = `30-06-${year + 1}`;

    console.log(`Fetching ${symbol} from ${fromDate} to ${toDate}`);
    await initNseSession();
    const yearlyData = await fetchYearlyData(symbol, fromDate, toDate);
    allData.push(...yearlyData);
    
    // Add a small delay to avoid rate limiting
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  console.log(`Total candles for ${symbol}: ${allData.length}`);
  
  if (allData.length === 0) {
    console.warn(`No data found for ${symbol}`);
    return {};
  }

  // Sort data by date (ascending)
  allData.sort((a, b) => a.Date.valueOf() - b.Date.valueOf());

  // =========================
  // Weekly resample (get last trading day of each week)
  // =========================
  const weeklyMap = new Map();
  allData.forEach(row => {
    const weekStart = row.Date.startOf("week"); // Sunday or Monday depending on locale
    const weekKey = weekStart.format("YYYY-MM-DD");
    // Keep overwriting to get the last close of the week
    weeklyMap.set(weekKey, {
      Date: weekStart.add(1, "day"), // Move to Monday
      Close: row.Close
    });
  });

  const weeklySeries = Array.from(weeklyMap.values())
    .sort((a, b) => a.Date.valueOf() - b.Date.valueOf());

  // =========================
  // Monthly resample (last trading day of month)
  // =========================
  const monthlyMap = new Map();
  allData.forEach(row => {
    const monthKey = row.Date.format("YYYY-MM");
    // Keep overwriting to get the last close of the month
    monthlyMap.set(monthKey, row.Close);
  });

  // =========================
  // Build month-wise rows
  // =========================
  const datePriceMap = {};
  const rows = [];
  
  for (const [monthStr, monthClose] of monthlyMap.entries()) {
    // Get all weeks for this month
    const monthWeeks = weeklySeries.filter(w => 
      w.Date.format("YYYY-MM") === monthStr
    );
    
    // Create weeks JSON object
    const weeksJson = {};
    monthWeeks.forEach(w => {
      weeksJson[w.Date.format("YYYY-MM-DD")] = w.Close;
    });
    
    datePriceMap[monthStr] = monthClose;
    
    rows.push({
      token: symbol,  // Fixed: was ySymbol, should be symbol
      Month: monthStr,
      Weeks: weeksJson,
      MonthClose: monthClose,
    });
  }

  console.log(`Result for ${symbol}: ${rows.length} months`);
  // Preview first few months
  if (rows.length > 0) {
    console.table(rows.slice(0, 5));
  }
  
  return datePriceMap;
}



















async function fetchAngelOneDataWithMap(tokens, uniqueTokens, smartApi) {
  const masterBuffer = {};

  // Define date range (25 years back)
  const endDate = dayjs();
  const startDate = endDate.subtract(26 * 365 + 4, "day");
  let count = 0;

  for (const token of tokens) { //['3721']
    console.log(`Fetching 25 years of data for token ${token}`);
    let allRows = [];
    let currentStart = startDate;

    while (currentStart.isBefore(endDate)) {
      const candidateEnd = currentStart.add(1900, "day");
      const currentEnd = candidateEnd.isBefore(endDate) ? candidateEnd : endDate;

      const historicParam = {
        exchange: "NSE",
        symboltoken: String(token),
        interval: "ONE_DAY",
        fromdate: currentStart.format("YYYY-MM-DD 09:15"),
        todate: currentEnd.format("YYYY-MM-DD 15:30")
      };


      let success = false;
      const maxRetries = 3;

      for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
          await sleep(500); // rate limit
          const response = await smartApi.getCandleData(historicParam);
          // Add detailed logging
          // console.log('Full response:', JSON.stringify(response, null, 2));
          if (response && response.status && response.data) {
            response.data.forEach(row => {
              const [ts, , , , close] = row;
              allRows.push({
                Date: dayjs(ts),
                Close: parseFloat(close)
              });
            });
            // if(String(token) === String(1023)) {
            //   console.log(
            //     `Got data for ${token} ${currentStart.format("YYYY-MM-DD")} to ${currentEnd.format("YYYY-MM-DD")} ({response.data.length} rows ${JSON.stringify(response.data)} )`
            //   );
            // }
            success = true;
            break;
          } else {
            console.log(
              `No valid data for ${currentStart.format("YYYY-MM-DD")} to ${currentEnd.format("YYYY-MM-DD")} (Attempt ${attempt + 1}/${maxRetries})`
            );
          }
        } catch (e) {
          console.log(`Error fetching chunk ${currentStart.format()}–${currentEnd.format()}: ${e}`);
          const waitTime = 5000 * Math.pow(2, attempt); // 5s, 10s, 20s
          console.log(`Retrying in ${waitTime / 1000}s...`);
          await sleep(waitTime);
        }
      }

      if (!success) {
        console.log(`Failed to fetch chunk ${currentStart.format("YYYY-MM-DD")}–${currentEnd.format("YYYY-MM-DD")} after ${maxRetries} attempts`);
      }

      currentStart = currentEnd.add(1, "day");
    }

    if (allRows.length === 0) {
      console.error(`No data collected for token ${token}`);
      continue;
    }

    // Sort by date
    allRows.sort((a, b) => a.Date.valueOf() - b.Date.valueOf());

    // =========================
    // Weekly resample (Sunday → shift to Monday)
    // =========================
    const weeklyMap = new Map();
    allRows.forEach(row => {
      const weekKey = row.Date.startOf("week"); // Sunday
      weeklyMap.set(weekKey.format("YYYY-MM-DD"), row.Close);
    });

    const weeklySeries = {};
    
    weeklyMap.forEach((price, weekKey) => {
      const monday = dayjs(weekKey).add(1, "day"); // shift to Monday
      weeklySeries[ monday.format("YYYY-MM-DD")] = { Close: Number(price.toFixed(2)) , adjClose: Number(price.toFixed(2))};
    });
    
    
    
    // Array.from(weeklyMap.entries()).map(([weekKey, price]) => {
    //   const monday = dayjs(weekKey).add(1, "day"); // shift to Monday
    //   return {
    //     Date: monday.format("YYYY-MM-DD"),
    //     Close: Number(price.toFixed(2))
    //   };
    // });

    // =========================
    // Monthly resample (last trading day of month)
    // =========================
    const monthlyMap = new Map();
    allRows.forEach(row => {
      const monthKey = row.Date.format("YYYY-MM");
      monthlyMap.set(monthKey, row.Close);
    });

    const monthlySeries = {};
    monthlyMap.forEach((price, monthKey) => {
      monthlySeries[monthKey] = { Close: Number(price.toFixed(2)) , adjClose: Number(price.toFixed(2))};
    });

    // console.log(`${uniqueTokens[token]} monthly_series`, monthlySeries);
    // weekmasterBuffer[uniqueTokens[token]] = { Weekly: weeklySeries, Monthly: monthlySeries };
    masterBuffer[Number(token)] = { Weekly: weeklySeries, Monthly: monthlySeries };
    count += 1;
    console.log(`Completed ${count} resampling for token ${token}: ${Object.keys(weeklySeries).length} weeks, ${Object.keys(monthlySeries).length} months`);
    // console.log(monthlySeries);    
  }

  return masterBuffer;
}



// =========================
// 3. Download monthly historical data
//   got like list of map
//    {
//         date: 2024-09-30T18:30:00.000Z,
//         high: 884.3250122070312,
//         volume: 724470558,
//         open: 862,
//         low: 806.5,
//         close: 867.8499755859375,
//         adjClose: 842.3438110351562
//     },
// =========================
async function fetchMonthlyAdjClose(tokens, uniqueTokens, startDate, endDate) {
  const pricesBySymbol = {};
  let count = 0;
  for (const token of tokens) {
    try {
        
      const result = await yahooFinance.historical(`${uniqueTokens.get(Number(token))}.NS`, {
        period1: startDate,
        period2: endDate,
        interval: "1mo", // monthly
        events: "history"
      });
    //   console.info(`result  ${result}.`);
      // Build simplified series with normalized YYYY-MM dates
      let mapdateprice = {};
      // const series = 
      result
        // .filter(r => r.adjClose != null)
        .map(r => {
          const localDate = new Date(r.date);
          const yyyyMm = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}`;
        //   console.info(`result  ${r.adjClose} ${r.close} ${r.date} ${r.high} ${r.low} ${r.open} ${r.volume}.`);
        mapdateprice[yyyyMm] = Number(r.adjClose.toFixed(2));
          return {
            date: yyyyMm,        // normalized month label
            adjClose: Number(r.adjClose.toFixed(2)),  // adjusted close
          };
      });
        

        // console.info(`before merge ${symbol}. ${series.length} ${Object.keys(mapdateprice).length}`);

        // for (const [month, price] of Object.entries(mapdateprice)) {
        //     // console.log(`month=${month}, price=${price}`);
        //     if (!series.find(s => s.date === month)) {
        //         console.warn(`month=${month}, price=${price}`);
        //         series.push({ date: month, adjClose: Number(price.toFixed(2)) });
        //     }
        // }

        // series.sort((a, b) => a.date.localeCompare(b.date));

        // console.info(`After merge ${symbol}. ${series.length}`);


      // if (series.length === 0) {
      //   console.warn(`No data for ${symbol}, skipping.`);
      //   continue;
      // }

      pricesBySymbol[token] = mapdateprice;
      count+=1;
      console.info(`Compleated  ${count}. ${Object.keys(pricesBySymbol).length}`);

    } catch (err) {
      console.error(`Error fetching ${uniqueTokens.get(Number(token))}:`, err.message);
    }
  }

  return pricesBySymbol;
}

// =========================
// 4. Compute % above 20-month SMA
// =========================
function computePctAbove200Sma(pricesBySymbol) {
  const symbols = Object.keys(pricesBySymbol);
  if (symbols.length === 0) {
    throw new Error("No valid price data retrieved. Check symbols and date range.");
  }

  // Convert your structured data into the format needed
  const formattedData = {};
  const dateMap = new Map();
  
  for (const symbol of symbols) {
    const symbolData = pricesBySymbol[symbol];
    const monthlyData = symbolData.Monthly; // Using Monthly data
    
    if (!monthlyData) {
      console.warn(`No Monthly data for ${symbol}`);
      continue;
    }
    
    // Convert Monthly object to array of {date, close, adjClose}
    const series = Object.entries(monthlyData)
      .map(([date, values]) => ({
        date: date, // "YYYY-MM" format
        close: values.Close,
        adjClose: values.adjClose
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
    
    formattedData[symbol] = series;
    
    // Build date map
    for (const row of series) {
      const { date, close, adjClose } = row;
      if (!dateMap.has(date)) {
        dateMap.set(date, {});
      }
      dateMap.get(date)[symbol] = { close, adjClose };
    }
  }

  const sortedDates = Array.from(dateMap.keys()).sort();
  const closeMatrix = sortedDates.map(date => ({ 
    date, 
    prices: dateMap.get(date) 
  }));
  
  console.log("closeMatrix length:", closeMatrix.length);

  const window = 200; // 200-month SMA
  const results = [];
  const symbolsCount = Object.keys(formattedData).length;

  for (let i = window - 1; i < closeMatrix.length; i++) {
    const currentRow = closeMatrix[i];
    const counts = { 
      totalSymbols: 0, 
      aboveSMA: 0,
      aboveSMAbyA: 0 
    };

    for (const symbol of Object.keys(formattedData)) {
      // Calculate SMA 200 using Close prices
      const closeValues = [];
      for (let j = 0; j < window; j++) {
        const priceData = closeMatrix[i - j].prices[symbol];
        if (priceData == null || priceData.close == null) break;
        closeValues.push(Number(priceData.close.toFixed(2)));
      }
      
      // Skip if we don't have enough data points
      if (closeValues.length < window) continue;
      
      // Calculate SMA 200 using Close prices
      const sma200 = Number((closeValues.reduce((a, b) => a + b, 0) / window).toFixed(2));
      
      // Get current adjClose price for comparison
      const currentPriceData = closeMatrix[i].prices[symbol];
      if (!currentPriceData || currentPriceData.adjClose == null) continue;


      const currentClose = Number(currentPriceData.close.toFixed(2));
      
      const currentAdjClose = Number(currentPriceData.adjClose.toFixed(2));
      
      counts.totalSymbols++;
      if (currentAdjClose >= sma200) {
        counts.aboveSMA++;
      }
      if (currentClose >= sma200) {
        counts.aboveSMAbyA++;
      }
      
      // Debug logging for specific date
      if (currentRow.date === '2017-09') {
        console.log(`${currentRow.date} - ${symbol}: adjClose=${currentAdjClose}, SMA200(Close)=${sma200}, above=${currentAdjClose >= sma200}`);
      }
    }

    if (counts.totalSymbols > 0) {
      results.push({
        date: currentRow.date,
        pct_above_200m_sma: ((counts.aboveSMA / symbolsCount) * 100).toFixed(2),
        pct_above_200m_smabyActive: ((counts.aboveSMAbyAy / counts.totalSymbols) * 100).toFixed(2),
        totalSymbols: symbolsCount,
        totalActiveSymbols: counts.totalSymbols,
        aboveSMA: counts.aboveSMA,
        belowSMA: counts.totalSymbols - counts.aboveSMA,
        pctOfActiveAboveSMA: ((counts.aboveSMA / counts.totalSymbols) * 100).toFixed(2)
      });
    }
  }

  return results;
}

function computePctAbove200SmaFromWeekly(pricesBySymbol) {
  const symbols = Object.keys(pricesBySymbol);
  if (symbols.length === 0) {
    throw new Error("No valid price data retrieved.");
  }

  const formattedData = {};
  const dateMap = new Map();
  
  for (const symbol of symbols) {
    const symbolData = pricesBySymbol[symbol];
    const weeklyData = symbolData.Weekly; // Using Weekly data
    
    if (!weeklyData) {
      console.warn(`No Weekly data for ${symbol}`);
      continue;
    }
    
    formattedData[symbol] = weeklyData
      .sort((a, b) => a.Date.localeCompare(b.Date));
    
    for (const row of weeklyData) {
      const { Date: date, Close: close, adjClose } = row;
      if (!dateMap.has(date)) {
        dateMap.set(date, {});
      }
      dateMap.get(date)[symbol] = { close, adjClose };
    }
  }

  const sortedDates = Array.from(dateMap.keys()).sort();
  const closeMatrix = sortedDates.map(date => ({ 
    date, 
    prices: dateMap.get(date) 
  }));

  const window = 200; // 200-week SMA
  const results = [];
  const symbolsCount = Object.keys(formattedData).length;

  for (let i = window - 1; i < closeMatrix.length; i++) {
    const currentRow = closeMatrix[i];
    const counts = { totalSymbols: 0, aboveSMA: 0 };

    for (const symbol of Object.keys(formattedData)) {
      const closeValues = [];
      for (let j = 0; j < window; j++) {
        const priceData = closeMatrix[i - j].prices[symbol];
        if (priceData == null || priceData.close == null) break;
        closeValues.push(Number(priceData.close.toFixed(2)));
      }
      
      if (closeValues.length < window) continue;
      
      const sma200 = Number((closeValues.reduce((a, b) => a + b, 0) / window).toFixed(2));
      
      const currentPriceData = closeMatrix[i].prices[symbol];
      if (!currentPriceData || currentPriceData.adjClose == null) continue;
      
      const currentAdjClose = Number(currentPriceData.adjClose.toFixed(2));
      
      counts.totalSymbols++;
      if (currentAdjClose >= sma200) counts.aboveSMA++;
    }

    if (counts.totalSymbols > 0) {
      results.push({
        date: currentRow.date,
        pct_above_200_sma: ((counts.aboveSMA / symbolsCount) * 100).toFixed(2),
        totalSymbols: symbolsCount,
        activeSymbols: counts.totalSymbols,
        aboveSMA: counts.aboveSMA,
        belowSMA: counts.totalSymbols - counts.aboveSMA
      });
    }
  }

  return results;
}

// Update angelData with mapofdatePrice values
function updateAdjCloseWithMonthlyData(angelData, mapofdatePrice) {
  // Iterate through each symbol in angelData
  for (const [angelSymbol, angelDataObj] of Object.entries(angelData)) {
    // Extract the base symbol without exchange suffix (e.g., "TATACOMM.NS" -> "TATACOMM")
    const baseSymbol = angelSymbol.replace(/\.(NS|BSE)$/, '');
    
    // Check if this symbol exists in mapofdatePrice
    if (mapofdatePrice.hasOwnProperty(baseSymbol)) {
      // Get the Monthly data from angelData
      const monthlyData = angelDataObj.Monthly;
      const monthlyPriceData = mapofdatePrice[baseSymbol];
      
      // Iterate through each month in the Monthly data
      for (const [monthKey, monthValue] of Object.entries(monthlyData)) {
        // Format: angelData uses "YYYY-MM" format for months
        const formattedMonthKey = monthKey; // Already in "YYYY-MM" format
        
        // Check if this month exists in mapofdatePrice
        if (monthlyPriceData.hasOwnProperty(formattedMonthKey)) {
          // Update the adjClose value
          angelData[angelSymbol].Monthly[monthKey].adjClose = monthlyPriceData[formattedMonthKey];
          if (String(angelSymbol) === String(1023)) {
          
            console.log(`Updated ${angelSymbol} ${monthKey}: adjClose from ${monthValue.adjClose} to ${monthlyPriceData[formattedMonthKey]}`);
           }
      }
      }
    } else {
      console.log(`Symbol ${baseSymbol} not found in mapofdatePrice`);
    }
  }
  
  return angelData;
}

async function sendPost(payload) {
  try {
    const response = await axios.post("https://api2.nextorbitals.in/api/tradingAPI/saveMonth.php", payload, {
      headers: {
        "Content-Type": "application/json"
      }
    });

    console.log("Response:", response.data);
  } catch (error) {
    console.error("Error:", error.message);
  }
}


async function sendPostTosavedata(payload) {
  try {
    const response = await axios.post("https://api2.nextorbitals.in/api/tradingAPI/saveWeekMonth.php", payload, {
      headers: {
        "Content-Type": "application/json"
      }
    });

    console.log("Response:", response.data);
  } catch (error) {
    console.error("Error:", error.message);
  }
}

// =========================
// Split updatedAngelData into N chunks and send sequentially
// =========================
async function sendPostTosavedataInParts(updatedAngelData, parts = 2) {
  const allTokens = Object.keys(updatedAngelData);
  const total = allTokens.length;
  if (total === 0) {
    console.warn("⚠️ updatedAngelData is empty, nothing to send.");
    return;
  }

  const chunkSize = Math.ceil(total / parts);

  console.log(`📦 Splitting ${total} tokens into ${parts} parts (~${chunkSize} tokens each)`);

  for (let partIndex = 0; partIndex < parts; partIndex++) {
    const start = partIndex * chunkSize;
    const end = Math.min(start + chunkSize, total);

    if (start >= end) {
      console.log(`⚠️ Part ${partIndex + 1}: no tokens, skipping.`);
      continue;
    }

    // Build this part's payload
    const chunk = {};
    for (let i = start; i < end; i++) {
      const token = allTokens[i];
      chunk[token] = updatedAngelData[token];
    }

    const payloadStr = JSON.stringify(chunk);
    const sizeKB = (payloadStr.length / 1024).toFixed(1);
    const sizeMB = (payloadStr.length / 1024 / 1024).toFixed(2);

    console.log(`🚀 Sending Part ${partIndex + 1}/${parts} | tokens ${start}–${end - 1} (${end - start} tokens) | size: ${sizeKB} KB (${sizeMB} MB)`);

    try {
      const response = await axios.post(
        "https://api2.nextorbitals.in/api/tradingAPI/saveWeekMonth.php",
        payloadStr,
        {
          headers: { "Content-Type": "application/json" },
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          timeout: 600000 // 10 minutes
        }
      );

      console.log(`✅ Part ${partIndex + 1} response:`, response.data);
    } catch (error) {
      console.error(`❌ Part ${partIndex + 1} failed:`, error.message);
      if (error.response) {
        console.error("   Server responded:", error.response.status, error.response.data);
      }
    }

    // Small pause between parts (optional but kind to the server)
    if (partIndex < parts - 1) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  console.log("🎉 All parts sent.");
}


// =========================
// 5. Main execution
// =========================
async function main() {
    // =========================
    // 1. Define your universe
    // =========================
    const index = 'NIFTY BANK';
    const response = await fetch(`https://api2.nextorbitals.in/api/tradingAPI/save_token.php?index=${index}`);
    const data = await response.json();
    
    // const filteredRows = data.data.filter(row => row.indices === index);
    const filteredRows = data.data;
    console.log(`Fetched ${filteredRows.length} rows`);

    // Build a Map of token → symbol
    const tokenSymbolMap = new Map(
      filteredRows.map(row => [row.token, row.symbol])
    );
    console.log(`Fetched tokenSymbolMap  ${tokenSymbolMap.size} rows for index ${tokenSymbolMap.get(13)}`);


    // Extract the Yahoo Finance symbols (append .NS suffix if needed)
    const SYMBOLS = Array.from(tokenSymbolMap.values()).map(sym => `${sym}`);
    const tokens = Array.from(tokenSymbolMap.keys()).map(t => t);
    // const symbolsCount = SYMBOLS.length;
    // console.log(`Fetched ${JSON.stringify(Object.fromEntries(tokenSymbolMap))} ${SYMBOLS.length} rows for index ${tokens.length}`);
    console.log(`Fetched ${SYMBOLS.length} rows for index ${tokens.length}`);
    // exit(0); // Exit after fetching the symbols for now


    // =========================
    // 2. Date range
    // =========================
    const end = new Date();
    const start = new Date();
    start.setFullYear(end.getFullYear() - 26);
    // Convert to epoch (milliseconds since Jan 1, 1970 UTC)
    const endTimeInMillis = end.getTime();
    const startTimeInMillis = start.getTime();

    console.log("Start epoch:", startTimeInMillis);
    console.log("End epoch:", endTimeInMillis);

    await login();
    const angelData = await fetchAngelOneDataWithMap(tokens, tokenSymbolMap, smartApi);
    // angelData = {"TATACOMM.NS":{"Weekly":{"2000-08-07":{"Close":153.02,"adjClose":153.02},"2000-08-14":{"Close":188.92,"adjClose":188.92},..}"Monthly":{"2000-08":{"Close":169.75,"adjClose":169.75},"2000-09":{"Close":149.07,"adjClose":149.07},..}}
    await logOut();
    const mapofdatePrice = await fetchMonthlyAdjClose(tokens, tokenSymbolMap, start, end); 
    // {"TATACOMM":{"2002-07":44.44,"2002-08":47.38,"2002-09":43.19,..}}
    
    const updatedAngelData = updateAdjCloseWithMonthlyData(angelData, mapofdatePrice);
    // console.log(JSON.stringify(mapofdatePrice));
    // console.log(JSON.stringify(updatedAngelData[1023]));
    // await sendPostTosavedata(JSON.stringify(updatedAngelData));
    await sendPostTosavedataInParts(updatedAngelData, 4); // Split into 2 parts and send sequentially
    // await sendPost(updatedAngelData);

    // const results = await computePctAbove200Sma(updatedAngelData);

    // console.table(results);

    // const header = "date,pct_above_200m_sma,totalSymbols,aboveSMA\n";
    // const rows = results
    //     .map(r =>
    //     `${r.date},${r.pct_above_200m_sma.toFixed(4)},${r.totalSymbols},${r.aboveSMA}`
    //     )
    //     .join("\n");

    // const csvContent = header + rows;
    // writeFileSync("pct_above_200m_sma.csv", csvContent, "utf8");


}


main().catch(err => {
  console.error("Error:", err);
  process.exit(1);
});








