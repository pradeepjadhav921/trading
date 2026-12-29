const fs = require('fs');
const path = require('path');
const { SmartAPI, WebSocketV2 } = require("smartapi-javascript");
let { processWebsocketTick,_buffer } = require("./analyzer");
const logger = require('./logger'); // Import the logger
const {flushToDb} = require('./dbFlush'); // Import the logger
const {getSecondsUntilNext5MinBlock, getSecondsUntil, getHolidayCalendar} = require('./sessiontime');
const {  TOTP,  NobleCryptoPlugin,  ScureBase32Plugin,} = require("otplib");
const { processMissingClosePrices,fetchIndexStocks } = require('./restore_5_15_60_day_data');
const { getAllIndices , getTradingHolidays, getNseAdvance, getNseAdvanceWithRetry } = require('./nsewebmethods');


// --- Session File Locking Variables ---
const SESSION_FILE = path.join(__dirname, 'session_login.txt');
const LOCK_FILE = path.join(__dirname, 'session.lock');


// Global variables
let holidayList = [];
let specialDay = [];
let marketStart = { hour: 9, minute: 15 };
let marketEnd = { hour: 15, minute: 30 };
let flushInterval = null; // To hold the flush interval reference
let isFlushActive = false; // Flag to track if flusher is running
let isstartmainLoopRunning = false;


// 🔥 Add this global reference variable to hold the resolver hook
let resolveWebSocketPromise = null;

let isWebSocketConnected = false;
let smartApi = null;
let web_socket = null;
// const api_key = 'FSlBIKVA';
// const client_code = "G44313";
// const password = "3580";
// const totp_secret = "XSKZLKYBW455YGANM2CMDLAUPU";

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

// close market at 3.30
// close data fluse insertion on after 5 min of market close
// clear the buffer after 10 min of market close
// all data goes into the buffer and every 5 min it flushes to the database and after 5 min of market close it stops flushing and after 10 min of market close it clears the buffer and stops the process until next day market open
// market open time and close time should be dynamic and should be fetched from the database and if there is no data in the database then it should use the default market open time and close time and also it should check for the holidays and if there is a holiday then it should not start the process and it should wait until the next day market open time and also it should check for the special days and if there is a special day then it should not start the process and it should wait until the next day market open time
// all data goes into the buffer atill the market close(15:30) after that only goes to the day close


/// add the file which is maintain the sessions login 1 or 0 before start the project and file should be blocked if other is reading or writing and when other is realise then read and read file only one can accsses at a time

// ==============================================================
// 1. SESSION MANAGEMENT & FILE LOCK LOGIC
// ==============================================================

/**
 * Ensures safe, exclusive access to the session file using an OS-level atomic lock.
 */
async function acquireLockAndCheckSession() {
    logger.info("Checking session status...");

    while (true) {
        try {
            // 1. ATTEMPT TO ACQUIRE EXCLUSIVE LOCK
            // 'wx' ensures atomic creation. It throws EEXIST if someone else is reading/writing.
            const fd = fs.openSync(LOCK_FILE, 'wx'); 

            // 2. EXCLUSIVE ACCESS GRANTED: READ SESSION STATE
            let sessionState = '0';
            if (fs.existsSync(SESSION_FILE)) {
                sessionState = fs.readFileSync(SESSION_FILE, 'utf8').trim();
            }

            // MUST close the file descriptor before we can safely delete (unlink) it
            fs.closeSync(fd); 

            // 3. CHECK IF ANOTHER INSTANCE IS RUNNING
            if (sessionState === '1') {
                logger.info("Another instance is currently active. Exiting this process. change in session_login.txt");
                // logger.info("Another instance is currently active (session = 1). Exiting this process."); // Fallback console log
                
                fs.unlinkSync(LOCK_FILE); // Release lock so other instances can check it
                
                // Wait 500ms before killing the app so the logger has time to write to the file
                await new Promise(resolve => setTimeout(resolve, 500));
                process.exit(0); 
            } else {
                // 4. SESSION IS FREE: CLAIM IT
                fs.writeFileSync(SESSION_FILE, '1', 'utf8');
                logger.info("Session acquired successfully. Session file set to 1.");

                fs.unlinkSync(LOCK_FILE); // Release the write-lock
                // setupExitHandlers();      // Ensure we switch back to 0 when exiting
                return;                   // Proceed to start the app
            }

        } catch (err) {
            if (err.code === 'EEXIST') {
                // Another process is actively reading/writing right now
                logger.info("Session file is currently blocked by another process reading/writing. Waiting...");
                
                // Failsafe: Clear the lock if a previous process crashed mid-read/write (stale lock > 10 secs)
                try {
                    const stats = fs.statSync(LOCK_FILE);
                    if (Date.now() - stats.mtimeMs > 10000) {
                        logger.warn("Found stale lock file. Removing it...");
                        fs.unlinkSync(LOCK_FILE);
                    }
                } catch (e) {}

                await sleep(2000);
            } else {
                logger.error(`Error in session file lock: ${err.message}`);
                await sleep(2000);
            }
        }
    }
}

/**
 * Synchronously releases the session, setting the file back to 0 on shutdown.
 */
function releaseSessionSync() {
    try {
        let attempts = 0;
        while (attempts < 5) {
            try {
                fs.openSync(LOCK_FILE, 'wx'); // Block others while we update to 0
                fs.writeFileSync(SESSION_FILE, '0', 'utf8');
                fs.unlinkSync(LOCK_FILE);
                logger.info("Session released. Session file set back to 0.");
                break;
            } catch (e) {
                if (e.code === 'EEXIST') {
                    // Synchronous busy-wait (block) for 100ms
                    const start = Date.now();
                    while (Date.now() - start < 100) {}
                    attempts++;
                } else {
                    break;
                }
            }
        }
    } catch (e) {
        console.error(`Error releasing session on exit: ${e.message}`);
    }
}

let isShuttingDown = false;
function setupExitHandlers() {
    const exitEvents = ['SIGINT', 'SIGTERM', 'uncaughtException', 'exit'];
    exitEvents.forEach(eventType => {
        process.on(eventType, (err) => {
            if (isShuttingDown) return;
            
            if (eventType === 'uncaughtException') {
                logger.error(`Uncaught Exception: ${err.message}\n${err.stack}`);
            }
            
            if (eventType !== 'exit') {
                isShuttingDown = true;
                releaseSessionSync(); // Set back to 0
                process.exit(1);
            } else {
                releaseSessionSync(); // Set back to 0
            }
        });
    });
}



///////////////////// interval//////////////////////////
/**
 * Starts the database flush interval if not already running
 */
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
        // await _logout(safeResolve);

        // 3. Setup the steady 5-minute interval going forward
        flushInterval = setInterval(async () => {
            executeFlushLogic();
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
            await _logout();
        } else {
            logger.info("DB flush Started ------------------------------------");
            await flushToDb();
            logger.info(`DB flush completed ----------------------------------`);
        }
    } catch (error) {
        logger.error(`Error during flush execution cycle:${error}`);
    }
}

/**
 * Helper function to cleanly close the socket, invalidate the session, and resolve the parent promise.
 * @param {Function} resolveWebSocketPromise - The parent Promise's resolve callback hook
 */
function _logout() {
    try {
        // 1. 🔥 FIX: Changed to check if it IS connected, so we can disconnect it
        if (isWebSocketConnected) {
            logger.info(" [_LOGOUT] Initiating programmatic socket teardown and session destruction...");
            
            // 2. Call the SDK close method to clear internal ping/pong intervals
            web_socket.close();
            
            
            // 3. 🔥 FIX: Update your global tracking state variable immediately
            isWebSocketConnected = false; 

            // 4. 🔥 FIX: Await the network logout call to invalidate tokens on AngelOne's servers
            if (smartApi && client_code) {
                const logoutRes = smartApi.logout(client_code);
                logger.info(`[_LOGOUT] AngelOne session invalidated successfully: ${JSON.stringify(logoutRes)}`);
            }
            
        }
        // 4. 🔥 FIX: Release the session synchronization lock and make file with 0
        releaseSessionSync();

        // 5. Always resolve the parent tracking promise to unblock your outer state loop
        // if (typeof safeResolve === 'function') {
        //     safeResolve("Timer aligned block hit and connection closed cleanly.");
        // }
        // 2. 🔥 UNBLOCK OUTSIDE: Call your global handle to resolve the parent promise safely
        if (typeof resolveWebSocketPromise === 'function') {
            resolveWebSocketPromise("Market block alignment shutdown sequence executed.");
        }
        
    } catch (error) {
        logger.error(`[_LOGOUT ERROR] Exception caught during teardown sequence: ${error.message || error}`);
        
        // Fail-safe: Resolve anyway so your main loop doesn't hang forever if the API errors out
        if (typeof resolveWebSocketPromise === 'function') {
            resolveWebSocketPromise(`Closed with errors: ${error.message}`);
        }
    }
}


////////////////////////////////////////////
/**
 * Starts a WebSocket connection and resolves only when it disconnects
 * @returns {Promise} Resolves when WebSocket closes or errors
 */
function startWebsocket() {
    return new Promise(async (resolve) => {
        await acquireLockAndCheckSession();
        let isResolved = false;
        let marketCloseMonitor = null; // Store the interval reference
        // 🔥 THE FIX: Capture and expose the resolver to the outside world
        resolveWebSocketPromise = (reason) => {
            if (!isResolved) {
                isResolved = true;
                isWebSocketConnected = false;
                logger.info(`WebSocket disconnected via external resolution: ${reason}`);
                resolve(); // Resolves the actual promise wrapper
            }
        };
        if(isWebSocketConnected){
            logger.info("WebSocket is already connected. Skipping new connection.");
            return;
        }
        
        try {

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
                resolveWebSocketPromise(`Token fetch failed: ${tokenError.message}`);
                return;
            }

            // Initialize WebSocket
            web_socket = new WebSocketV2({jwttoken: authToken,apikey: api_key,clientcode: client_code,feedtype: feedToken}, isReconnect = true);
            logger.info(`✔ Connecting to AngelOne WebSocket web_socket ${web_socket}`);

            web_socket.connect().then(() => {
                
                isWebSocketConnected = true;
                logger.info(`✔ Connected to AngelOne WebSocket isWebSocketConnected ${isWebSocketConnected}`);
                
                if (!isFlushActive) {
                    startFlushInterval();
                    logger.info(`Started flush interval ${!isFlushActive}`);
                } else {
                    logger.info(`Flush interval already running ${!isFlushActive}`);
                }

                const subscriptionParams = {
                    correlationID: "chart_analyzer_01",
                    action: 1,
                    mode: 1,
                    exchangeType: 1,
                    tokens: stringTokens
                };

                web_socket.fetchData(subscriptionParams);
                
                web_socket.on("tick", (data) => {
                    processWebsocketTick(data, marketStart, marketEnd,stringTokens);
                });
            }).catch(connectError => {
                logger.error("WebSocket connection failed:", connectError);
                resolveWebSocketPromise(`Connection failed: ${connectError.message}`);
            });

            // Handle errors
            web_socket.on("error", (err) => {
                logger.error("Socket Error:", err);
                isWebSocketConnected = false;
                resolveWebSocketPromise(`Socket error: ${err.message || err}`);
            });
            
            // Handle close
            web_socket.on("close", () => {
                isWebSocketConnected = false;
                logger.error("Socket Closed");
                resolveWebSocketPromise('Connection closed');
            });

        } catch (error) {
            logger.error(`Websocket Setup Failure:${error}`);
            isWebSocketConnected = false;
            resolveWebSocketPromise(`Setup failed: ${error.message}`);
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
    // // logger.info(`Special Days (with *): ${specialDay.map(d => d.toDateString()).join(', ')}`);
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
    // logger.info(`Main loop starting...`);
    // Main loop
    
    // if (!isFlushActive) {
    //     startFlushInterval(safeResolve);
    //     logger.info(`Started flush interval ${!isFlushActive}`);
    // } else {
    //     logger.info(`Flush interval already running ${!isFlushActive}`);
    // }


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
                    await fetchIndexStocks();
                    await processMissingClosePrices();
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
            await sleep(10000);  // Wait 10 seconds before checking again
            await processMissingClosePrices();
            // await sleep(150000);  // Wait 1 min before retrying if there is a crash
            logger.info(`Cycle complete.`);
        } catch (error) {
            logger.error(`Error in live update loop: ${error}`);
            await sleep(60000);  // Wait 1 min before retrying if there is a crash
        }
    }
}











async function login() {
  const smartApi = new SmartAPI({api_key: api_key, });

    const totpToken = await generateOTP();

  try {
    const session = await smartApi.generateSession(client_code,  password, totpToken );

    logger.info("Login response:", session);

    if (session?.status === true || session?.data?.jwtToken) {
      logger.info("✅ Login successful");

      const profile = await smartApi.getProfile();
      logger.info("Profile:", profile);

      return smartApi;

    } else {
      logger.info("❌ Login failed:", session);
    }
  } catch (err) {
    console.error("❌ Login error:", err?.message || err);
    throw err;
  }
}

async function logOut() {
  const session = await smartApi.logout()
}

// ==============================================================
// 3. INITIALIZER 
// ==============================================================
// login();
// runLiveWhile();
// processMissingClosePrices();
fetchIndexStocks();




