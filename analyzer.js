const logger = require('./logger');

// Configuration and Buffer
const IST_OFFSET = 5.5 * 60 * 60 * 1000;
const _buffer = {};
const market_start = "09:15:00";
const intraday_end = "15:30:00";

/**
 * Formats time object to readable string
 * @param {Object} timeObj - { hour: number, minute: number }
 * @returns {string} Formatted time (HH:MM)
 */
function formatTime(timeObj) {
    return `${String(timeObj.hour).padStart(2, '0')}:${String(timeObj.minute).padStart(2, '0')}:00`;
}

/**
 * Helper to check time bounds and format dates in IST
 */
function getISTDetails(exchangeTimestamp) {
    // 1. Safety check: ensure we have a valid number
    const ts = Number(exchangeTimestamp);
    if (isNaN(ts) || ts === 0) {
        // Fallback to current time if timestamp is missing or invalid
        const now = new Date();
        return { 
            istDate: now, 
            timeStr: now.toTimeString().split(' ')[0], 
            dateStr: now.toISOString().split('T')[0] 
        };
    }

    // 2. Create date object. Angel One V2 usually sends milliseconds.
    const date = new Date(ts);
    
    // Check if the resulting date is valid
    if (isNaN(date.getTime())) {
        throw new Error(`Invalid Date generated from timestamp: ${exchangeTimestamp}`);
    }

    // 3. IST Conversion using Offset
    const istDate = new Date(date.getTime());
    
    // 4. Safe ISO Splitting
    const isoString = istDate.toISOString();
    const dateStr = isoString.split('T')[0];
    const timeStr = isoString.split('T')[1].split('.')[0];
    
    return { istDate, timeStr, dateStr };
}

/**
 * Logic to categorize ticks into time buckets (e.g., 5m, 15m)
 */
// function getMarketBucket(date, minutes) {
//     const totalMinutes = date.getHours() * 60 + date.getMinutes();
//     const bucketIndex = Math.floor(totalMinutes / minutes);
//     return bucketIndex;
// }
/**
 * Calculates buckets relative to the day's first recorded tick.
 * If first tick is 14:47, 5m snap is 14:45.
 * 60m intervals will then be 14:45, 15:45, 16:45.
 */
function getMarketBucket(date, minutes, referenceStartTime = null) {
    const currentTotalMinutes = date.getHours() * 60 + date.getMinutes();
    
    if (!referenceStartTime) {
        // Default: Round to the nearest 5-minute floor as the "Start of Day"
        return Math.floor(currentTotalMinutes / 5) * 5;
    }

    // Calculate how many minutes have passed since the first tick
    const minutesSinceStart = currentTotalMinutes - referenceStartTime;
    
    // Find how many full 'intervals' have passed
    const intervalsPassed = Math.floor(minutesSinceStart / minutes);
    
    // The bucket time is: Reference Start + (Intervals * Interval Length)
    const bucketTotalMinutes = referenceStartTime + (intervalsPassed * minutes);
    
    const hours = Math.floor(bucketTotalMinutes / 60);
    const mins = bucketTotalMinutes % 60;
    
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}


/**
 * Feed your Angel One WebSocket tick directly into this function
 */
function processWebsocketTick(tickData,marketStart,marketEnd) {
    // 🛑 GUARDRAIL: Drop ticks outside the current active window bounds
    // console.log("DATA TYPE:", typeof tickData, "DATA VALUE:", tickData);
    if (tickData === "pong") {
        return;
    }
    const { token, last_traded_price, exchange_timestamp } = tickData;
    const ltp = last_traded_price / 100.0;
    const findToken = "509";

    const { istDate, timeStr, dateStr } = getISTDetails(Number(exchange_timestamp));

    // Define Post-Market Buffer (30 mins after intraday_end)
    const postMarketEnd = "16:00:00";

    // 🛑 GUARDRAIL: Drop ticks outside the current active window bounds
    if (timeStr < market_start || timeStr > postMarketEnd || tickData === "pong" ) {
        return;
    }

    const isPostMarket = timeStr > formatTime(marketEnd);

    // Logging specific token for debugging
    // console.log("TYPE:", typeof tickData, "VALUE:", tickData);
    // const cleanToken = (tickData.token).replace(/"/g, "");
    const cleanToken = JSON.parse(tickData.token);
    // const cleanToken = data.token;
    // console.log("DATA TYPE:", typeof tickData, "DATA VALUE:", data);
    // console.log("TYPE:", typeof tickData, "VALUE:", tickData , typeof cleanToken);
    // console.log(`Received tick for token ${cleanToken} ${cleanToken == "509"} ${cleanToken == 509}at IST time ${timeStr} with LTP ${ltp}`);
    if (cleanToken === "509") {
        console.log(`Tick for ${findToken}:`,tickData);
        // logger.info(`Tick for 509: ${JSON.stringify(tickData)}`);
    }

    const bufferKey = `${token}_${dateStr}`;

    // 1. Initialize buffer on fresh start
    if (!_buffer[bufferKey]) {
        const now = istDate;
        // Snap the very first start to a clean 5m boundary (e.g., 14:47 -> 14:45)
        const firstTickTotalMinutes = now.getHours() * 60 + now.getMinutes();
        const snappedStart = Math.floor(firstTickTotalMinutes / 5) * 5;

        _buffer[bufferKey] = { 
            '5m': {}, '15m': {}, '60m': {}, 
            'day': ltp, 
            'isDirty': true,
            'referenceStart': snappedStart // Store this for the rest of the day
        };
    }

    const refStart = _buffer[bufferKey].referenceStart;

    // 2. Generate Buckets relative to that start
    const b5m = getMarketBucket(istDate, 5, refStart);
    const b15m = getMarketBucket(istDate, 15, refStart);
    const b60m = getMarketBucket(istDate, 60, refStart);

    // 3. Update the buffer
    if (!isPostMarket) {
        _buffer[bufferKey]['5m'][b5m] = ltp;
        _buffer[bufferKey]['15m'][b15m] = ltp;
        _buffer[bufferKey]['60m'][b60m] = ltp;
    }

    // Always update daily LTP and mark as dirty for DB updates
    _buffer[bufferKey]['day'] = ltp;
    _buffer[bufferKey]['isDirty'] = true;
    // console.log(`Updated buffer for token ${token} on ${dateStr}:`, _buffer[bufferKey]);
}

module.exports = { processWebsocketTick, _buffer };