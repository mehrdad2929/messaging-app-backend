const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../app');
const prisma = require('../db/prisma');
const { resetDb } = require('./helpers/db');
const {
    createVerifiedUser,
    createConversation,
    addParticipant,
    loginAs,
} = require('./helpers/factories');

beforeEach(resetDb);
after(() => prisma.$disconnect());

const demote = (cookie, conversationId, targetUserId) =>
    request(app)
        .post(`/api/conversations/${conversationId}/participants/${targetUserId}/demote`)
        .set('Cookie', cookie);

const removeParticipant = (cookie, conversationId, targetUserId) =>
    request(app)
        .delete(`/api/conversations/${conversationId}/participants/${targetUserId}`)
        .set('Cookie', cookie);

const roleOf = async (conversationId, userId) => {
    const row = await prisma.conversationParticipant.findUnique({
        where: { userId_conversationId: { userId, conversationId } },
    });
    return row.role;
};

test('admin cannot demote the owner', async () => {
    const owner = await createVerifiedUser();
    const admin = await createVerifiedUser();
    const conversation = await createConversation({ createdBy: owner });
    await addParticipant(conversation, admin, 'ADMIN');

    const res = await demote(await loginAs(admin), conversation.id, owner.id);

    assert.equal(res.status, 403);
    assert.equal(await roleOf(conversation.id, owner.id), 'OWNER');
});

test('owner cannot demote themselves', async () => {
    const owner = await createVerifiedUser();
    const conversation = await createConversation({ createdBy: owner });

    const res = await demote(await loginAs(owner), conversation.id, owner.id);

    assert.equal(res.status, 403);
    assert.equal(await roleOf(conversation.id, owner.id), 'OWNER');
});

test('admin cannot demote another admin', async () => {
    const owner = await createVerifiedUser();
    const adminA = await createVerifiedUser();
    const adminB = await createVerifiedUser();
    const conversation = await createConversation({ createdBy: owner });
    await addParticipant(conversation, adminA, 'ADMIN');
    await addParticipant(conversation, adminB, 'ADMIN');

    const res = await demote(await loginAs(adminA), conversation.id, adminB.id);

    assert.equal(res.status, 403);
    assert.equal(await roleOf(conversation.id, adminB.id), 'ADMIN');
});

test('admin cannot remove another admin', async () => {
    const owner = await createVerifiedUser();
    const adminA = await createVerifiedUser();
    const adminB = await createVerifiedUser();
    const conversation = await createConversation({ createdBy: owner });
    await addParticipant(conversation, adminA, 'ADMIN');
    await addParticipant(conversation, adminB, 'ADMIN');

    const res = await removeParticipant(await loginAs(adminA), conversation.id, adminB.id);

    assert.equal(res.status, 403);
    const row = await prisma.conversationParticipant.findUnique({
        where: { userId_conversationId: { userId: adminB.id, conversationId: conversation.id } },
    });
    assert.equal(row.deletedAt, null);
});

test('owner can demote an admin to member', async () => {
    const owner = await createVerifiedUser();
    const admin = await createVerifiedUser();
    const conversation = await createConversation({ createdBy: owner });
    await addParticipant(conversation, admin, 'ADMIN');

    const res = await demote(await loginAs(owner), conversation.id, admin.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.conversationParticipant.role, 'MEMBER');
    assert.equal(await roleOf(conversation.id, admin.id), 'MEMBER');
});
