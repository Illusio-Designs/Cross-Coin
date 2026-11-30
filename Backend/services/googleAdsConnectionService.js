'use strict';

const axios = require('axios');
const jwt = require('jsonwebtoken');
const { createPrivateKey } = require('node:crypto');
const settings = require('./settingsHelper.js');

const CUSTOMER_ID = 'GOOGLE_ADS_CUSTOMER_ID';
const SERVICE_ACCOUNT = 'GOOGLE_ADS_SERVICE_ACCOUNT_SECRET';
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

async function checkConnection(brandId) {
  const [customerValue, secret] = await Promise.all([
    settings.getSetting(brandId, CUSTOMER_ID, null, { brandOnly: true }),
    settings.getSetting(brandId, SERVICE_ACCOUNT, null, { brandOnly: true }),
  ]);
  if (!isCustomerId(customerValue)) return failed('Save the 10-digit Google Ads customer ID first.');
  if (!secret) return failed('Save the Google Ads service account JSON key first.');
  const account = parseServiceAccount(secret);
  if (!account) return failed('The stored key is invalid. Add a Google Cloud service account JSON key.');

  let token;
  try {
    const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/adwords' }, account.key, {
      algorithm: 'RS256', issuer: account.email, audience: TOKEN_URL, expiresIn: '5m',
    });
    const { data } = await axios.post(TOKEN_URL, new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
    }).toString(), { ...requestOptions, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    token = data?.access_token;
    if (!token) return failed('Google did not issue an access token. Verify the service account key.');
  } catch (error) {
    return failed(error.response?.status >= 500 || !error.response
      ? 'Google OAuth could not be reached. Try again shortly.'
      : 'Google OAuth rejected this key. Check that the service account and key are active.');
  }

  try {
    const { data } = await axios.post(`${API_URL}/customers/${normaliseCustomerId(customerValue)}/googleAds:search`, {
      query: 'SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.test_account FROM customer',
    }, { ...requestOptions, headers: { Authorization: `Bearer ${token}` } });
    const customer = data?.results?.[0]?.customer;
    if (!customer) return failed('Google returned no account details. Check the customer ID and account access.');
    if (customer.manager) return failed('Enter the Morbix or other brand’s advertiser account ID. The saved ID belongs to a manager account.');
    const label = customer.descriptiveName || normaliseCustomerId(customerValue);
    const details = [customer.currencyCode, customer.timeZone, customer.testAccount ? 'test account' : null].filter(Boolean).join(' · ');
    return { ok: true, message: `Connected to ${label}${details ? ` (${details})` : ''}.` };
  } catch (error) {
    if ([401, 403].includes(error.response?.status)) {
      return failed('Google Ads denied access. Check that the Cloud project has production API access and the service account has Read-only access to this Ads account.');
    }
    if (error.response?.status === 404) return failed('Google Ads could not find that customer. Check the 10-digit ID.');
    if (error.response?.status === 429) return failed('Google Ads API limit reached. Try again later.');
    return failed('Google Ads could not verify the account. Try again shortly.');
  }
}

module.exports = { CUSTOMER_ID, SERVICE_ACCOUNT, normaliseCustomerId, isCustomerId, parseServiceAccount, checkConnection };
