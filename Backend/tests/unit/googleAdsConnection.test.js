jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../../services/settingsHelper.js', () => ({ getSetting: jest.fn() }));

const axios = require('axios');
const jwt = require('jsonwebtoken');
const { generateKeyPairSync } = require('node:crypto');
const settings = require('../../services/settingsHelper.js');
const { checkConnection, campaignReport, CUSTOMER_ID, SERVICE_ACCOUNT, DEVELOPER_TOKEN, LOGIN_CUSTOMER_ID } = require('../../services/googleAdsConnectionService.js');

const email = 'obzus-reports@example-project.iam.gserviceaccount.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = JSON.stringify({
  type: 'service_account', client_email: email,
  private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  token_uri: 'https://invalid.example/token',
});

beforeEach(() => {
  axios.post.mockReset();
  settings.getSetting.mockReset();
  settings.getSetting.mockImplementation(async (_brand, field) => (field === CUSTOMER_ID ? '123-456-7890' : field === DEVELOPER_TOKEN ? 'developer-token' : field === LOGIN_CUSTOMER_ID ? null : key));
});

test('signs a server-to-server OAuth assertion and reads only the saved brand customer account', async () => {
  axios.post
    .mockResolvedValueOnce({ data: { access_token: 'test-token' } })
    .mockResolvedValueOnce({ data: { results: [{ customer: { descriptiveName: 'Morbix', currencyCode: 'INR', timeZone: 'Asia/Kolkata' } }] } });
  await expect(checkConnection(8)).resolves.toEqual({ ok: true, message: 'Connected to Morbix (INR · Asia/Kolkata).' });

  expect(settings.getSetting).toHaveBeenCalledWith(8, SERVICE_ACCOUNT, null, { brandOnly: true });
  const [url, form, options] = axios.post.mock.calls[0];
  expect(url).toBe('https://oauth2.googleapis.com/token');
  expect(options.maxRedirects).toBe(0);
  const assertion = new URLSearchParams(form).get('assertion');
  expect(jwt.verify(assertion, publicKey, { algorithms: ['RS256'], audience: url, issuer: email }))
    .toMatchObject({ scope: 'https://www.googleapis.com/auth/adwords' });
  expect(axios.post).toHaveBeenNthCalledWith(2, 'https://googleads.googleapis.com/v26/customers/1234567890/googleAds:search',
    { query: expect.stringMatching(/^SELECT .* FROM customer$/) }, expect.objectContaining({
      headers: { Authorization: 'Bearer test-token', 'developer-token': 'developer-token' }, maxRedirects: 0,
    }));
});

test('rejects malformed credentials without making a network request', async () => {
  settings.getSetting.mockImplementation(async (_brand, field) => (field === CUSTOMER_ID ? '1234567890' : field === LOGIN_CUSTOMER_ID ? null : '{"type":"authorized_user"}'));
  await expect(checkConnection(8)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('stored key is invalid') });
  expect(axios.post).not.toHaveBeenCalled();
});

test('returns a safe permissions diagnostic without the Google error payload', async () => {
  axios.post.mockResolvedValueOnce({ data: { access_token: 'test-token' } })
    .mockRejectedValueOnce({ response: { status: 403, data: { error: 'sensitive provider payload' } } });
  const result = await checkConnection(8);
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Read-only access') });
  expect(result.message).not.toContain('sensitive provider payload');
});

test('campaign report paginates and aggregates micros without mixing currencies', async () => {
  axios.post.mockResolvedValueOnce({ data: { access_token: 'test-token' } })
    .mockResolvedValueOnce({ data: { results: [{ customer: { descriptiveName: 'Crosscoin', currencyCode: 'INR' } }] } })
    .mockResolvedValueOnce({ data: { results: [{ campaign: { id: '11', name: 'Socks', status: 'ENABLED' }, metrics: { costMicros: '1500000', impressions: '100', clicks: '10', conversions: '2', conversionsValue: '6000' } }], nextPageToken: 'page-2' } })
    .mockResolvedValueOnce({ data: { results: [{ campaign: { id: '12', name: 'Slippers' }, metrics: { costMicros: '500000', impressions: '50', clicks: '5', conversions: '1', conversionsValue: '2000' } }] } });
  const result = await campaignReport(1, '2026-11-01', '2026-11-30');
  expect(result).toMatchObject({ account: { name: 'Crosscoin', currency: 'INR' }, totals: { spend: 2, clicks: 15, conversions: 3, conversionValue: 8000 } });
  expect(result.campaigns).toHaveLength(2);
  expect(axios.post.mock.calls[3][1].pageToken).toBe('page-2');
});
