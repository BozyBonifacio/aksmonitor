'use strict';
const path = require('path');
const express = require('express');
const cfg = require('./src/config');
const { authenticate } = require('./src/auth');
const routes = require('./src/routes');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true); // App Service terminates TLS in front of the container

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  next();
});

// App Service health probe: unauthenticated and free of side effects.
app.get('/healthz', (req, res) => res.json({ status: 'ok' }));

app.use(express.json({ limit: '50kb' }));
app.use('/api', authenticate, routes);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}:`, err.message);
  if (res.headersSent) return res.end();
  return res.status(status).json({ error: status >= 500 && !err.status ? 'Internal error' : err.message });
});

app.listen(cfg.port, () => {
  console.log(`aksmonitor listening on :${cfg.port} (${cfg.isAppService ? 'App Service' : 'local'}, readOnly=${cfg.readOnly})`);
  console.log(`cluster discovery: subscriptions=${cfg.subscriptionIds.join(',') || 'all readable'} resourceGroups=${cfg.resourceGroups.join(',') || 'all'}`);
});
