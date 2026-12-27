const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../app');
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const { createVerifiedUser, loginAs } = require('./helpers/factories');

beforeEach(resetDb);
after(() => prisma.$disconnect());

const search = (cookie, query) =>
    request(app).get(`/api/users/search${query}`).set('Cookie', cookie);

test('search returns case-insensitive username prefix matches, excluding self and deleted users, without email', async () => {
    const viewer = await createVerifiedUser({ username: 'alice_viewer' });
    const alice = await createVerifiedUser({
        username: 'alice_peer',
        displayName: 'Alice Peer',
        picture: 'https://example.com/alice.png',
    });
    const alicia = await createVerifiedUser({
        username: 'alicia_peer',
        displayName: 'Alicia Peer',
        picture: null,
    });
    await createVerifiedUser({ username: 'alice_deleted', deletedAt: new Date() });
    await createVerifiedUser({ username: 'bob_peer' });

    const res = await search(await loginAs(viewer), '?q=ALI');

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.users, [
        { id: alice.id, username: 'alice_peer', displayName: 'Alice Peer', picture: 'https://example.com/alice.png' },
        { id: alicia.id, username: 'alicia_peer', displayName: 'Alicia Peer', picture: null },
    ]);
});

test('search trims q and honors limit', async () => {
    const viewer = await createVerifiedUser({ username: 'viewer_search' });
    await createVerifiedUser({ username: 'team_a' });
    await createVerifiedUser({ username: 'team_b' });
    await createVerifiedUser({ username: 'team_c' });

    const res = await search(await loginAs(viewer), '?q=%20team%20&limit=2');

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.users.map((user) => user.username), ['team_a', 'team_b']);
});

test('search rejects a missing or shorter-than-2-character q', async () => {
    const viewer = await createVerifiedUser();
    const cookie = await loginAs(viewer);

    const missing = await search(cookie, '');
    const tooShort = await search(cookie, '?q=a');

    assert.equal(missing.status, 400);
    assert.equal(tooShort.status, 400);
});
