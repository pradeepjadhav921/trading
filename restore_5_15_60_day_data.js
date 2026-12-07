const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');
const axios = require('axios');
const logger = require('./logger'); // Import the logger
const { SmartAPI, WebSocketV2 } = require("smartapi-javascript");
const {  TOTP,  NobleCryptoPlugin,  ScureBase32Plugin,} = require("otplib");





const api_key = 'lco3vRX5';
const client_code = "AACG491349";
const password = "1996";
const totp_secret = "XOIO4ZTTUAGBBGPSB7YW7OEJGE";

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



const CLOSE_PRICE_API =    "https://api2.nextorbitals.in/api/tradingAPI/closeprice_api.php";

const SAVE_MISSING_API =    "https://your-domain.com/find_missing_dates.php";


// ------------------------------------------
// GET MISSING DATES
// ------------------------------------------

async function getMissingClosePriceDates() {

    const response = await fetch(CLOSE_PRICE_API);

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

    const response = await fetch(SAVE_MISSING_API, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        body: JSON.stringify(items)
    });

    const result = await response.json();

    if (!response.ok || !result.success) {
        throw new Error(
            `Save API failed: ${JSON.stringify(result)}`
        );
    }

    return result;
}


// ------------------------------------------
// FETCH HISTORICAL CANDLES
// ------------------------------------------

async function getHistoricalCandles(
    smartApi,
    token,
    exchange,
    interval,
    date
) {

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

    if (!result || !result.status || !Array.isArray(result.data)) {
        logger.warn(
            `No candle data for token ${token}, date ${date}, interval ${interval}`
        );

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

        // SmartAPI candle format:
        // [timestamp, open, high, low, close, volume]

        const timestamp = new Date(candle[0]);

        const time = timestamp.toLocaleTimeString(
            "en-GB",
            {
                timeZone: "Asia/Kolkata",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false
            }
        );

        output[time] = Number(candle[4]);
    }

    return output;
}


// ------------------------------------------
// PROCESS ALL MISSING DATES
// ------------------------------------------

async function processMissingClosePrices() {

    await getAllIndices();

    const missingData = await getMissingClosePriceDates();

    logger.info(`Total missing records: ${missingData.length}`);

    const completedRecords = [];

    for (const item of missingData) {

        try {

            const [token, date] = item.key.split("_");

            // tokenMap should contain exchange information.
            // Example: { "7": { exchange: "NSE" } }

            const tokenInfo = tokenMap[token];

            if (!tokenInfo) {
                logger.warn(`Token mapping not found: ${token}`);
                continue;
            }

            const exchange = tokenInfo.exchange || "NSE";

            logger.info(`Fetching token ${token} for ${date}`);

            // Fetch 5-minute candles.
            const candles5m = await getHistoricalCandles(
                smartApi,
                token,
                exchange,
                "FIVE_MINUTE",
                date
            );

            // Fetch 15-minute candles.
            const candles15m = await getHistoricalCandles(
                smartApi,
                token,
                exchange,
                "FIFTEEN_MINUTE",
                date
            );

            // Fetch 60-minute candles.
            const candles60m = await getHistoricalCandles(
                smartApi,
                token,
                exchange,
                "ONE_HOUR",
                date
            );

            // If no 5-minute candles, don't save an empty record.
            if (!candles5m.length) {
                logger.warn(`No historical data found: ${item.key}`);
                continue;
            }

            const close5m = convertCandlesToObject(candles5m);
            const close15m = convertCandlesToObject(candles15m);
            const close60m = convertCandlesToObject(candles60m);

            // Last 5-minute candle closing price.
            const dayClose = Number(
                candles5m[candles5m.length - 1][4]
            );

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

        } catch (error) {

            logger.error(
                `Failed processing ${item.key}: ${error.message}`
            );
        }
    }


    // ------------------------------------------
    // SEND COMPLETED RECORDS TO PHP
    // ------------------------------------------

    if (completedRecords.length > 0) {

        const chunkSize = 100;

        for (
            let i = 0;
            i < completedRecords.length;
            i += chunkSize
        ) {

            const chunk = completedRecords.slice(
                i,
                i + chunkSize
            );

            try {

                const saveResult = await saveMissingClosePriceData(chunk);

                logger.info(
                    `Saved ${chunk.length} records: ${JSON.stringify(saveResult)}`
                );

            } catch (error) {

                logger.error(
                    `Failed saving chunk: ${error.message}`
                );
            }
        }
    }

    logger.info(
        `Processing completed. Total saved candidates: ${completedRecords.length}`
    );

    return completedRecords;
}






module.exports = { processMissingClosePrices};