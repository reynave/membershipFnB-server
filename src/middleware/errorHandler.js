require("../config/loadEnv");

const errorHandler = (err, req, res, next) => {
  const statusCode = err.statusCode || 500;
  const message = err.message || "Internal Server Error";

  // Log selalu (termasuk di production) supaya error seperti MySQL
  // ER_WRONG_ARGUMENTS 1210 — "Incorrect arguments to mysqld_stmt_execute" —
  // bisa dilacak lewat `pm2 logs`, tanpa membocorkan detail ke response.
  console.error(`[Error] ${req.method} ${req.originalUrl} -> ${statusCode}: ${message}`);

  if (err.code || err.errno || err.sqlMessage) {
    console.error("[Error][DB]", {
      code: err.code,
      errno: err.errno,
      sqlState: err.sqlState,
      sqlMessage: err.sqlMessage,
      sql: err.sql
    });
  }

  if (process.env.NODE_ENV !== "production") {
    console.error(err);
  }

  res.status(statusCode).json({
    success: false,
    message
  });
};

module.exports = errorHandler;
