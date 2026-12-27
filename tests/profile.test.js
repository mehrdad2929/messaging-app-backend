const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../app');
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const { createVerifiedUser, loginAs } = require('./helpers/factories');

beforeEach(resetDb);
after(() => prisma.$disconnect());

test('public profile returns only public fields, never email', async () => {
    const viewer = await createVerifiedUser();
    const target = await createVerifiedUser({
        username: 'bob_public',
        displayName: 'Bob Public',
        picture: 'https://example.com/bob.png',
    });

    const res = await request(app)
        .get(`/api/profile/${target.id}`)
        .set('Cookie', await loginAs(viewer));

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
        user: {
            id: target.id,
            username: 'bob_public',
            displayName: 'Bob Public',
            picture: 'https://example.com/bob.png',
        },
    });
});
