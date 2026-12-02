const bcrypt = require('bcrypt');
const { matchStaffCredentials } = require('../../utils/staffLogin.js');

test('admin login matches the correct staff record when an email has multiple accounts', async () => {
    const first = { id: 1, password: await bcrypt.hash('another-password', 4) };
    const second = { id: 2, password: await bcrypt.hash('correct-password', 4) };
    expect(await matchStaffCredentials([first, second], 'correct-password', bcrypt.compare)).toBe(second);
    expect(await matchStaffCredentials([first, second], 'wrong-password', bcrypt.compare)).toBeNull();
});
