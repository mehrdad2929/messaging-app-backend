const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { findOrCreateOAuthUser } = require('../config/passport');
const { Provider } = require('../generated/prisma')
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const { createUser } = require('./helpers/factories');
const { GRACE_DAYS } = require('../utils/accountLifecycle');

beforeEach(resetDb);
after(() => prisma.$disconnect());
const oauthLogin = (overrides = {}) => findOrCreateOAuthUser({
    provider: Provider.GOOGLE,
    providerId: 'google_1',
    email: null,
    emailVerifiedByProvider: false,
    displayName: 'OAuth user',
    picture: null,
    ...overrides,
});
test('The incoming email belongs to a DIFFERENT live account -> ok:false', async () => {
    await createUser({
        password: null,
        provider: Provider.GOOGLE,
        providerId: 'google_1',
    });

    await createUser({
        email: 'sameemail@gmail.com',
    });
    const before = await prisma.user.findMany({ orderBy: { id: 'asc' } });
    const result = await oauthLogin({
        email: 'sameemail@gmail.com',
    })
    const after = await prisma.user.findMany({ orderBy: { id: 'asc' } });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'another account already uses this email');
    assert.deepEqual(after, before);

});

test('First login came with no email, now the provider sends one, and we just proved nobody else owns it -> ok:true',
    async () => {

        const oAuthFirst = await createUser({
            provider: Provider.GOOGLE,
            providerId: 'google_1',
            email: null,
            displayName: 'OAuth user',
            picture: null,
        });
        const before = await prisma.user.findFirst({ where: { id: oAuthFirst.id } });
        const result = await oauthLogin({
            email: 'sameemail@gmail.com',
        })
        const after = await prisma.user.findFirst({ where: { id: oAuthFirst.id } });

        assert.equal(before.email, null);
        assert.equal(after.email, 'sameemail@gmail.com');
        assert.equal(after.emailVerified, null);
        assert.equal(await prisma.user.count(), 1);

        assert.equal(result.ok, true);
        assert.equal(result.user.email, 'sameemail@gmail.com');
        assert.equal(result.user.displayName, 'OAuth user');
        assert.equal(result.user.providerId, 'google_1');
    });


test('provider now verifies an email we already had on file -> ok:true',
    async () => {

        const oAuthUserFirst = await createUser({
            email: 'sameemail@gmail.com',
            password: null,
            provider: Provider.GOOGLE,
            providerId: 'google_1',
        });
        const before = await prisma.user.findFirst({ where: { id: oAuthUserFirst.id } });
        assert.equal(before.emailVerified, null);

        const result = await oauthLogin({
            email: 'sameemail@gmail.com',
            emailVerifiedByProvider: true
        })
        const after = await prisma.user.findFirst({ where: { id: oAuthUserFirst.id } });

        assert.ok(after.emailVerified instanceof Date);
        assert.equal(await prisma.user.count(), 1);

        assert.equal(result.ok, true);
        assert.equal(result.user.id, oAuthUserFirst.id);
        assert.ok(result.user.emailVerified instanceof Date);

    });
test('happy return of the oauth user -> ok:true', async () => {

    const oAuthUserFirst = await createUser({
        password: null,
        email: 'sameemail@gmail.com',
        provider: Provider.GOOGLE,
        emailVerified: new Date(),
        providerId: 'google_1',
    });
    const before = await prisma.user.findFirst({ where: { id: oAuthUserFirst.id } });
    const result = await oauthLogin({})
    const after = await prisma.user.findFirst({ where: { id: oAuthUserFirst.id } });

    assert.equal(await prisma.user.count(), 1);
    assert.equal(before.id, after.id);

    assert.equal(result.ok, true);
    assert.equal(result.user.id, oAuthUserFirst.id);

});
