const { _buffer } = require('./analyzer'); // Import the shared buffer
const logger = require('./logger');

/**
 * Formats time object to readable string
 * @param {Object} timeObj - { hour: number, minute: number }
 * @returns {string} Formatted time (HH:MM)
 */
function formatTime(timeObj) {
    return `${String(timeObj.hour).padStart(2, '0')}:${String(timeObj.minute).padStart(2, '0')}:00`;
}

/**
 * Periodically flushes the RAM buffer to the MySQL database.
 */
async function flushToDb() {
    // Initialize a safe fallback structure for nscadvance
    let nscadvance = {
        'time': new Date().toISOString().replace('T', ' ').substring(0, 19), // Formats cleanly to YYYY-MM-DD HH:MM:SS
        'Advances': 0,
        'Unchange': 0,
        'Declines': 0,
        'Total': 0
    };

    // --- STEP 1: ISOLATED NSE FETCH ---
    // Wrapped in a local try/catch so an NSE failure won't stop your main data database flush!
    try {
        const responseNse = await fetch('https://www.nseindia.com/api/live-analysis-advance', {
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'Referer': 'https://www.nseindia.com/market-data/live-equity-market'
            }
        });

        if (responseNse.ok) {
            // 🔥 FIX 2: You must await the JSON parsing of the network stream payload
            const nscData = await responseNse.json();
            // console.log(nscData);
            // 🔥 FIX 1: Use valid JavaScript fallback dates instead of PHP date() strings
            const nscTimestamp = nscData['timestamp'] ?? new Date().toISOString().replace('T', ' ').substring(0, 19);
            const counts = nscData['advance']?.['count'] ?? {};

            nscadvance = {
                'time': nscTimestamp, 
                'Advances': counts['Advances'] ?? 0, 
                'Unchange': counts['Unchange'] ?? 0, 
                'Declines': counts['Declines'] ?? 0,
                'Total': counts['Total'] ?? 0
            };
            // console.log(nscadvance);
        } else {
            logger.error(`NSE live analysis endpoint returned non-200 status: ${responseNse.status}`);
        }
    } catch (nseError) {
        // Caught cleanly. The engine continues down to save your data buffer regardless
        logger.error(`Non-blocking exception gathering data from NSE scrape: ${nseError.message}`);
    }

    // --- STEP 2: CORE TRACKING PROCESS BUFFER FLUSH ---
    try {
        logger.info(`_buffer length is ${Object.keys(_buffer).length}`);
        if (Object.keys(_buffer).length === 0) return;
        
        const itemsToSave = Object.entries(_buffer)
            .filter(([key, value]) => value.isDirty)
            .map(([key, value]) => ({ key, value })); 
            
        logger.info(`Initiating flush to DB...with buffer size: ${Object.keys(_buffer).length} itemsToSave.length ${itemsToSave.length}`);
        if (itemsToSave.length === 0) return;

        // Mark as processed immediately to prevent duplicate requests overlapping
        itemsToSave.forEach(item => { _buffer[item.key].isDirty = false; });
        // Construct payload envelope structure
        const payloadBody = {
            items: itemsToSave,
            nscadvance: nscadvance 
        };
        // console.log(payloadBody);
        const response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/flush_buffer.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payloadBody),
        });

        const result = await response.json();
        if (result.status === "success") {
            logger.info(`SUCCESS: Flushed ${result.count} tokens via PHP API`);
        } else {
            throw new Error(result.message);
        }

    } catch (error) {
        logger.error(`CRITICAL FLUSH ERROR: -${error.message || error}-`);
    }
    // --- STEP 3: SET WEEK AND MONTH BUFFER FLUSH ---
    try {
        // Check if today is weekday end (Friday) or month end
        const today = new Date();
        const dayOfWeek = today.getDay(); // 0=Sunday, 1=Monday, ..., 5=Friday, 6=Saturday
        const currentDate = today.getDate();
        const currentMonth = today.getMonth();
        const currentYear = today.getFullYear();
        
        // Get last day of current month
        const lastDayOfMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
        
        // Check if today is Friday (5) or last day of month
        const isFriday = dayOfWeek === 5;
        const isMonthEnd = currentDate === lastDayOfMonth;
        // const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5; // Monday to Friday
        
        // // Only process on weekdays
        // if (!isWeekday) {
        //     logger.info(`Skipping - Today is weekend (Day: ${dayOfWeek})`);
        //     return;
        // }
        
        // Check if it's time to save (Friday or Month End)
        if (!isFriday && !isMonthEnd) {
            logger.info(`Skipping - Not Friday or Month End. Today: ${today.toDateString()}, DayOfWeek: ${dayOfWeek}, MonthEnd: ${lastDayOfMonth}`);
            return;
        }
        
        logger.info(`Processing ${isFriday ? 'Friday' : ''}${isFriday && isMonthEnd ? ' & ' : ''}${isMonthEnd ? 'Month End' : ''} save...`);
        
        logger.info(`_buffer length is ${Object.keys(_buffer).length}`);
        if (Object.keys(_buffer).length === 0) return;
        
        
        
        // Calculate week start date (Monday of current week)
        const mondayDate = new Date(today);
        mondayDate.setDate(today.getDate() - (dayOfWeek - 1)); // Go back to Monday
        const weekStartDate = mondayDate.toISOString().split('T')[0]; // YYYY-MM-DD
        const weekmonth = `${weekStartDate.split('-')[0]}-${weekStartDate.split('-')[1]}`; // YYYY-MM-DD
        
        // Month string (YYYY-MM)
        const monthStr = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}`;

        // Create map of token -> day close price
        const tokenCloseMap = {};
        
        Object.entries(_buffer).forEach(([key, value]) => {
            // Parse token from buffer key (format: "token_date")
            const keyParts = key.split('_');
            const token = keyParts[0];
            const dayClose = value.day; // Get day close price
            
            if (token && dayClose) {
                tokenCloseMap[token] = parseFloat(dayClose);
            }
        });
        
        

        const valuMap = Object.entries(tokenCloseMap).map(([token, closePrice]) => ({
                token: parseInt(token),
                close_price: closePrice,
                week_start_date: weekStartDate,
                start_month: monthStr,
                weekmonth: weekmonth
            }))

        logger.info(`Week: ${weekStartDate}, Month: ${monthStr}, Tokens to save: ${Object.keys(tokenCloseMap).length} ${valuMap.length}`);
        
        // Prepare payload
        const payload = {
            action: 'saveWeekMonthBulk',
            is_friday: isFriday,
            is_month_end: isMonthEnd,
            data: valuMap
        };
        
        logger.info(`Sending ${payload.data.length} tokens to PHP for week/month save`);
        
        const response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/saveMonth.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            timeout: 30000
        });
        
        const result = await response.json();
        
        if (result.success) {
            logger.info(`SUCCESS: Saved ${result.saved_count || payload.data.length} tokens for week ${weekStartDate}, month ${monthStr}`);
            
            // Log details
            if (result.week_saved) logger.info(`Weekly data saved: ${result.week_saved} tokens`);
            if (result.month_saved) logger.info(`Monthly data saved: ${result.month_saved} tokens`);
            
        } else {
            throw new Error(result.message || 'Unknown error from PHP');
        }
        
    } catch (error) {
        logger.error(`CRITICAL WEEK/MONTH SAVE ERROR: -${error.message || error}-`);
    }
}

// Start the flush timer (e.g., every 15 seconds)
// setInterval(flushToDb, 15000);

module.exports = { flushToDb };