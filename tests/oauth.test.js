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

    assert.equal(result.ok, true);
    assert.equal(result.user.id, oAuthUserFirst.id);
    // Plain return means NO write: the row must be identical, field by field.
    assert.deepEqual(after, before);
});

// ----- soft-deleted identity (C-lite grace window) -----
test('deleted identity inside the grace window -> restores the same row', async () => {
    const deleted = await createUser({
        provider: Provider.GOOGLE,
        providerId: 'google_1',
        email: 'sameemail@gmail.com',
        password: null,
        emailVerified: new Date(),
        deletedAt: new Date(),
    });
    const before = await prisma.user.findUnique({ where: { id: deleted.id } });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    const after = await prisma.user.findUnique({ where: { id: deleted.id } });
    assert.ok(before.deletedAt instanceof Date);
    assert.equal(result.ok, true);
    assert.equal(result.user.id, deleted.id);
    assert.equal(after.deletedAt, null);
    assert.equal(await prisma.user.count(), 1);
});

test('deleted identity past the grace window -> refuses and writes nothing', async () => {
    const deleted = await createUser({
        provider: Provider.GOOGLE,
        providerId: 'google_1',
        email: 'sameemail@gmail.com',
        password: null,
        deletedAt: new Date(Date.now() - (GRACE_DAYS + 1) * 86400000),
    });
    const before = await prisma.user.findUnique({ where: { id: deleted.id } });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    const after = await prisma.user.findUnique({ where: { id: deleted.id } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this account can no longer be restored. sign up again');
    assert.deepEqual(after, before);
});

// ----- brand-new identity -----
test('new login with no email -> creates an OAuth-only row', async () => {
    // GitHub's basic profile can send "" instead of null for a private email.
    const result = await oauthLogin({ email: '' });

    assert.equal(result.ok, true);
    assert.equal(result.user.email, null);
    assert.equal(result.user.password, null);
    assert.equal(result.user.providerId, 'google_1');
    assert.equal(await prisma.user.count(), 1);
});

test('new login, email seen on another provider -> refuses and names that provider', async () => {
    await createUser({
        email: 'sameemail@gmail.com',
        password: null,
        provider: Provider.GITHUB,
        providerId: 'github_1',
    });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this email is registered with GITHUB, use that login');
});

test('new login, email on a password account, provider did not verify it -> refuses to link', async () => {
    const passwordUser = await createUser({ email: 'sameemail@gmail.com' });

    const result = await oauthLogin({
        email: 'sameemail@gmail.com',
        emailVerifiedByProvider: false,
    });

    const after = await prisma.user.findUnique({ where: { id: passwordUser.id } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this email already has an account. log in with your password instead');
    assert.equal(after.provider, null);
    assert.equal(after.providerId, null);
    assert.equal(await prisma.user.count(), 1);
});

test('new login, email on a password account, provider verified it -> links and keeps the password', async () => {
    const passwordUser = await createUser({ email: 'sameemail@gmail.com' });
    const before = await prisma.user.findUnique({ where: { id: passwordUser.id } });

    const result = await oauthLogin({
        email: 'sameemail@gmail.com',
        emailVerifiedByProvider: true,
        picture: 'https://example.com/avatar.png',
    });

    const after = await prisma.user.findUnique({ where: { id: passwordUser.id } });
    assert.equal(result.ok, true);
    assert.equal(after.id, before.id);
    assert.equal(after.provider, Provider.GOOGLE);
    assert.equal(after.providerId, 'google_1');
    assert.ok(after.emailVerified instanceof Date);
    assert.equal(after.picture, 'https://example.com/avatar.png');
    // Both logins keep working: the password is not wiped by linking.
    assert.equal(after.password, before.password);
    assert.equal(await prisma.user.count(), 1);
});

test('new login, same email and provider but a different providerId -> refuses', async () => {
    await createUser({
        email: 'sameemail@gmail.com',
        password: null,
        provider: Provider.GOOGLE,
        providerId: 'google_old',
    });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this email is already linked to a different account');
});

// ----- the email is held by a tombstone -----
test('new login, email held by a tombstone inside the window -> refuses to create', async () => {
    await createUser({
        email: 'sameemail@gmail.com',
        password: null,
        deletedAt: new Date(),
    });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this email belongs to an account pending deletion. log in to restore it');
    assert.equal(await prisma.user.count(), 1);
});

test('new login, email held by a tombstone past the window -> refuses, signup may reuse it', async () => {
    await createUser({
        email: 'sameemail@gmail.com',
        password: null,
        deletedAt: new Date(Date.now() - (GRACE_DAYS + 1) * 86400000),
    });

    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'this email belongs to a deleted account. sign up again');
    assert.equal(await prisma.user.count(), 1);
});

// ----- genuinely new email -----
test('new login with an unseen email -> creates the user, unverified', async () => {
    const result = await oauthLogin({ email: 'sameemail@gmail.com' });

    assert.equal(result.ok, true);
    assert.equal(result.user.email, 'sameemail@gmail.com');
    assert.equal(result.user.username, 'oauth_user');   // generated from displayName
    assert.equal(result.user.displayName, 'OAuth user');
    assert.equal(result.user.emailVerified, null);      // provider did not verify
    assert.equal(await prisma.user.count(), 1);
});

test('new login, verified email, username already taken -> suffix + stamp verification', async () => {
    await createUser({ username: 'oauth_user' });

    const result = await oauthLogin({
        email: 'sameemail@gmail.com',
        emailVerifiedByProvider: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.user.username, 'oauth_user_1');
    assert.ok(result.user.emailVerified instanceof Date);
    assert.equal(await prisma.user.count(), 2);
});
