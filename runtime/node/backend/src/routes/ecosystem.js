'use strict';

const express = require('express');
const { listEcosystemApps, getEcosystemApp } = require('../services/ecosystemRegistry');
const apiResponse = require('../utils/apiResponse');

const router = express.Router();

router.get('/apps', (req, res) => {
  const category = String(req.query.category || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();
  let apps = listEcosystemApps();
  if (category) apps = apps.filter((app) => app.category === category);
  if (q) apps = apps.filter((app) => `${app.name} ${app.description} ${app.category}`.toLowerCase().includes(q));
  return apiResponse.success(res, apps);
});

router.get('/apps/:id', (req, res) => {
  const app = getEcosystemApp(req.params.id);
  if (!app) return apiResponse.fail(res, 'NOT_FOUND', '生态应用不存在', { status: 404 });
  return apiResponse.success(res, app);
});

module.exports = router;
