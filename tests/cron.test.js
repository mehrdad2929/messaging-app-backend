const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../app');
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const { createUser } = require('./helpers/factories');
const { GRACE_DAYS } = require('../utils/accountLifecycle');

const SECRET = 'test-cron-secret';

test.beforeEach(async () => {
    await resetDb();
    process.env.CRON_SECRET = SECRET;
});

test.after(() => {
    delete process.env.CRON_SECRET;
});

test('cron sweep without the bearer secret -> 401 and writes nothing', async () => {
    const expired = await createUser({
        deletedAt: new Date(Date.now() - (GRACE_DAYS + 1) * 86400000),
    });

    const res = await request(app).get('/api/cron/sweep');

    assert.equal(res.status, 401);
    const after = await prisma.user.findUnique({ where: { id: expired.id } });
    assert.equal(after.username, expired.username);
    assert.equal(after.email, expired.email);
});

test('cron sweep with the wrong secret -> 401', async () => {
    const res = await request(app)
        .get('/api/cron/sweep')
        .set('Authorization', 'Bearer wrong-secret');

    assert.equal(res.status, 401);
});

test('cron sweep anonymizes expired tombstones only and is idempotent', async () => {
    const expired = await createUser({
        deletedAt: new Date(Date.now() - (GRACE_DAYS + 1) * 86400000),
    });
    const inWindow = await createUser({
        deletedAt: new Date(Date.now() - (GRACE_DAYS - 1) * 86400000),
    });
    const live = await createUser();

    const res = await request(app)
        .get('/api/cron/sweep')
        .set('Authorization', `Bearer ${SECRET}`);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { anonymized: 1 });

    const expiredAfter = await prisma.user.findUnique({ where: { id: expired.id } });
    assert.match(expiredAfter.username, new RegExp(`^deleted_${expired.id}_`));
    assert.equal(expiredAfter.email, null);

    const inWindowAfter = await prisma.user.findUnique({ where: { id: inWindow.id } });
    assert.equal(inWindowAfter.username, inWindow.username);
    const liveAfter = await prisma.user.findUnique({ where: { id: live.id } });
    assert.equal(liveAfter.username, live.username);

    const second = await request(app)
        .get('/api/cron/sweep')
        .set('Authorization', `Bearer ${SECRET}`);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, { anonymized: 0 });
});
