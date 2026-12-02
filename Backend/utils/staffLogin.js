// An email can belong to multiple brand accounts. Match the password against
// eligible staff records instead of trusting whichever row findOne returns.
async function matchStaffCredentials(staffUsers, password, compare) {
    for (const candidate of staffUsers) {
        if (candidate.password && await compare(password, candidate.password)) return candidate;
    }
    return null;
}

module.exports = { matchStaffCredentials };
