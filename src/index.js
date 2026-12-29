import { createApp } from './app.js';

const port = process.env.PORT || 3010;

// Only reachable from this machine. Caddy (or Vite in development) passes requests on.
createApp().listen(port, '127.0.0.1', () => {
  console.log(`Server listening on port ${port}`);
});
