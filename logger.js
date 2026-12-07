const fs = require('fs');
const path = require('path');

class Logger {
    constructor(filename = 'trading.log') {
        this.logPath = path.join(__dirname, filename);
    }

    info(message) {
        this._write('INFO', message);
    }

    error(message) {
        this._write('ERROR', message);
    }

    _write(level, message) {
        const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        const epochMs = Date.now();
        const formattedMessage = `[${timestamp} ${epochMs}] [${level}] ${message}\n`;
        
        // Print to terminal
        // console.log(formattedMessage.trim());

        // Save to file (Append mode)
        fs.appendFile(this.logPath, formattedMessage, (err) => {
            if (err) console.error('Logging Error:', err);
        });
    }
}

module.exports = new Logger();