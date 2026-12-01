'use strict';

const { loadAndClean } = require('./src/clean');
const { createApp } = require('./src/app');

// Resolves with the http.Server once it is really listening; rejects if it
// can't (e.g. the port is taken). Note: Express 5 passes listen errors to the
// app.listen callback, so a plain "running" log in that callback would lie.
function start({ port = Number(process.env.PORT) || 3000, data = loadAndClean() } = {}) {
  return new Promise((resolve, reject) => {
    const server = createApp(data).listen(port);
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

if (require.main === module) {
  const data = loadAndClean();
  start({ data })
    .then((server) => {
      console.log(`Loaded ${data.rows.length} rows; ${data.issues.length} data issues handled (see /api/issues).`);
      console.log(`Dashboard running at http://localhost:${server.address().port}`);
    })
    .catch((err) => {
      const hint = err.code === 'EADDRINUSE' ? ` Port ${err.port} is already in use; stop the other process or set PORT=<number>.` : '';
      console.error(`Could not start the server: ${err.message}.${hint}`);
      process.exit(1);
    });
}

module.exports = { start };
