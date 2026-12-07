const logger = require('./logger');
const { getAllIndices , getTradingHolidays, getNseAdvance, getNseAdvanceWithRetry } = require('./nsewebmethods');

/**
 * Fetch NSE holidays + generate weekends + merge + return final JSON.
 * Format:
 * Weekend -> weekDay='Weekend', description=null
 * Holiday -> weekDay='Holiday', description='NSE holiday text'
 * @param {number} year - The year to fetch holidays for
 * @returns {Promise<Array>} Sorted array of holiday/weekend objects
 */
async function getHolidayCalendar(year) {

    // -----------------------------
    // 1. Fetch NSE official holidays
    // -----------------------------

    const cmList = await getTradingHolidays(year);

    const nseHolidays = {};

    for (const item of cmList) {
        const dateStr = item.tradingDate;   // e.g. "26-Jan-2026"
        const description = item.description;

        nseHolidays[dateStr] = {
            tradingDate: dateStr,
            weekDay: "Holiday",
            description: description
        };
    }

    // const url = `https://api2.nextorbitals.in/api/tradingAPI/nseholidays.php?year=${year}`;
    // logger.info(`Fetching NSE holiday calendar for ${year} from ${url}...`);

    // const response = await fetch(url, { headers: HEADERS });

    // if (!response.ok) {
    //     throw new Error(`HTTP error! status: ${response.status}`);
    // }

    // const payload = await response.json();
    // const rows = Array.isArray(payload) ? payload : (payload.data ?? []);

    // const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    // function formatTradingDate(rawDate) {
    //     // Handles YYYY-MM-DD (or ISO string) cleanly without local timezone shifting
    //     const match = String(rawDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
    //     if (match) {
    //         const day = match[3];
    //         const month = months[Number(match[2]) - 1];
    //         const yearPart = match[1];
    //         if (month) {
    //             return `${day}-${month}-${yearPart}`;
    //         }
    //     }

    //     const parsed = new Date(rawDate);
    //     if (!Number.isNaN(parsed.getTime())) {
    //         const day = String(parsed.getUTCDate()).padStart(2, "0");
    //         const month = months[parsed.getUTCMonth()];
    //         const yearPart = parsed.getUTCFullYear();
    //         return `${day}-${month}-${yearPart}`;
    //     }

    //     return String(rawDate);
    // }

    // for (const item of rows) {
    //     if (!item || !item.date) continue;

    //     const dateStr = formatTradingDate(item.date);
    //     const description = item.description ?? "";

    //     nseHolidays[dateStr] = {
    //         tradingDate: dateStr,
    //         weekDay: "Holiday",
    //         description: description
    //     };
    // }


    

    // -------------------------
    // 2. Generate all weekends
    // -------------------------
    const weekends = {};
    const yearInt = parseInt(year);
    
    const start = new Date(yearInt, 0, 1);  // January 1st
    const end = new Date(yearInt, 11, 31);  // December 31st

    // Format date as DD-MMM-YYYY
    const formatDate = (date) => {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const day = String(date.getDate()).padStart(2, '0');
        const month = months[date.getMonth()];
        const year = date.getFullYear();
        return `${day}-${month}-${year}`;
    };

    let currentDate = new Date(start);
    
    while (currentDate <= end) {
        const dayOfWeek = currentDate.getDay(); // 0=Sunday, 6=Saturday
        
        if (dayOfWeek === 0 || dayOfWeek === 6) {  // Sunday or Saturday
            const dateStr = formatDate(currentDate);
            weekends[dateStr] = {
                tradingDate: dateStr,
                weekDay: "Weekend",
                description: null
            };
        }
        currentDate.setDate(currentDate.getDate() + 1);
    }

    // -------------------------
    // 3. Merge
    // NSE holidays override weekends
    // -------------------------
    const merged = { ...weekends, ...nseHolidays };

    // -------------------------
    // 4. Sort by date
    // -------------------------
    const parseDate = (dateStr) => {
        const [day, month, year] = dateStr.split('-');
        const months = {
            'Jan': 0, 'Feb': 1, 'Mar': 2, 'Apr': 3, 
            'May': 4, 'Jun': 5, 'Jul': 6, 'Aug': 7, 
            'Sep': 8, 'Oct': 9, 'Nov': 10, 'Dec': 11
        };
        return new Date(parseInt(year), months[month], parseInt(day));
    };

    const finalSorted = Object.values(merged).sort((a, b) => {
        return parseDate(a.tradingDate) - parseDate(b.tradingDate);
    });

    return finalSorted;
}

/**
 * Calculates the exact number of seconds until the next target time.
 * @param {number} targetHour - Target hour (0-23)
 * @param {number} targetMinute - Target minute (0-59), defaults to 0
 * @returns {number} Seconds until next target time
 */
function getSecondsUntil(targetHour, targetMinute = 0) {
    const now = new Date();
    
    // Create a target time for TODAY
    const targetTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        targetHour,
        targetMinute,
        0,
        0
    );
    
    // If that time has already passed today, push the target to TOMORROW
    if (now >= targetTime) {
        targetTime.setDate(targetTime.getDate() + 1);
    }
    logger.info(`Current time: ${now.toLocaleString()}, Sleep Till time: ${targetTime.toLocaleString()}`);
    return (targetTime - now) / 1000; // Convert milliseconds to seconds
}


/**
 * Calculates the exact number of seconds to wait until the next 5-minute interval mark,
 * specifically targeting the 1st second (:01) of that interval.
 * @returns {number} Seconds to wait
 */
function getSecondsUntilNext5MinBlock() {
    const now = new Date();
    
    // 1. Calculate how many minutes past the current 5-minute block we are
    const minutesPastBlock = now.getMinutes() % 5;
    
    // 2. Create the target time based on the current time
    const targetTime = new Date(now);
    
    // 3. Roll forward to the NEXT 5-minute mark
    targetTime.setMinutes(now.getMinutes() + (5 - minutesPastBlock));
    
    // 4. Force the target to exactly 01 seconds (and 0 milliseconds)
    targetTime.setSeconds(0);
    targetTime.setMilliseconds(0);

    // 5. Safety Net: If we just missed it (e.g., it's 14:15:00 right now and we calculated 14:15:01), 
    // but due to micro-delays we are already ahead, roll it to the *next* 5 minutes.
    if (now >= targetTime) {
        targetTime.setMinutes(targetTime.getMinutes() + 5);
    }

    // 6. Calculate total seconds to sleep
    const msDifference = targetTime.getTime() - now.getTime();
    const secondsToWait = Math.ceil(msDifference / 1000);

    logger.info(`[Sync Interval] Current: ${now.toLocaleTimeString()} -> Resuming at target: ${targetTime.toLocaleTimeString()} (Sleeping for ${secondsToWait}s)`);
    
    return secondsToWait;
}





/**
 * Calculates the exact number of seconds to wait until the next 5-minute interval mark,
 * specifically targeting the 1st second (:01) of that interval.
 * @returns {number} Seconds to wait
 */
function getSecondsUntilNext5MinBlock() {
    const now = new Date();
    
    // 1. Calculate how many minutes past the current 5-minute block we are
    const minutesPastBlock = now.getMinutes() % 5;
    
    // 2. Create the target time based on the current time
    const targetTime = new Date(now);
    
    // 3. Roll forward to the NEXT 5-minute mark
    targetTime.setMinutes(now.getMinutes() + (5 - minutesPastBlock));
    
    // 4. Force the target to exactly 01 seconds (and 0 milliseconds)
    targetTime.setSeconds(0);
    targetTime.setMilliseconds(0);

    // 5. Safety Net: If we just missed it (e.g., it's 14:15:00 right now and we calculated 14:15:01), 
    // but due to micro-delays we are already ahead, roll it to the *next* 5 minutes.
    if (now >= targetTime) {
        targetTime.setMinutes(targetTime.getMinutes() + 5);
    }

    // 6. Calculate total seconds to sleep
    const msDifference = targetTime.getTime() - now.getTime();
    const secondsToWait = Math.ceil(msDifference / 1000);

    logger.info(`[Sync Interval] Current: ${now.toLocaleTimeString()} -> Resuming at target: ${targetTime.toLocaleTimeString()} (Sleeping for ${secondsToWait}s)`);
    
    return secondsToWait;
}




// Alternative version using async/await with error handling
async function getHolidayCalendarWithRetry(year, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await getHolidayCalendar(year);
        } catch (error) {
            logger.error(`Attempt ${attempt} failed:`, error.message);
            if (attempt === maxRetries) {
                throw new Error(`Failed to fetch holiday calendar after ${maxRetries} attempts`);
            }
            // Wait before retrying (exponential backoff)
            await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
        }
    }
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        getHolidayCalendar,
        getSecondsUntil,
        getHolidayCalendarWithRetry,
        getSecondsUntilNext5MinBlock,
        getHolidayCalendarWithRetry,
        getSecondsUntilNext5MinBlock,
    };
}