'use strict';
// Every sensitive read and every action lands here: kept in a ring buffer for the UI and
// written to stdout as JSON so App Service log streaming / Log Analytics can pick it up.

const MAX = 500;
const entries = [];

function record(req, action, details = {}) {
  const entry = {
    time: new Date().toISOString(),
    user: (req.user && req.user.name) || 'unknown',
    role: (req.user && req.user.role) || 'unknown',
    ip: req.ip,
    action,
    ...details,
  };
  entries.unshift(entry);
  if (entries.length > MAX) entries.pop();
  console.log(JSON.stringify({ type: 'audit', ...entry }));
  return entry;
}

const recent = (limit = 200) => entries.slice(0, limit);

module.exports = { record, recent };
