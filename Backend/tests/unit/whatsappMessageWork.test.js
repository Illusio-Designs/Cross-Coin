jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn() } }));
jest.mock('../../config/logging.js', () => ({ logger: { warn: jest.fn() } }));
jest.mock('../../model/whatsappConversationModel.js', () => ({ WhatsappMessage: { update: jest.fn() } }));
jest.mock('../../controller/whatsappController.js', () => ({ processSavedMessage: jest.fn() }));
jest.mock('../../services/notificationService.js', () => ({ notifyWhatsAppChanged: jest.fn() }));

const { sequelize } = require('../../config/db.js');
const { WhatsappMessage } = require('../../model/whatsappConversationModel.js');
const { processSavedMessage } = require('../../controller/whatsappController.js');
const work = require('../../services/whatsappMessageWork.js');

beforeEach(() => {
  jest.clearAllMocks();
  sequelize.query.mockImplementation(async (sql) => {
    if (sql.startsWith('SELECT message_id, kind')) return [];
    if (sql.startsWith("SELECT message_id FROM whatsapp_message_work WHERE state = 'queued'")) return [{ message_id: 14 }];
    if (sql.startsWith('SELECT conversation_id, kind')) return [{ conversation_id: 7, kind: 'inbound', details: '{"optOut":false}' }];
    if (sql.startsWith('SELECT message_id FROM whatsapp_message_work')) return [];
    return undefined;
  });
});

test('the scheduled worker processes a saved action when the original request process is gone', async () => {
  const transaction = {};
  await work.queue(14, 7, 'inbound', { optOut: false }, transaction);
  expect(sequelize.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO whatsapp_message_work'),
    expect.objectContaining({ transaction, replacements: [14, 7, 'inbound', '{"optOut":false}'] }));

  await work.run();

  expect(processSavedMessage).toHaveBeenCalledWith(14, 'inbound', { optOut: false });
  expect(sequelize.query).toHaveBeenCalledWith(expect.stringContaining("details = '{}'"),
    expect.objectContaining({ replacements: ['done', 14, expect.any(String)] }));
});

test('a started action with an unknown outcome is marked for review instead of replayed', async () => {
  processSavedMessage.mockRejectedValueOnce(new Error('Provider outcome unknown'));
  await work.run();
  expect(processSavedMessage).toHaveBeenCalledTimes(1);
  expect(WhatsappMessage.update).toHaveBeenCalledWith(
    { error_reason: 'Automated action could not be verified. Review this customer reply.' }, { where: { id: 14 } },
  );
  expect(sequelize.query).toHaveBeenCalledWith(expect.stringContaining('SET state = ?'),
    expect.objectContaining({ replacements: ['unconfirmed', 14, expect.any(String)] }));
});
