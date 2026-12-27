const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../app');
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const { createVerifiedUser } = require('./helpers/factories');

beforeEach(resetDb);
after(() => prisma.$disconnect());

const signup = (overrides = {}) =>
    request(app).post('/auth/signup').send({
        username: 'alice',
        email: 'alice@example.com',
        displayName: 'Alice',
        password: 'secret123',
        ...overrides,
    });

test('signup rejects a username shorter than 3 characters', async () => {
    const res = await signup({ username: 'ab' });

    assert.equal(res.status, 400);
    assert.equal(res.body.errors[0].path, 'username');
    assert.equal(await prisma.user.count(), 0);
});

test('signup rejects a username longer than 30 characters', async () => {
    const res = await signup({ username: 'a'.repeat(31) });

    assert.equal(res.status, 400);
    assert.equal(res.body.errors[0].path, 'username');
    assert.equal(await prisma.user.count(), 0);
});

test('signup rejects a display name longer than 50 characters', async () => {
    const res = await signup({ displayName: 'A'.repeat(51) });

    assert.equal(res.status, 400);
    assert.equal(res.body.errors[0].path, 'displayName');
    assert.equal(await prisma.user.count(), 0);
});

test('login trims surrounding whitespace from the username', async () => {
    const alice = await createVerifiedUser({ username: 'alice_trim' });

    const res = await request(app)
        .post('/auth/login')
        .send({ username: '  alice_trim  ', password: 'secret123' });

    assert.equal(res.status, 200);
    assert.equal(res.body.userId, alice.id);
});
