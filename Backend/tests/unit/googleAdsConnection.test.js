jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../../services/settingsHelper.js', () => {
  const actual = jest.requireActual('../../services/settingsHelper.js');
  return Object.assign(Object.create(actual), { getSetting: jest.fn() });
});

const axios = require('axios');
const jwt = require('jsonwebtoken');
const { generateKeyPairSync } = require('node:crypto');
const settings = require('../../services/settingsHelper.js');
const { BrandSetting } = require('../../model/brandSettingModel.js');
const Brand = require('../../model/brandModel.js');
const brandSettingsAdmin = require('../../services/brandSettingsAdminService.js');
const brandSettingsService = require('../../services/brandSettingsService.js');
const settingsAudit = require('../../services/settingsAuditService.js');
const { encrypt } = require('../../utils/encryption.js');
const { checkConnection, campaignReport, allCampaignReports, CUSTOMER_ID, SERVICE_ACCOUNT, LOGIN_CUSTOMER_ID } = require('../../services/googleAdsConnectionService.js');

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
  settings.getSetting.mockImplementation(async (_brand, field) => (field === CUSTOMER_ID ? '123-456-7890' : field === LOGIN_CUSTOMER_ID ? null : key));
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
      headers: { Authorization: 'Bearer test-token' }, maxRedirects: 0,
    }));
});

test.each([true, false])('uses the shared JSON when configured and falls back to the existing brand JSON (%s)', async (isShared) => {
  const actualSettings = jest.requireActual('../../services/settingsHelper.js');
  const originalKey = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = 'ab'.repeat(32);
  const whereCalls = jest.spyOn(BrandSetting, 'findOne').mockImplementation(async ({ where }) => {
    if (where.key === `ALL_${SERVICE_ACCOUNT}`) {
      return isShared ? { getDataValue: () => encrypt(key), is_encrypted: true } : null;
    }
    if (where.brand_id !== 8) return null;
    if (where.key === CUSTOMER_ID) return { getDataValue: () => '123-456-7890' };
    if (where.key === SERVICE_ACCOUNT) return { getDataValue: () => isShared ? '{}' : key };
    return null;
  });
  settings.getSetting.mockImplementation(actualSettings.getSetting.bind(actualSettings));
  axios.post.mockResolvedValueOnce({ data: { access_token: 'test-token' } })
    .mockResolvedValueOnce({ data: { results: [{ customer: {} }] } });
  try {
    await expect(checkConnection(8)).resolves.toEqual({ ok: true, message: 'Connected to 1234567890.' });
    expect(whereCalls).toHaveBeenCalledWith({ where: { brand_id: 1, key: `ALL_${SERVICE_ACCOUNT}` } });
    const readOwnKey = whereCalls.mock.calls.some(([{ where }]) => where.brand_id === 8 && where.key === SERVICE_ACCOUNT);
    expect(readOwnKey).toBe(!isShared);
  } finally {
    whereCalls.mockRestore();
    actualSettings.clearCache();
    if (originalKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = originalKey;
  }
});

test('offers the JSON only in General and requires encryption before saving it', async () => {
  expect(brandSettingsAdmin.FIELDS.map(field => field.key)).not.toContain(SERVICE_ACCOUNT);
  expect(brandSettingsAdmin.GENERAL_FIELDS).toContainEqual(expect.objectContaining({ key: SERVICE_ACCOUNT, type: 'secret-file' }));
  const originalKey = process.env.DATA_ENCRYPTION_KEY;
  const brands = jest.spyOn(Brand, 'findAll').mockResolvedValue([{ id: 1 }]);
  const rows = jest.spyOn(BrandSetting, 'findAll').mockResolvedValue([]);
  const create = jest.spyOn(brandSettingsService, 'createSetting').mockResolvedValue(null);
  const record = jest.spyOn(settingsAudit, 'record').mockResolvedValue(null);
  try {
    delete process.env.DATA_ENCRYPTION_KEY;
    await expect(brandSettingsAdmin.saveGeneral({ values: { [SERVICE_ACCOUNT]: key } }, 7))
      .resolves.toEqual({ errors: { [SERVICE_ACCOUNT]: expect.stringContaining('encryption') } });
    expect(create).not.toHaveBeenCalled();

    process.env.DATA_ENCRYPTION_KEY = 'ab'.repeat(32);
    await expect(brandSettingsAdmin.saveGeneral({ values: { [SERVICE_ACCOUNT]: key } }, 7))
      .resolves.toEqual({ saved: 1 });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ brand_id: 1, key: `ALL_${SERVICE_ACCOUNT}`, is_encrypted: true }));
  } finally {
    for (const spy of [brands, rows, create, record]) spy.mockRestore();
    if (originalKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = originalKey;
  }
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

test('all brands report each configured advertiser once and retain available results when another account fails', async () => {
  const rows = jest.spyOn(BrandSetting, 'findAll').mockResolvedValue([
    { brand_id: 1, value: '123-456-7890' },
    { brand_id: 2, value: '1234567890' },
    { brand_id: 3, value: '0987654321' },
    { brand_id: 4, value: 'invalid' },
  ]);
  settings.getSetting.mockImplementation(async (brandId, field) => field === CUSTOMER_ID
    ? (brandId === 1 ? '1234567890' : '0987654321')
    : field === SERVICE_ACCOUNT ? key : null);
  axios.post.mockImplementation(async (url, body) => {
    if (url.includes('oauth2')) return { data: { access_token: 'test-token' } };
    if (url.includes('0987654321')) throw { response: { status: 403 } };
    return { data: { results: body.query.includes('FROM customer')
      ? [{ customer: { descriptiveName: 'Morbix', currencyCode: 'INR' } }]
      : [{ campaign: { id: '1' }, metrics: { costMicros: '1600000' } }] } };
  });
  try {
    await expect(allCampaignReports('2026-11-01', '2026-11-30')).resolves.toMatchObject({
      accounts: [{ brandId: 1, account: { name: 'Morbix' }, totals: { spend: 1.6 } }],
      unavailable: [{ brandId: 3, error: expect.stringContaining('Read-only access') }],
    });
    expect(settings.getSetting.mock.calls.map(([brandId]) => brandId)).not.toContain(2);
  } finally {
    rows.mockRestore();
  }
});

test('GA4 purchase mode uses only the primary purchase action while keeping campaign spend', async () => {
  const action = 'customers/1234567890/conversionActions/42';
  axios.post.mockResolvedValueOnce({ data: { access_token: 'test-token' } })
    .mockResolvedValueOnce({ data: { results: [{ customer: { currencyCode: 'INR' } }] } })
    .mockResolvedValueOnce({ data: { results: [
      { campaign: { id: '11' }, metrics: { costMicros: '1500000', conversions: '9' } },
      { campaign: { id: '12' }, metrics: { costMicros: '500000', conversions: '3' } },
    ] } })
    .mockResolvedValueOnce({ data: { results: [{ conversionAction: { resourceName: action } }] } })
    .mockResolvedValueOnce({ data: { results: [{ campaign: { id: '11' }, metrics: { conversions: '2', conversionsValue: '998' } }] } });
  const result = await campaignReport(1, '2026-11-01', '2026-11-30', true);
  expect(result.totals).toMatchObject({ spend: 2, conversions: 2, conversionValue: 998 });
  expect(result.campaigns[1]).toMatchObject({ id: '12', conversions: 0, conversionValue: 0 });
  expect(axios.post.mock.calls[4][1].query).toContain(`segments.conversion_action = '${action}'`);
});
