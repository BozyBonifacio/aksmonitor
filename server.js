'use strict';
const cfg = require('./src/config');
const { createApp } = require('./src/app');

createApp().listen(cfg.port, () => {
  console.log(`aksmonitor listening on :${cfg.port} (${cfg.isAppService ? 'App Service' : 'local'}, readOnly=${cfg.readOnly})`);
  console.log(`cluster discovery: subscriptions=${cfg.subscriptionIds.join(',') || 'all readable'} resourceGroups=${cfg.resourceGroups.join(',') || 'all'}`);
});
