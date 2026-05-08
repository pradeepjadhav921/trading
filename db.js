const mysql = require('mysql2/promise');
const logger = require('./logger'); //[cite: 1, 2]

/**
 * Establishes a connection pool to the MySQL database
 */
async function connectToDatabase() {
    try {
        const pool = mysql.createPool({
            host: '176.9.80.28',
            user: 'nextorbi_admin',
            password: 'Ganesh@1234',
            database: 'nextorbi_hotel_management', //'nextorbi_trading',
            port: 3306,
            connectTimeout: 20000, // Increase timeout to 20 seconds
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0
        });

        // Test the connection
        const connection = await pool.getConnection();
        logger.info("✅ Database connected successfully to 176.9.80.28"); //[cite: 2]
        connection.release();

        return pool;
    } catch (error) {
        logger.error(`❌ Database Connection Failed: ${error.message}`); //[cite: 2]
        throw error;
    }
}

module.exports = { connectToDatabase };