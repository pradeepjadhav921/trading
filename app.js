const { SmartAPI, WebSocketV2 } = require("smartapi-javascript");
const { TOTP } = require("totp-generator");
const { processWebsocketTick,_buffer } = require("./analyzer");
const logger = require('./logger'); // Import the logger
const {flushToDb} = require('./dbFlush'); // Import the logger
const {getHolidayCalendarWithRetry, getSecondsUntil, getHolidayCalendar} = require('./sessiontime');


// Global variables
let holidayList = [];
let specialDay = [];
let marketStart = { hour: 9, minute: 15 };
let marketEnd = { hour: 15, minute: 30 };
let flushInterval = null; // To hold the flush interval reference
let isFlushActive = false; // Flag to track if flusher is running
let smartApi = null;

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
function startFlushInterval() {
    if (isFlushActive) {
        logger.info("Flush interval already running");
        return;
    }
    
    logger.info("Starting DB flush interval (every 5 minutes)");
    flushInterval = setInterval(async () => {
        try {
            const nowDt1 = new Date();
            const currentTime = { hour: nowDt1.getHours(), minute: nowDt1.getMinutes() };
            const currentMinutes = timeToMinutes(currentTime);
            const endMinutes = timeToMinutes(marketEnd);
            // console.log(`${currentMinutes > endMinutes + 5} ${currentMinutes} ${endMinutes + 5}`)
            if(currentMinutes > endMinutes + 5){
                logger.info(`buffer is cleared... ${_buffer}`);
            } else {
                logger.info("Flushing data to DB...");
                await flushToDb();
                logger.info("DB flush completed successfully");
            }
        } catch (error) {
            console.error("Error flushing to DB:", error);
        }
    }, 5 * 60 * 1000); // 5 minutes in milliseconds
    
    isFlushActive = true;
}

/**
 * Stops the database flush interval
 */
function stopFlushInterval() {
    if (flushInterval) {
        clearInterval(flushInterval);
        flushInterval = null;
        isFlushActive = false;
        logger.info("DB flush interval stopped");
    }
}


////////////////////////////////////////////





// async function startWebsocket() {
//     try {
//         // For Post Method
//         // const response = await fetch(url, {
//         //     method: 'POST', // Specify the method
//         //     headers: {
//         //         'Content-Type': 'application/json' // Tell the server you are sending JSON
//         //     },
//         //     body: JSON.stringify(payload) // Convert the JS object to a string
//         // });

//         // if (!response.ok) {
//         //     throw new Error(`Server responded with ${response.status}`);
//         // }

//         // get method
//         // const response = await fetch('https://api2.nextorbitals.in/api/get_menu.php?hotel_name=royal_restaurant&menutype=ac');
//         // const data = await response.json();
//         // logger.info(`GET successful: ${JSON.stringify(data)}...`);


//         const response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/save_token.php');
//         const data = await response.json();
//         const stringTokens = data.data;
//         // const stringTokens = tokens.map(t => String(t));
//         // console.log(stringTokens);
//         // logger.info(`GET successful: ${stringTokens}...`);
        
//         const api_key = 'FSlBIKVA'
//         const client_code = "G44313"
//         const password = "3580"
//         const totp_secret = "XSKZLKYBW455YGANM2CMDLAUPU"

//         const smartApi = new SmartAPI({api_key: api_key});
//         const totpToken = await TOTP.generate(totp_secret);
//         const sessionData = await smartApi.generateSession(client_code, password, totpToken.otp );
//         if (!sessionData.status) throw new Error(sessionData.message);
//         const authToken = sessionData.data.jwtToken;
//         const feedToken = sessionData.data.feedToken;

//         // Initialize WebSocket V2
//         const web_socket = new WebSocketV2({
//             jwttoken: authToken,
//             apikey: api_key,
//             clientcode: client_code,
//             feedtype: feedToken
//         },isReconnect=true);


//         // logger.info(`web_socket Data: ${web_socket}` );

//         web_socket.connect().then(() => {
//             console.log("✔ Connected to AngelOne WebSocket");
//             // logger.info(`✔ Connected to AngelOne WebSocket` );

//             const subscriptionParams = {
//                 correlationID: "chart_analyzer_01",
//                 action: 1,      // 1 = Subscribe
//                 mode: 1,        // 1 = LTP (Last Traded Price)
//                 exchangeType: 1, // 1 = NSE Cash
//                 tokens: stringTokens //["3045", "10615"] // SBIN, PNB (Example)
//             };

//             web_socket.fetchData(subscriptionParams);
            
//             startFlushInterval();
//             console.log("start startFlushInterval");
//             // Equivalent to Python's on_data
//             web_socket.on("tick", (data) => {
//                 // console.log(`web_socket Data: ${JSON.stringify(data)}` );
//                 processWebsocketTick(data,marketStart,marketEnd);
//             });
//         });

//         web_socket.on("error", (err) => {
//             stopFlushInterval();
//             console.error("Socket Error:", err)
//         });
        
//         web_socket.on("close", () => {
//             console.warn("Socket Closed. Reconnecting in 5s...");
//             stopFlushInterval();
//             setTimeout(startWebsocket, 5000);
//         });

//     } catch (error) {
//         console.error("Auth Failure:", error.message);
//     }
// }


/**
 * Starts a WebSocket connection and resolves only when it disconnects
 * @returns {Promise} Resolves when WebSocket closes or errors
 */
async function startWebsocket() {
    return new Promise(async (resolve) => {
        let isResolved = false;
        let marketCloseMonitor = null; // Store the interval reference
        const safeResolve = (reason) => {
            if (!isResolved) {
                isResolved = true;
                isWebSocketConnected = false;
                // smartApi.logout();
                // // Clear the market close monitor
                // if (marketCloseMonitor) {
                //     clearInterval(marketCloseMonitor);
                //     marketCloseMonitor = null;
                // }
                logger.info(`WebSocket disconnected: ${reason}`);
                resolve();
            }
        };
        
        try {
            const api_key = 'FSlBIKVA';
            const client_code = "G44313";
            const password = "3580";
            const totp_secret = "XSKZLKYBW455YGANM2CMDLAUPU";

            // Initialize SmartAPI
            smartApi = new SmartAPI({api_key: api_key});
            
            // Generate TOTP
            const totpToken = await TOTP.generate(totp_secret);
            logger.info("TOTP generated:", totpToken.otp);
            
            // THIS NEEDS AWAIT - Add proper error handling
            let sessionData;
            try {
                sessionData = await smartApi.generateSession(client_code, password, totpToken.otp);
                logger.info("Session data received:", JSON.stringify(sessionData));
            } catch (sessionError) {
                console.error("Session generation failed:", sessionError);
                safeResolve(`Authentication failed: ${sessionError.message}`);
                return;
            }
            
            // Validate session data
            if (!sessionData || !sessionData.status) {
                const errorMsg = sessionData?.message || 'Unknown authentication error';
                console.error("Session invalid:", errorMsg);
                safeResolve(`Authentication failed: ${errorMsg}`);
                return;
            }
            
            const authToken = sessionData.data.jwtToken;
            const feedToken = sessionData.data.feedToken;
            
            if (!authToken || !feedToken) {
                console.error("Missing tokens in session data");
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
                console.error("Token fetch failed:", tokenError);
                safeResolve(`Token fetch failed: ${tokenError.message}`);
                return;
            }

            // Initialize WebSocket
            const web_socket = new WebSocketV2({
                jwttoken: authToken,
                apikey: api_key,
                clientcode: client_code,
                feedtype: feedToken
            }, isReconnect = true);

            web_socket.connect().then(() => {
                logger.info("✔ Connected to AngelOne WebSocket");
                isWebSocketConnected = true;
                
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
                    logger.info("Started flush interval");
                }
                
                web_socket.on("tick", (data) => {
                    processWebsocketTick(data, marketStart, marketEnd,stringTokens);
                    // const nowDt1 = new Date();
                    // const currentTime = { hour: nowDt1.getHours(), minute: nowDt1.getMinutes() };
                    // const currentMinutes = timeToMinutes(currentTime);
                    // const endMinutes = timeToMinutes(marketEnd);
                    // console.log(`${currentMinutes > endMinutes + 5} ${currentMinutes} ${endMinutes + 5}`)
                    // if(currentMinutes > endMinutes + 5){
                    //     web_socket.close();
                    // }
                });
            }).catch(connectError => {
                console.error("WebSocket connection failed:", connectError);
                safeResolve(`Connection failed: ${connectError.message}`);
            });


            // 🛑 FIX: Wait for the "open" event before subscribing
            // web_socket.on("open", async () => {
            //     logger.info("WebSocket Connection Opened Successfully");

            //     // Fetch tokens from your PHP API only AFTER connection is open
            //     const tokens = await getTokensFromDB(); 
                
            //     const subscriptionParams = {
            //         correlationID: "abcde_12345",
            //         action: 1,
            //         mode: 1,
            //         exchangeType: 1,
            //         tokens: tokens // Your list of string tokens
            //     };

            //     web_socket.fetchData(subscriptionParams);
            //     logger.info("Subscription request sent.");
            // });

            // Handle errors
            web_socket.on("error", (err) => {
                console.error("Socket Error:", err);
                stopFlushInterval();
                safeResolve(`Socket error: ${err.message || err}`);
            });
            
            // Handle close
            web_socket.on("close", () => {
                console.warn("Socket Closed");
                stopFlushInterval();
                safeResolve('Connection closed');
            });

        } catch (error) {
            console.error("Setup Failure:", error);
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
    
    const now = new Date();
    
    // Fetch holiday calendar for current year
    const holidaysDates = await getHolidayCalendar(now.getFullYear());
    
    // FIX 1: Safely check for None before looking for the asterisk
    // FIX 2: Use 'tradingDate' and parse date string
    specialDay = holidaysDates
        .filter(d => d.description && d.description.includes('*'))
        .map(d => {
            const [day, month, year] = d.tradingDate.split('-');
            const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
                           Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
            return new Date(parseInt(year), months[month], parseInt(day));
        });
    // console.log(`Special Days (with *): ${specialDay.map(d => d.toDateString()).join(', ')}`);
    // FIX 3: Also update holiday_list to use the correct keys/formats
    holidayList = holidaysDates.map(d => {
        const [day, month, year] = d.tradingDate.split('-');
        const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, 
                       Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
        return new Date(parseInt(year), months[month], parseInt(day));
    });
    // console.log(`Holiday List: ${holidayList.map(d => d.toDateString()).join(', ')}`);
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
            if (currentMinutes >= (endMinutes + 15)) {
                const seconds = getSecondsUntil(6, 0);
                logger.info(`Market closed. Sleeping for ${(seconds / 3600).toFixed(1)} hours until 6:00 AM tomorrow.`);
                stopFlushInterval();
                await sleep(seconds * 1000);
                
                // Reset to normal market hours for the next day
                marketStart = { hour: 9, minute: 15 };
                marketEnd = { hour: 15, minute: 30 };
                continue;
            }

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
                    console.error("Failed to fetch custom sessions:", error);
                }
                
                if (sessions) {
                    // Extract the exact time objects from the database!
                    const firstSession = sessions;
                    
                    if (firstSession.market_start && firstSession.market_end) {
                        const [startHour, startMin] = firstSession.market_start.split(':').map(Number);
                        const [endHour, endMin] = firstSession.market_end.split(':').map(Number);
                        
                        marketStart = { hour: startHour, minute: startMin };
                        marketEnd = { hour: endHour, minute: endMin };
                        console.warn(`Custom DB Session Detected! Hours overridden to:${startHour} ${startMin} ${formatTime(marketStart)} - ${endHour} ${endMin}  ${formatTime(marketEnd)}`);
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
                const hasSessions = sessions && Array.isArray(sessions) && sessions.length > 0;
                
                if (isDateInArray(todayDate, holidays) && !isDateInArray(todayDate, specialDays) && hasSessions) {
                    const seconds = getSecondsUntil(6, 0);
                    console.warn(`Today (${todayDate.toDateString()}) is a Holiday/Weekend! Sleeping until 6:00 AM tomorrow.`);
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

            
            // Using absolute "snap-to-grid" sleep math
            // const nowEpoch = Date.now() / 1000;  // Convert to seconds
            // const intervalSec = 300;  // 5 minutes
            // const offsetSec = 3;
            
            // const baseEpoch = Math.floor(nowEpoch / intervalSec) * intervalSec;
            // let targetEpoch = baseEpoch + offsetSec;
            
            // if (targetEpoch <= nowEpoch) {
            //     targetEpoch += intervalSec;
            // }
            
            // const timeForSleep = targetEpoch - nowEpoch;
            // const wakeUpTime = new Date(targetEpoch * 1000);
            // const wakeUpTimeStr = wakeUpTime.toTimeString().split(' ')[0];
            
            // logger.info(`Cycle complete. Sleeping for ${timeForSleep.toFixed(2)}s (Wake-up: ${wakeUpTimeStr})`);
            // await sleep(timeForSleep * 1000);
            await sleep(150000);  // Wait 1 min before retrying if there is a crash
            logger.info(`Cycle complete.`);
        } catch (error) {
            console.error(`Error in live update loop: ${error}`);
            stopFlushInterval(); // Stop flush if there's an error
            await sleep(60000);  // Wait 1 min before retrying if there is a crash
        }
    }
}

runLiveWhile();