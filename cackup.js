const { SmartAPI, WebSocketV2 } = require("smartapi-javascript");
const { TOTP } = require("totp-generator");
let { processWebsocketTick,_buffer } = require("./analyzer");
const logger = require('./logger'); // Import the logger
const {flushToDb} = require('./dbFlush'); // Import the logger
const {getSecondsUntilNext5MinBlock, getSecondsUntil, getHolidayCalendar} = require('./sessiontime');


// Global variables
let holidayList = [];
let specialDay = [];
let marketStart = { hour: 9, minute: 15 };
let marketEnd = { hour: 15, minute: 30 };
let flushInterval = null; // To hold the flush interval reference
let isFlushActive = false; // Flag to track if flusher is running
let smartApi = null;
let isWebSocketConnected = false;
let isstartmainLoopRunning = false;

// close market at 3.30
// close data fluse insertion on after 5 min of market close
// clear the buffer after 10 min of market close
// all data goes into the buffer and every 5 min it flushes to the database and after 5 min of market close it stops flushing and after 10 min of market close it clears the buffer and stops the process until next day market open
// market open time and close time should be dynamic and should be fetched from the database and if there is no data in the database then it should use the default market open time and close time and also it should check for the holidays and if there is a holiday then it should not start the process and it should wait until the next day market open time and also it should check for the special days and if there is a special day then it should not start the process and it should wait until the next day market open time
// all data goes into the buffer atill the market close(15:30) after that only goes to the day close



///////////////////// interval//////////////////////////
/**
 * Starts the database flush interval if not already running
 */
// function startFlushInterval() {
//     if (isFlushActive) {
//         logger.info("Flush interval already running");
//         return;
//     }
//     const delaySeconds = getSecondsUntilNext5MinBlock();
//     setTimeout(startFlushInterval, delaySeconds * 1000)
//     // await sleep(delaySeconds * 1000);
//     flushInterval = setInterval(async () => {
//         try {
//             const nowDt1 = new Date();
//             const currentTime = { hour: nowDt1.getHours(), minute: nowDt1.getMinutes() };
//             const currentMinutes = timeToMinutes(currentTime);
//             const startMinutes = timeToMinutes(marketStart);
//             const endMinutes = timeToMinutes(marketEnd);
//             // logger.log(`${currentMinutes > endMinutes + 5} ${currentMinutes} ${endMinutes + 5}`)
//             if((currentMinutes < startMinutes) || (currentMinutes > endMinutes + 10)){
//                 _buffer = {}; // Clear the buffer
//                 logger.info(`buffer is cleared...`);
//             } else {
//                 logger.info("Flushing data to DB...");
//                 await flushToDb();
//                 logger.info(`DB flush completed successfully ${flushInterval}`);
//             }
//         } catch (error) {
//             logger.error("Error flushing to DB:", error);
//         }
//     }, 5 * 60 * 1000); // 5 minutes in milliseconds
    
//     isFlushActive = true;
//     logger.info(`Starting DB flush interval (every 5 minutes) isFlushActive ${isFlushActive} flushInterval ${flushInterval}`);
// }
function startFlushInterval() {
    if (isFlushActive) {
        logger.info("Flush interval already running");
        return;
    }

    const delaySeconds = getSecondsUntilNext5MinBlock();
    logger.info(`Aligning timer... Sleeping for ${delaySeconds} seconds until the next 5-minute block.`);

    // 1. Wait until the precise block time (e.g., 14:20:01)
    setTimeout(async () => {
        logger.info("Aligned! Executing initial flush and starting steady 5-minute interval.");
        
        // 2. Execute the flush logic immediately on alignment
        await executeFlushLogic();

        // 3. Setup the steady 5-minute interval going forward
        flushInterval = setInterval(async () => {
            await executeFlushLogic();
        }, 5 * 60 * 1000); // Steady 5 minutes

    }, delaySeconds * 1000);

    isFlushActive = true;
    logger.info(`DB flush supervisor started. isFlushActive: ${isFlushActive}`);
}
// Extract the logic to a helper function to avoid repeating code
async function executeFlushLogic() {
    try {
        const nowDt1 = new Date();
        const currentTime = { hour: nowDt1.getHours(), minute: nowDt1.getMinutes() };
        const currentMinutes = timeToMinutes(currentTime);
        const startMinutes = timeToMinutes(marketStart);
        const endMinutes = timeToMinutes(marketEnd);

        if ((currentMinutes < startMinutes) || (currentMinutes > endMinutes + 10)) {
            _buffer = {}; // Clear the buffer outside market hours
            logger.info(`Market closed. Buffer cleared successfully.`);
        } else {
            logger.info("Flushing data to DB...");
            await flushToDb();
            logger.info(`DB flush completed successfully at block mark.`);
        }
    } catch (error) {
        logger.error(`Error during flush execution cycle:${error}`);
    }
}

/**
 * Stops the database flush interval
 */
function stopFlushInterval() {
    logger.info(`going to stop ${flushInterval}`);
    if (flushInterval) {
        clearInterval(flushInterval);
        flushInterval = null;
        isFlushActive = false;
        logger.info("DB flush interval stopped");
    }
}


////////////////////////////////////////////
/**
 * Starts a WebSocket connection and resolves only when it disconnects
 * @returns {Promise} Resolves when WebSocket closes or errors
 */
function startWebsocket() {
    return new Promise(async (resolve) => {
        let isResolved = false;
        let marketCloseMonitor = null; // Store the interval reference
        const safeResolve = (reason) => {
            if (!isResolved) {
                isResolved = true;
                isWebSocketConnected = false;
                logger.info(`WebSocket disconnected: ${reason}`);
                resolve();
            }
        };
        if(isWebSocketConnected){
            logger.info("WebSocket is already connected. Skipping new connection.");
            return;
        }
        
        try {
            const api_key = 'FSlBIKVA';
            const client_code = "G44313";
            const password = "3580";
            const totp_secret = "XSKZLKYBW455YGANM2CMDLAUPU";

            // Initialize SmartAPI
            smartApi = new SmartAPI({api_key: api_key});
            
            // Generate TOTP
            const totpToken = await TOTP.generate(totp_secret);
            logger.info(`TOTP generated: ${totpToken.otp}`);
            
            // THIS NEEDS AWAIT - Add proper error handling
            let sessionData;
            try {
                sessionData = await smartApi.generateSession(client_code, password, totpToken.otp);
                logger.info(`Session data received: ${JSON.stringify(sessionData)}`);
            } catch (sessionError) {
                logger.error(`Session generation failed: ${sessionError}`);
                safeResolve(`Authentication failed: ${sessionError.message}`);
                return;
            }
            
            // Validate session data
            if (!sessionData || !sessionData.status) {
                const errorMsg = sessionData?.message || 'Unknown authentication error';
                logger.error(`Session invalid: ${errorMsg}`);
                safeResolve(`Authentication failed: ${errorMsg}`);
                return;
            }
            
            const authToken = sessionData.data.jwtToken;
            const feedToken = sessionData.data.feedToken;
            
            if (!authToken || !feedToken) {
                logger.error("Missing tokens in session data");
                safeResolve('Authentication failed: Missing tokens');
                return;
            }

            logger.info("Authentication successful, fetching tokens...");

            // Fetch tokens
            let stringTokens;
            try {
                const response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/save_token.php');
                const data = await response.json();
                stringTokens = data.data;
                logger.info(`Fetched ${stringTokens?.length || 0} tokens`);
            } catch (tokenError) {
                logger.error(`Token fetch failed: ${tokenError}`);
                safeResolve(`Token fetch failed: ${tokenError.message}`);
                return;
            }

            // Initialize WebSocket
            const web_socket = new WebSocketV2({jwttoken: authToken,apikey: api_key,clientcode: client_code,feedtype: feedToken}, isReconnect = true);
            logger.info(`✔ Connecting to AngelOne WebSocket web_socket ${web_socket}`);

            web_socket.connect().then(() => {
                
                isWebSocketConnected = true;
                logger.info(`✔ Connected to AngelOne WebSocket isWebSocketConnected ${isWebSocketConnected}`);
                const subscriptionParams = {
                    correlationID: "chart_analyzer_01",
                    action: 1,
                    mode: 1,
                    exchangeType: 1,
                    tokens: stringTokens
                };

                web_socket.fetchData(subscriptionParams);
                
                if (!isFlushActive) {
                    startFlushInterval();
                    logger.info(`Started flush interval ${!isFlushActive}`);
                } else {
                    logger.info(`Flush interval already running ${!isFlushActive}`);
                }
                
                
                web_socket.on("tick", (data) => {
                    processWebsocketTick(data, marketStart, marketEnd,stringTokens);
                });
            }).catch(connectError => {
                logger.error("WebSocket connection failed:", connectError);
                safeResolve(`Connection failed: ${connectError.message}`);
            });

            // Handle errors
            web_socket.on("error", (err) => {
                logger.error("Socket Error:", err);
                isWebSocketConnected = false;
                logger.info(`going to stop1 ${flushInterval}`);
                stopFlushInterval();
                safeResolve(`Socket error: ${err.message || err}`);
            });
            
            // Handle close
            web_socket.on("close", () => {
                isWebSocketConnected = false;
                logger.error("Socket Closed");
                logger.info(`going to stop2 ${flushInterval}`);
                stopFlushInterval();
                safeResolve('Connection closed');
            });

        } catch (error) {
            logger.error(`Websocket Setup Failure:${error}`);
            logger.info(`going to stop3 ${flushInterval}`);
            isWebSocketConnected = false;
            stopFlushInterval();
            safeResolve(`Setup failed: ${error.message}`);
        }
    });
}

/**
 * Converts time object to total minutes for easy comparison
 * @param {Object} timeObj - { hour: number, minute: number }
 * @returns {number} Total minutes
 */
function timeToMinutes(timeObj) {
    return timeObj.hour * 60 + timeObj.minute;
}

/**
 * Formats time object to readable string
 * @param {Object} timeObj - { hour: number, minute: number }
 * @returns {string} Formatted time (HH:MM)
 */
function formatTime(timeObj) {
    return `${String(timeObj.hour).padStart(2, '0')}:${String(timeObj.minute).padStart(2, '0')}`;
}

/**
 * Helper sleep function (returns a Promise)
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise} Resolves after specified time
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Runs the live update loop intelligently based on market hours and holidays.
 */
async function runLiveWhile() {
    logger.info("Smart Live Update Daemon Started...");
    
    // const now = new Date();
    // // Fetch holiday calendar for current year
    // const holidaysDates = await getHolidayCalendar(now.getFullYear());
    
    // // FIX 1: Safely check for None before looking for the asterisk
    // // FIX 2: Use 'tradingDate' and parse date string
    // specialDay = holidaysDates
    //     .filter(d => d.description && d.description.includes('*'))
    //     .map(d => {
    //         const [day, month, year] = d.tradingDate.split('-');
    //         const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
    //                        Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
    //         return new Date(parseInt(year), months[month], parseInt(day));
    //     });
    // // console.log(`Special Days (with *): ${specialDay.map(d => d.toDateString()).join(', ')}`);
    // // FIX 3: Also update holiday_list to use the correct keys/formats
    // holidayList = holidaysDates.map(d => {
    //     const [day, month, year] = d.tradingDate.split('-');
    //     const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
    //                    Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
    //     return new Date(parseInt(year), months[month], parseInt(day));
    // });
    // const isDateInArray1 = (date, dateArray) => {
    //                 return dateArray.some(d => 
    //                     d.getFullYear() === date.getFullYear() &&
    //                     d.getMonth() === date.getMonth() &&
    //                     d.getDate() === date.getDate()
    //                 );
    //             };
    // const nowDt1 = new Date();
    // const todayDate1 = new Date(nowDt1.getFullYear(), nowDt1.getMonth(), nowDt1.getDate());
    // logger.info(`Today's Date: ${todayDate1.toDateString()}, Is Holiday/Weekend: ${isDateInArray1(todayDate1, holidayList)},`);
    // if (isDateInArray1(todayDate1, holidayList)) {
    //     const seconds = getSecondsUntil(6, 0);
    //     logger.info(`Today (${todayDate1.toDateString()}) is a Holiday/Weekend! Sleeping until 6:00 AM tomorrow.`);
    //     await sleep(seconds * 1000);
    // }
    // console.log(`Main loop starting...`);
    // Main loop
    while (true) {
        try {
            const nowDt = new Date();
            const todayDate = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate());
            const currentTime = { hour: nowDt.getHours(), minute: nowDt.getMinutes() };
            
            // Convert current time to total minutes for easy, bug-free math
            const currentMinutes = timeToMinutes(currentTime);
            const endMinutes = timeToMinutes(marketEnd);
            const startMinutes = timeToMinutes(marketStart);
            logger.info(`Current Time: ${currentMinutes} ${formatTime(currentTime)}, Market Hours: ${startMinutes} ${formatTime(marketStart)}  - ${endMinutes} ${formatTime(marketEnd)}`);
            // ==========================================
            // STATE 1: POST-MARKET SLEEP (End of Day + 15 min buffer) closing Time is 15:45
            // ==========================================
            if (currentMinutes >= (endMinutes + 10)) {
                const seconds = getSecondsUntil(6, 0);
                logger.info(`Market closed. Sleeping for ${(seconds / 3600).toFixed(1)} hours until 6:00 AM tomorrow.`);
                logger.info(`going to stop4 ${flushInterval}`);
                stopFlushInterval();
                await sleep(seconds * 1000);
                
                // Reset to normal market hours for the next day
                marketStart = { hour: 9, minute: 15 };
                marketEnd = { hour: 15, minute: 30 };
                continue;
            }
            logger.info(`Current Time: ${currentMinutes} ${formatTime(currentTime)}, Market Hours: ${startMinutes} ${formatTime(marketStart)}  - ${endMinutes} ${formatTime(marketEnd)} ${currentMinutes < startMinutes}`);
            // ==========================================
            // STATE 2: PRE-MARKET PREP (Before 9:15 AM)
            // ==========================================
            if (currentMinutes < startMinutes) {
                // 1. Check API/Database for custom sessions TODAY
                let sessions = null;
                try {
                    // logger.info(`Fetching custom sessions for https://api2.nextorbitals.in/api/tradingAPI/manage_sessions.php?date=${nowDt.toISOString().split('T')[0]} from DB...`);
                    const response = await fetch(`https://api2.nextorbitals.in/api/tradingAPI/manage_sessions.php?date=${nowDt.toISOString().split('T')[0]}`);
                    if (response.ok) {
                        sessions = await response.json();
                        logger.info(`Custom sessions fetched: ${JSON.stringify(sessions)}`);
                    }
                } catch (error) {
                    logger.error("Failed to fetch custom sessions:", error);
                }
                
                if (sessions) {
                    // Extract the exact time objects from the database!
                    const firstSession = sessions;
                    
                    if (firstSession.market_start && firstSession.market_end) {
                        const [startHour, startMin] = firstSession.market_start.split(':').map(Number);
                        const [endHour, endMin] = firstSession.market_end.split(':').map(Number);
                        
                        marketStart = { hour: startHour, minute: startMin };
                        marketEnd = { hour: endHour, minute: endMin };
                        logger.info(`Custom DB Session Detected! Hours overridden to:${startHour} ${startMin} ${formatTime(marketStart)} - ${endHour} ${endMin}  ${formatTime(marketEnd)}`);
                    }
                } else {
                    // Ensure defaults are set if no DB session exists
                    marketStart = { hour: 9, minute: 15 };
                    marketEnd = { hour: 15, minute: 30 };
                }

                // 2. Fetch NSE Holiday Calendar
                const holidaysDates = await getHolidayCalendar(todayDate.getFullYear());
                
                const specialDays = holidaysDates
                    .filter(d => d.description && d.description.includes('*'))
                    .map(d => {
                        const [day, month, year] = d.tradingDate.split('-');
                        const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
                                       Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
                        return new Date(parseInt(year), months[month], parseInt(day));
                    });
                // logger.info(`Special Days (with *): ${specialDays.map(d => d.toDateString()).join(', ')}`);
                const holidays = holidaysDates.map(d => {
                    const [day, month, year] = d.tradingDate.split('-');
                    const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
                                   Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
                    return new Date(parseInt(year), months[month], parseInt(day));
                });
                // logger.info(`Holiday List: ${holidays.map(d => d.toDateString()).join(', ')}`);

                // Helper function to check if date is in array
                const isDateInArray = (date, dateArray) => {
                    return dateArray.some(d => 
                        d.getFullYear() === date.getFullYear() &&
                        d.getMonth() === date.getMonth() &&
                        d.getDate() === date.getDate()
                    );
                };

                // 3. The Logic Fix: Is it ACTUALLY a day off?
                // const hasSessions = sessions && Array.isArray(sessions) && sessions.length > 0;
                logger.info(`Today's Date: ${todayDate.toDateString()}, Is Holiday/Weekend: ${isDateInArray(todayDate, holidays)}, Is Special Day: ${isDateInArray(todayDate, specialDays)}`);
                if (isDateInArray(todayDate, holidays) && !isDateInArray(todayDate, specialDays)) {
                    const seconds = getSecondsUntil(6, 0);
                    logger.info(`Today (${todayDate.toDateString()}) is a Holiday/Weekend! Sleeping until 6:00 AM tomorrow.`);
                    await sleep(seconds * 1000);
                    continue;
                }
                
                // 4. If we made it here, today is a trading day! Sleep exactly until open time.
                const seconds = getSecondsUntil(marketStart.hour, marketStart.minute);
                if (seconds > 0) {
                    logger.info(`Pre-dawn prep complete. Sleeping for ${(seconds / 3600).toFixed(1)} hours until ${formatTime(marketStart)}.`);
                    await sleep(seconds * 1000);
                    continue;
                }
            }

            

            // ==========================================
            // STATE 3: ACTIVE MARKET HOURS (Live Updates)
            // ==========================================
            await startWebsocket();

            // await sleep(150000);  // Wait 1 min before retrying if there is a crash
            logger.info(`Cycle complete.`);
        } catch (error) {
            logger.error(`Error in live update loop: ${error}`);
            logger.info(`going to stop5 ${flushInterval}`);
            stopFlushInterval(); // Stop flush if there's an error
            await sleep(60000);  // Wait 1 min before retrying if there is a crash
        }
    }
}

runLiveWhile();
// startFlushInterval();
// startWebsocket();