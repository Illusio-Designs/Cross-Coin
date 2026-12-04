const {EventEmitter}=require('events');
jest.mock('sequelize',()=>({Op:{gte:Symbol('gte'),lt:Symbol('lt')},QueryTypes:{SELECT:'SELECT'}}),{virtual:true});
jest.mock('../../model/whatsappConversationModel.js',()=>({WhatsappConversation:{findAll:jest.fn(),findByPk:jest.fn(),findOne:jest.fn()},WhatsappMessage:{findAll:jest.fn(),findByPk:jest.fn(),findOne:jest.fn(),update:jest.fn(),create:jest.fn()}}));
jest.mock('../../services/whatsappService.js',()=>({sendMediaMessage:jest.fn(),sendTextMessage:jest.fn()}));
jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn(), transaction: jest.fn(), literal: jest.fn() } }));
jest.mock('../../services/whatsappInsightsService.js', () => ({
  getInboxSettings: jest.fn(async () => ({ opt_out_words: [] })),
  matchesOptOut: jest.fn((value, words) => words.includes(value)),
  handleInboundAutomation: jest.fn(async () => ({ handled: true })),
}));
jest.mock('../../config/logging.js',()=>({logger:{warn:jest.fn(),error:jest.fn(),info:jest.fn()}}));
jest.mock('../../services/whatsappMessageWork.js', () => ({ ensureSchema: jest.fn(), queue: jest.fn(), startSoon: jest.fn() }));
jest.mock('../../services/whatsappMarketingConsent.js', () => ({ ensureSchema: jest.fn(), revokeOptIn: jest.fn(), recordOptIn: jest.fn() }));
jest.mock('../../utils/uploadsDir.js',()=>'/tmp/whatsapp-test-media');
jest.mock('../../services/notificationService.js',()=>({getLatestWhatsAppId:jest.fn(),waitForWhatsApp:jest.fn(),notifyWhatsAppChanged:jest.fn(),emitNewWhatsApp:jest.fn()}));
const {streamUpdates,receiveWebhook,getConversations,getMessages,retryAttachment}=require('../../controller/whatsappController.js');
const notifications=require('../../services/notificationService.js');
const {WhatsappConversation,WhatsappMessage}=require('../../model/whatsappConversationModel.js');
function response(){const r=new EventEmitter();r.status=jest.fn(()=>r);r.json=jest.fn();r.setHeader=jest.fn();return r;}
beforeEach(()=>{jest.clearAllMocks();notifications.getLatestWhatsAppId.mockResolvedValue(12);notifications.waitForWhatsApp.mockResolvedValue('timeout');});
test('initial lightweight stream returns a cursor without rebuilding the conversation list',async()=>{
 const r=response();await streamUpdates({query:{changes:'1'}},r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({success:true,changed:true,kind:'initial',after:12}));expect(WhatsappConversation.findAll).not.toHaveBeenCalled();expect(notifications.waitForWhatsApp).not.toHaveBeenCalled();
});
test('an already-saved new message is returned without parking the request',async()=>{
 const r=response();await streamUpdates({query:{changes:'1',after:'11'}},r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({kind:'message',changed:true,after:12}));expect(notifications.waitForWhatsApp).not.toHaveBeenCalled();
});
test('a saved delivery/read status wakes the inbox even when no message id changed',async()=>{
 notifications.waitForWhatsApp.mockResolvedValueOnce('status');const r=response();await streamUpdates({query:{changes:'1',after:'12'}},r);
 expect(notifications.waitForWhatsApp).toHaveBeenCalledWith(3000,expect.objectContaining({signal:expect.any(AbortSignal)}));expect(r.json).toHaveBeenCalledWith(expect.objectContaining({kind:'status',changed:true,after:12}));
});
test('heartbeat supports the active-chat fallback without requesting a conversation snapshot',async()=>{
 const r=response();await streamUpdates({query:{changes:'1',after:'12'}},r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({changed:false,kind:'timeout',after:12}));expect(WhatsappConversation.findAll).not.toHaveBeenCalled();
});
test('an event missed while reconnecting is recovered by the primary-key cursor',async()=>{
 notifications.getLatestWhatsAppId.mockResolvedValueOnce(12).mockResolvedValueOnce(13);const r=response();await streamUpdates({query:{changes:'1',after:'12'}},r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({changed:true,kind:'message',after:13}));
});
test('closing the response aborts its parked waiter and removes listeners',async()=>{
 notifications.waitForWhatsApp.mockImplementationOnce((ms,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve('aborted'))));const r=response();const work=streamUpdates({query:{changes:'1',after:'12'}},r);for(let i=0;i<10;i++)await Promise.resolve();r.emit('close');await work;expect(r.json).not.toHaveBeenCalled();expect(r.listenerCount('close')).toBe(0);
});
test.each(['-1','bad','1.1','9007199254740993'])('invalid cursor %s is rejected',async after=>{
 const r=response();await streamUpdates({query:{changes:'1',after}},r);expect(r.status).toHaveBeenCalledWith(400);expect(notifications.getLatestWhatsAppId).not.toHaveBeenCalled();
});
test.each(['delivered','read','failed'])('webhook %s change notifies only after the status is saved',async status=>{
 const calls=[];WhatsappMessage.findAll.mockResolvedValue([{id:5,wa_message_id:'wamid-1',status:'sent'}]);WhatsappMessage.update.mockImplementation(async()=>{calls.push('saved');});notifications.notifyWhatsAppChanged.mockImplementation(()=>calls.push('notified'));
 const r=response();await receiveWebhook({body:{object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{statuses:[{id:'wamid-1',status}]}}]}]}},r);
 expect(calls).toEqual(['saved','notified']);expect(notifications.notifyWhatsAppChanged).toHaveBeenCalledWith('status');
});
test('duplicate or stale status receipt does not trigger another refresh',async()=>{
 WhatsappMessage.findAll.mockResolvedValue([{id:5,wa_message_id:'wamid-1',status:'read'}]);await receiveWebhook({body:{object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{statuses:[{id:'wamid-1',status:'delivered'}]}}]}]}},response());expect(WhatsappMessage.update).not.toHaveBeenCalled();expect(notifications.notifyWhatsAppChanged).not.toHaveBeenCalled();
});
test('a failed status write does not publish an unpersisted receipt',async()=>{
 WhatsappMessage.findAll.mockResolvedValue([{id:5,wa_message_id:'wamid-1',status:'sent'}]);WhatsappMessage.update.mockRejectedValueOnce(Error('DB unavailable'));
 const res = response();
 await receiveWebhook({body:{object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{statuses:[{id:'wamid-1',status:'read'}]}}]}]}},res);expect(notifications.notifyWhatsAppChanged).not.toHaveBeenCalled();
 expect(res.status).toHaveBeenCalledWith(503);
});

test('the webhook records STOP with the inbound message before acknowledging it', async () => {
  const { sequelize } = require('../../config/db.js');
  const transaction = { LOCK: { UPDATE: 'update' } };
  const thread = { id: 7, brand_id: 5, customer_name: 'Test customer', opted_out: false, update: jest.fn() };
  const res = response();
  WhatsappMessage.findOne.mockResolvedValueOnce(null);
  WhatsappMessage.create.mockResolvedValueOnce({ id: 8 });
  WhatsappConversation.findOne.mockResolvedValueOnce(thread);
  WhatsappConversation.findByPk.mockResolvedValueOnce(thread);
  sequelize.transaction.mockImplementationOnce(async (work) => {
    const result = await work(transaction);
    expect(res.json).not.toHaveBeenCalled();
    return result;
  });
  const inbound = { from: '919999999999', id: 'stop-fixture', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'STOP' } };
  await receiveWebhook({
    body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [inbound] } }] }] },
  }, res);
  expect(WhatsappMessage.create).toHaveBeenCalledWith(expect.objectContaining({ wa_message_id: 'stop-fixture' }), { transaction });
  expect(require('../../services/whatsappMarketingConsent.js').revokeOptIn).toHaveBeenCalledWith('919999999999', transaction);
  expect(require('../../services/whatsappMessageWork.js').queue).toHaveBeenCalledWith(8, 7, 'inbound', expect.objectContaining({ optOut: true }), transaction);
  expect(thread.update).toHaveBeenCalledWith(expect.objectContaining({ opted_out: true }), { transaction });
  expect(res.status).toHaveBeenCalledWith(200);
  await new Promise(setImmediate);
});

test('inbox preview loads rows in one query without waiting for filter counts or order details', async () => {
  const { sequelize } = require('../../config/db.js');
  const row = (id) => ({ id, phone_hash: 'fixture', toJSON: () => ({ id }) });
  sequelize.query.mockResolvedValueOnce([row(3), row(2), row(1)]);
  const res = response();
  await getConversations({ query: { brandId: '8', filter: 'unread', preview: '1', limit: '2' } }, res);
  expect(sequelize.query).toHaveBeenCalledTimes(1);
  expect(sequelize.query).toHaveBeenCalledWith(expect.stringMatching(/c\.brand_id = :brandId.*c\.unread_count > 0/s),
    expect.objectContaining({ replacements: expect.objectContaining({ limit: 3, brandId: 8 }), mapToModel: true }));
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
    success: true, preview: true, hasMore: true,
    conversations: [expect.objectContaining({ id: 3 }), expect.objectContaining({ id: 2 })],
  }));
});

test('prefetching a message page keeps unread status and reuses quoted messages in that page', async () => {
  const conversation = { unread_count: 2, update: jest.fn() };
  const message = (id, quoted_message_id) => ({ id, quoted_message_id, toJSON: () => ({ id, body: 'Text' }) });
  WhatsappConversation.findByPk.mockResolvedValueOnce(conversation);
  WhatsappMessage.findAll.mockResolvedValueOnce([message(2, 1), message(1)]);
  const res = response();
  await getMessages({ params: { id: 7 }, query: { preview: '1' } }, res);
  expect(conversation.update).not.toHaveBeenCalled();
  expect(WhatsappMessage.findAll).toHaveBeenCalledTimes(1);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, messages: [
    expect.objectContaining({ id: 1 }),
    expect.objectContaining({ id: 2, _quotedMsg: expect.objectContaining({ id: 1 }) }),
  ] }));
});

test('an active thread can refresh receipts outside the newest page', async () => {
  const receipt = { id: 1, status: 'read' };
  WhatsappConversation.findByPk.mockResolvedValueOnce({ unread_count: 0 });
  WhatsappMessage.findAll
    .mockResolvedValueOnce([{ id: 50, toJSON: () => ({ id: 50, body: 'new' }) }])
    .mockResolvedValueOnce([receipt]);
  const res = response();
  await getMessages({ params: { id: 7 }, query: { receiptFrom: '1' } }, res);
  expect(WhatsappMessage.findAll).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ conversation_id: 7, direction: 'outbound' }),
    raw: true,
  }));
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, receipts: [receipt] }));
});

test('retry queues a stored attachment and the worker sends it as media', async () => {
  const wa = require('../../services/whatsappService.js');
  const work = require('../../services/whatsappMessageWork.js');
  const { processSavedMessage } = require('../../controller/whatsappController.js');
  const { sequelize } = require('../../config/db.js');
  const transaction = {};
  const stored = { id: 10, conversation_id: 7, type: 'image', body: '{"url":"fixture-image"}' };
  const message = { ...stored, toJSON: () => stored };
  const conversation = { id: 7, last_inbound_at: new Date(), brand_id: 5, customer_phone: 'test-recipient', update: jest.fn().mockResolvedValue(null) };
  WhatsappConversation.findByPk.mockResolvedValueOnce(conversation).mockResolvedValueOnce(conversation);
  WhatsappMessage.findOne.mockResolvedValueOnce(message);
  WhatsappMessage.findByPk.mockResolvedValueOnce({ ...stored, status: 'sending' });
  WhatsappMessage.update.mockResolvedValueOnce([1]);
  sequelize.transaction.mockImplementationOnce(fn => fn(transaction));
  wa.sendMediaMessage.mockResolvedValueOnce({ messages: [{ id: 'new-provider-id' }] });

  const res = response();
  await retryAttachment({ params: { id: 7, messageId: 10 } }, res);
  expect(sequelize.query).not.toHaveBeenCalled();
  expect(work.queue).toHaveBeenCalledWith(10, 7, 'outbound', { brandId: 5 }, transaction);
  expect(wa.sendMediaMessage).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, message: expect.objectContaining({ status: 'sending' }) }));

  await processSavedMessage(10, 'outbound', { brandId: 5 });
  expect(wa.sendMediaMessage).toHaveBeenCalledWith('test-recipient',
    expect.objectContaining({ mediaId: 'fixture-image', kind: 'image', callbackData: 'obzus:staff:10' }), 5);
  expect(WhatsappMessage.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'sent', wa_message_id: 'new-provider-id' }), expect.anything());
});

test('an ID-only WhatsApp message appears in the inbox without running phone-based order automation', async () => {
  const work = require('../../services/whatsappMessageWork.js');
  const { sequelize } = require('../../config/db.js');
  const transaction = { LOCK: { UPDATE: 'update' } };
  const thread = { id: 9, brand_id: 1, customer_name: 'Shopper', update: jest.fn() };
  WhatsappMessage.findOne.mockResolvedValueOnce(null);
  WhatsappMessage.create.mockResolvedValueOnce({ id: 14 });
  WhatsappConversation.findOne.mockResolvedValueOnce(thread);
  WhatsappConversation.findByPk.mockResolvedValueOnce(thread);
  sequelize.transaction.mockImplementationOnce(fn => fn(transaction));
  const inbound = { from_user_id: 'IN.abc123', id: 'id-only-fixture', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Hello' } };
  const res = response();
  await receiveWebhook({
    webhookVerified: true,
    body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [inbound] } }] }] },
  }, res);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(WhatsappConversation.findOne).toHaveBeenCalledWith({ where: { customer_phone: expect.stringMatching(/^wa:[a-p]{17}$/) } });
  expect(WhatsappMessage.create).toHaveBeenCalledWith(expect.objectContaining({ body: 'Hello', conversation_id: 9 }), { transaction });
  expect(work.queue).not.toHaveBeenCalled();
});

test('a receipt can attach to a staff message before its send response is saved', async () => {
  WhatsappMessage.findAll.mockResolvedValueOnce([]);
  WhatsappMessage.findOne.mockResolvedValueOnce({ id: 17, status: 'sending' });
  WhatsappMessage.update.mockResolvedValueOnce([1]);
  const res = response();
  await receiveWebhook({
    webhookVerified: true,
    body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      statuses: [{ id: 'wamid-fast', status: 'delivered', biz_opaque_callback_data: 'obzus:staff:17' }],
    } }] }] },
  }, res);

  expect(WhatsappMessage.update).toHaveBeenCalledWith({ status: 'delivered', wa_message_id: 'wamid-fast' },
    { where: { id: 17, status: ['sending', 'received', 'sent'] } });
  expect(res.status).toHaveBeenCalledWith(200);
});
