'use strict';

const axios = require('axios');
const jwt = require('jsonwebtoken');
const { createPrivateKey } = require('node:crypto');
const settings = require('./settingsHelper.js');

const CUSTOMER_ID = 'GOOGLE_ADS_CUSTOMER_ID';
const SERVICE_ACCOUNT = 'GOOGLE_ADS_SERVICE_ACCOUNT_SECRET';
const LOGIN_CUSTOMER_ID = 'GOOGLE_ADS_LOGIN_CUSTOMER_ID';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_URL = 'https://googleads.googleapis.com/v26';
const requestOptions = { timeout: 10000, maxRedirects: 0 };

const normaliseCustomerId = (value) => String(value ?? '').trim().replaceAll('-', '');
const isCustomerId = (value) => /^(?:\d{10}|\d{3}-\d{3}-\d{4})$/.test(String(value ?? '').trim());

function parseServiceAccount(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 16 * 1024) return null;
  try {
    const account = JSON.parse(value);
    if (account?.type !== 'service_account' ||
        !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.gserviceaccount\.com$/i.test(account.client_email || '') ||
        typeof account.private_key !== 'string') return null;
    const key = createPrivateKey(account.private_key);
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength < 2048) return null;
    return { email: account.client_email, key };
  } catch {
    return null;
  }
}

const failed = (message) => ({ ok: false, message });

async function credentials(brandId) {
  const [customerValue, secret, loginCustomer] = await Promise.all([
    settings.getSetting(brandId, CUSTOMER_ID, null, { brandOnly: true }),
    settings.getSetting(brandId, SERVICE_ACCOUNT, null, { brandOnly: true }),
    settings.getSetting(brandId, LOGIN_CUSTOMER_ID, null, { brandOnly: true }),
  ]);
  if (!isCustomerId(customerValue)) throw new Error('Save the 10-digit Google Ads customer ID in Brands → Tracking.');
  if (!secret) throw new Error('Upload the Google Ads service account JSON in Brands → General · all stores.');
  if (loginCustomer && !isCustomerId(loginCustomer)) throw new Error('Google Ads manager ID must be a 10-digit customer ID.');
  const account = parseServiceAccount(secret);
  if (!account) throw new Error('The stored key is invalid. Add a Google Cloud service account JSON key.');

  let token;
  try {
    const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/adwords' }, account.key, {
      algorithm: 'RS256', issuer: account.email, audience: TOKEN_URL, expiresIn: '5m',
    });
    const { data } = await axios.post(TOKEN_URL, new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
    }).toString(), { ...requestOptions, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    token = data?.access_token;
    if (!token) throw new Error('Google did not issue an access token. Verify the service account key.');
  } catch (error) {
    if (!error.response && error.message?.startsWith('Google did not issue')) throw error;
    throw new Error(error.response?.status >= 500 || !error.response
      ? 'Google OAuth could not be reached. Try again shortly.'
      : 'Google OAuth rejected this key. Check that the service account and key are active.');
  }
  return { customerId: normaliseCustomerId(customerValue), token, loginCustomerId: loginCustomer ? normaliseCustomerId(loginCustomer) : null };
}

function apiError(error) {
  if (error.response?.status === 401) return 'Google Ads could not authenticate the service account. Check that its JSON key is active.';
  if (error.response?.status === 403) return 'Google Ads denied access. Check the Google Cloud project’s API access level and the service account’s Read-only access to this advertiser.';
  if (error.response?.status === 404) return 'Google Ads could not find that customer. Check the 10-digit ID.';
  if (error.response?.status === 429) return 'Google Ads API limit reached. Try again later.';
  return 'Google Ads could not load this account. Try again shortly.';
}

async function search({ customerId, token, loginCustomerId }, query, pageToken) {
  try {
    const { data } = await axios.post(`${API_URL}/customers/${customerId}/googleAds:search`, {
      query, ...(pageToken ? { pageToken } : {}),
    }, { ...requestOptions, headers: { Authorization: `Bearer ${token}`,
      ...(loginCustomerId ? { 'login-customer-id': loginCustomerId } : {}) } });
    return data;
  } catch (error) { throw new Error(apiError(error)); }
}

async function checkConnection(brandId) {
  let client;
  try { client = await credentials(brandId); }
  catch (error) { return failed(error.message); }

  try {
    const data = await search(client, 'SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.test_account FROM customer');
    const customer = data?.results?.[0]?.customer;
    if (!customer) return failed('Google returned no account details. Check the customer ID and account access.');
    if (customer.manager) return failed('Enter the Morbix or other brand’s advertiser account ID. The saved ID belongs to a manager account.');
    const label = customer.descriptiveName || client.customerId;
    const details = [customer.currencyCode, customer.timeZone, customer.testAccount ? 'test account' : null].filter(Boolean).join(' · ');
    return { ok: true, message: `Connected to ${label}${details ? ` (${details})` : ''}.` };
  } catch (error) {
    return failed(error.message);
  }
}

async function campaignReport(brandId, startDate, endDate, purchaseOnly = false) {
  const client = await credentials(brandId);
  const account = (await search(client,
    'SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager FROM customer'))?.results?.[0]?.customer;
  if (!account || account.manager) throw new Error('Select an advertiser customer ID, not a manager account.');
  const query = `SELECT campaign.id, campaign.name, campaign.status, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${startDate}' AND '${endDate}' AND campaign.status != REMOVED ORDER BY metrics.cost_micros DESC`;
  const campaigns = [];
  let pageToken;
  do {
    const data = await search(client, query, pageToken);
    for (const result of data?.results || []) {
      const m = result.metrics || {};
      campaigns.push({
        id: String(result.campaign?.id || ''), name: result.campaign?.name || 'Unnamed campaign',
        status: result.campaign?.status || '', impressions: Number(m.impressions) || 0,
        clicks: Number(m.clicks) || 0, spend: (Number(m.costMicros) || 0) / 1e6,
        conversions: Number(m.conversions) || 0, conversionValue: Number(m.conversionsValue) || 0,
      });
    }
    pageToken = data?.nextPageToken;
    if (pageToken && campaigns.length >= 10000) throw new Error('Google Ads returned more than 10,000 campaigns. Select a shorter date range.');
  } while (pageToken);
  if (purchaseOnly) {
    const response = await search(client, `SELECT conversion_action.resource_name FROM conversion_action
      WHERE conversion_action.type = 'GOOGLE_ANALYTICS_4_PURCHASE'
        AND conversion_action.status = 'ENABLED' AND conversion_action.primary_for_goal = TRUE`);
    const actions = (response.results || [])
      .map(row => row.conversionAction?.resourceName)
      .filter(name => /^customers\/\d+\/conversionActions\/\d+$/.test(name || ''));
    if (actions.length !== 1 || response.nextPageToken) {
      throw new Error('Configure exactly one enabled Primary GA4 purchase action in this Google Ads account.');
    }
    const purchases = new Map();
    const purchaseQuery = `SELECT campaign.id, metrics.conversions, metrics.conversions_value FROM campaign
      WHERE segments.date BETWEEN '${startDate}' AND '${endDate}' AND segments.conversion_action = '${actions[0]}'`;
    do {
      const data = await search(client, purchaseQuery, pageToken);
      for (const result of data.results || []) {
        purchases.set(String(result.campaign.id), {
          conversions: Number(result.metrics?.conversions) || 0,
          conversionValue: Number(result.metrics?.conversionsValue) || 0,
        });
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
    for (const campaign of campaigns) {
      Object.assign(campaign, purchases.get(campaign.id) || { conversions: 0, conversionValue: 0 });
    }
  }
  const totals = campaigns.reduce((a, c) => {
    a.impressions += c.impressions; a.clicks += c.clicks; a.spend += c.spend;
    a.conversions += c.conversions; a.conversionValue += c.conversionValue;
    return a;
  }, { impressions: 0, clicks: 0, spend: 0, conversions: 0, conversionValue: 0 });
  return { account: { name: account.descriptiveName || client.customerId, currency: account.currencyCode || 'INR', timeZone: account.timeZone || null }, totals, campaigns };
}

async function allCampaignReports(startDate, endDate, purchaseOnly = false) {
  const { BrandSetting } = require('../model/brandSettingModel.js');
  const configured = await BrandSetting.findAll({
    attributes: ['brand_id', 'value'],
    where: { key: CUSTOMER_ID },
    order: [['brand_id', 'ASC']],
  });
  const advertisers = new Map();
  for (const row of configured) {
    if (!isCustomerId(row.value)) continue;
    const id = normaliseCustomerId(row.value);
    if (!advertisers.has(id)) advertisers.set(id, row.brand_id);
  }
  const reports = await Promise.all([...advertisers.values()].map(async (brandId) => {
    try {
      return { brandId, ...(await campaignReport(brandId, startDate, endDate, purchaseOnly)) };
    } catch (error) {
      return { brandId, error: error.message };
    }
  }));
  return {
    accounts: reports.filter(report => !report.error),
    unavailable: reports.filter(report => report.error),
  };
}

module.exports = { CUSTOMER_ID, SERVICE_ACCOUNT, LOGIN_CUSTOMER_ID, normaliseCustomerId, isCustomerId, parseServiceAccount, checkConnection, campaignReport, allCampaignReports };
