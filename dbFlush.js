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
    try {
        // 1. Identify records that have changed[cite: 1]
        console.log(`Initiating flush to DB...with buffer size: ${Object.keys(_buffer).length}`);
        console.log(`${_buffer}`);
        const itemsToSave = Object.entries(_buffer)
            .filter(([key, value]) => value.isDirty)
            .map(([key, value]) => ({ key, value })); // Reformat for PHP[cite: 1]

        if (itemsToSave.length === 0) return;

        // 2. Mark as not dirty immediately[cite: 1]
        itemsToSave.forEach(item => { _buffer[item.key].isDirty = false; });
        console.log(`Flushing ${itemsToSave.length} items to DB...`, itemsToSave);
        // 3. Send bulk data to PHP API[cite: 1]
        const response = await fetch('https://api2.nextorbitals.in/api/tradingAPI/flush_buffer.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(itemsToSave)
        });

        const result = await response.json();
        if (result.status === "success") {
            logger.info(`SUCCESS: Flushed ${result.count} tokens via PHP API`);
        } else {
            throw new Error(result.message);
        }

    } catch (error) {
        logger.error(`FLUSH ERROR: ${error.message}`);
    }
}

// Start the flush timer (e.g., every 15 seconds)
// setInterval(flushToDb, 15000);

module.exports = { flushToDb };