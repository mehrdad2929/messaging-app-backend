const prisma = require('../db/prisma');
const { matchedData } = require('express-validator');
const { Role, ConversationType } = require('../generated/prisma')
const { ok, created, httpError } = require('../utils/respond');
const { issueCodeForUser, pruneVerificationCodes } = require('../utils/verification');
// Deletion grace window (todo.md O): deleteUser starts it, the sweep/lazy
// checks end it.
const { GRACE_DAYS, graceEndedAt, anonymizeExpiredUsers } = require('../utils/accountLifecycle');
const crypto = require('node:crypto');
// Vercel Cron sends GET with Authorization: Bearer $CRON_SECRET (only when
// CRON_SECRET is set on the project). Timing-safe compare, fail closed if unset.
exports.cronSweep = async (req, res, next) => {
    try {
        const secret = process.env.CRON_SECRET;
        const expected = secret ? `Bearer ${secret}` : '';
        const actual = req.headers.authorization || '';
        const authorized = expected !== ''
            && Buffer.byteLength(actual) === Buffer.byteLength(expected)
            && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
        if (!authorized) {
            throw httpError(401, 'Unauthorized');
        }
        const anonymized = await anonymizeExpiredUsers();
        const prunedCodes = await pruneVerificationCodes();
        return ok(res, { anonymized, prunedCodes });
    } catch (error) {
        next(error);
    }
};
exports.health = async (req, res) => {
    const checks = {
        server: 'ok', // if we're executing this, Express is definitionally up
        database: 'unknown'
    };

    try {
        await prisma.$queryRaw`SELECT 1`;
        checks.database = 'ok';
    } catch (error) {
        checks.database = 'down';
    }

    const isHealthy = Object.values(checks).every((status) => status === 'ok');

    // one shape for both outcomes: whatever the health is, you get
    // { status, checks, timestamp }. only the status code changes.
    return res.status(isHealthy ? 200 : 503).json({
        status: isHealthy ? 'ok' : 'degraded',
        checks,
        timestamp: new Date().toISOString()
    });
};
exports.getProfile = async (req, res, next) => {
    try {
        const targetUserId = parseInt(req.params.targetUserId);
        const user = await prisma.user.findUnique({
            where: {
                id: targetUserId,
                deletedAt: null
            },
            select: {
                id: true,
                username: true,
                displayName: true,
                picture: true
            }
        });
        if (!user) {
            throw httpError(404, 'no such user!');
        }
        return ok(res, { user });
    } catch (error) {
        next(error);
    }
};
exports.searchUsers = async (req, res, next) => {
    try {
        const { q, limit } = matchedData(req);
        const users = await prisma.user.findMany({
            where: {
                deletedAt: null,
                id: { not: req.user.id },
                username: { startsWith: q, mode: 'insensitive' }
            },
            select: {
                id: true,
                username: true,
                displayName: true,
                picture: true
            },
            orderBy: { username: 'asc' },
            take: Math.min(limit || 20, 50)
        });
        return ok(res, { users });
    } catch (error) {
        next(error);
    }
};
exports.getUser = async (req, res, next) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user.id },
            select: {
                id: true,
                username: true,
                email: true,
                displayName: true,
                picture: true,
                provider: true,
                createdAt: true,
                deletedAt: true
                //some more info maybe
            }
        });
        if (!user || user.deletedAt) {
            throw httpError(404, 'no such user!');
        }
        return ok(res, { user });
    } catch (error) {
        next(error);
    }
};
exports.updateUser = async (req, res, next) => {
    try {
        const { newUsername, newEmail, newDisplayName, newPicture } = req.body;
        const userId = req.user.id;
        // We need the CURRENT email before overwriting it: if the address
        // changes, the stored verification belongs to the OLD address and
        // must die with it — otherwise verified status transfers to an
        // address nobody proved ownership of.
        const current = await prisma.user.findUnique({
            where: { id: userId },
            select: { email: true }
        });
        if (!current) {
            throw httpError(404, 'no such user');
        }
        // newEmail arrives already normalized (validation's customSanitizer
        // lowercases/trims it into req.body), so a plain !== is a real
        // compare, not a formatting accident.
        const emailChanged = newEmail !== undefined && newEmail !== current.email;
        const newUser = await prisma.user.update({
            where: { id: userId },
            data: {
                username: newUsername ?? undefined,
                email: newEmail ?? undefined,
                displayName: newDisplayName ?? undefined,
                picture: newPicture ?? undefined,
                // Clear + write in the SAME update: there is never a moment
                // where the new address looks verified.
                ...(emailChanged ? { emailVerified: null } : {})
            },
            select: {
                id: true,
                username: true,
                email: true,
                displayName: true,
                picture: true,
                provider: true,
                emailVerified: true,
                createdAt: true,
            }
        });
        // New address -> new code, via the same helper the request-code route
        // uses. It burns the old address's leftover codes too, so a code
        // sitting in the OLD inbox can't verify the NEW address.
        // Best-effort, same rule as signup: mail failure must not fail the
        // update. verificationSent is only present when the email changed, so
        // `false` always means "sending failed", never "nothing to send".
        let verificationSent = false;
        if (emailChanged) {
            // The old address's live codes are dead the moment the email
            // changes — and the cooldown inside issueCodeForUser measures
            // "time since last SEND", which went to a DIFFERENT address.
            // Burn them first so the new address (which has never received
            // anything) isn't throttled by the old one's history. Without
            // this, the main typo-fix flow (signup -> fix email seconds
            // later) always eats a 429 and the user waits a minute staring
            // at a verify screen. writeLimiter on this route stays as the
            // anti-abuse backstop against email-toggle budget burning.
            await prisma.verificationCode.deleteMany({
                where: { userId, consumedAt: null },
            });
            try {
                await issueCodeForUser(userId);
                verificationSent = true;
            } catch (mailError) {
                console.error(`[otp] email-change code NOT sent for user ${userId}:`, mailError.message);
            }
        }
        return ok(res, { user: newUser, ...(emailChanged ? { verificationSent } : {}) });
    } catch (error) {
        if (error.code === 'P2002') {
            const field = error.meta?.target?.[0];
            return next(httpError(409, `User with this ${field} already exists`));
        }
        next(error);
    }
};
exports.deleteUser = async (req, res, next) => {
    try {
        // Deletion opens a GRACE WINDOW (utils/accountLifecycle.js): the row
        // keeps username/email/picture/provider for GRACE_DAYS so a fresh
        // login (password or OAuth identity match) restores the account by
        // clearing deletedAt. Anonymization is NOT done here - it happens when
        // the window ends (lazy touches + the daily sweep). The old commented
        // block would have written displayName: null, violating the NOT NULL
        // constraint, and was never enabled anyway.
        const user = await prisma.user.update({
            where: { id: req.user.id },
            data: { deletedAt: new Date() },
            select: {
                id: true,
                deletedAt: true
            }
        });
        res.clearCookie('token');
        return ok(res, {
            user,
            // so the frontend can say "log in before <date> to cancel deletion"
            restorableUntil: graceEndedAt(user.deletedAt),
            graceDays: GRACE_DAYS,
        });
    } catch (error) {
        next(error);
    }
};

const createDm = async ({ targetUserId, currentUserId }) => {
    if (targetUserId === currentUserId) {
        throw httpError(403, 'you can not have DM with yourself');
    }
    const result = await prisma.$transaction(async (tx) => {
        const targetUser = await tx.user.findUnique({
            where: { id: targetUserId }
        });
        if (!targetUser || targetUser.deletedAt) {
            throw httpError(404, 'no such targetUser');
        }
        const dmKey = [currentUserId, targetUserId].sort((a, b) => a - b).join('_');
        const conversation = await tx.conversation.create({
            data: {
                conversationType: ConversationType.DM,
                dmKey
            }
        });
        await tx.conversationParticipant.createMany({
            data: [
                { userId: currentUserId, conversationId: conversation.id },
                { userId: targetUserId, conversationId: conversation.id }
            ]
        })
        return { conversation };
    })
    return result;
}
const createGroupOrChannel = async ({ conversationName, conversationType, currentUserId, conversationParticipantsIds }) => {
    const result = await prisma.$transaction(async (tx) => {
        const existingParticipantsIdsObj = await tx.user.findMany({
            where: {
                id: {
                    in:
                        conversationParticipantsIds
                },
                deletedAt: null
            },
            select: { id: true }
        })
        const conversation = await tx.conversation.create({
            data: { name: conversationName, conversationType }
        })
        const existingParticipantsIds = existingParticipantsIdsObj.map((obj) => obj.id);
        const nonExistingParticipantsIds = conversationParticipantsIds.filter((id) => !existingParticipantsIds.includes(id));
        await tx.conversationParticipant.create({
            data: {
                userId: currentUserId,
                conversationId: conversation.id,
                role: Role.OWNER
            }
        })
        await tx.conversationParticipant.createMany({
            data: existingParticipantsIds.filter((id) => id != currentUserId).map(id => ({
                userId: id,
                conversationId: conversation.id
            })),
            skipDuplicates: true
        })
        return { conversation, existingParticipantsIds, nonExistingParticipantsIds }
    })
    return result;
}
exports.createConversation = async (req, res, next) => {
    try {
        const { conversationType, conversationName, conversationParticipantsIds, targetUserId } = req.body;
        let conversationCreationResult;
        if (conversationType === ConversationType.DM) {
            conversationCreationResult = await createDm({ targetUserId, currentUserId: req.user.id });
        } else if (conversationType === ConversationType.GROUPCHAT || conversationType === ConversationType.CHANNEL) {
            conversationCreationResult = await createGroupOrChannel({
                conversationName,
                conversationType,
                currentUserId: req.user.id,
                conversationParticipantsIds: Array.isArray(conversationParticipantsIds) ? conversationParticipantsIds : []
            });
        } else {
            throw httpError(400, 'invalid conversationType');
        }
        // DM gives back { conversation }, group/channel gives back
        // { conversation, existingParticipantsIds, nonExistingParticipantsIds }.
        // the extra keys only exist for group creation, which is fine.
        return created(res, conversationCreationResult);
    } catch (error) {
        if (error.code === 'P2002' && error.meta?.target?.[0] === 'dmKey') {
            return next(httpError(409, 'this dm already exist'));
        }
        next(error);
    }
};
// Conversation list cursors carry both halves of the sort key because
// lastMessageAt is not unique: millisecond-precision timestamps collide
// routinely when several conversations are created together. Message pages
// keep plain integer cursors - they sort by id, which is unique.
const parseConversationCursor = (cursor) => {
    const [at, id] = cursor.split('_');
    return { at: new Date(Number(at)), id: Number(id) };
};
const encodeConversationCursor = (conversation) =>
    `${conversation.lastMessageAt.getTime()}_${conversation.id}`;

exports.getUsersConversations = async (req, res, next) => {
    try {
        // Same matchedData reason as getConversationMessages: Express 5's
        // req.query getter throws away toInt().
        const { before, after, limit } = matchedData(req);
        const pageSize = Math.min(limit || 30, 100);
        const userId = req.user.id;
        // Newest activity first, both within a page and across pages. `before`
        // still walks older and `after` newer, exactly like messages.
        const goingBack = after === undefined;
        const cursorValue = goingBack ? before : after;
        const cursor = cursorValue ? parseConversationCursor(cursorValue) : null;
        // The id tiebreak matters: comparing only lastMessageAt would skip or
        // repeat rows whenever two conversations share a timestamp.
        const cursorWhere = cursor && {
            OR: [
                { lastMessageAt: goingBack ? { lt: cursor.at } : { gt: cursor.at } },
                { lastMessageAt: cursor.at, id: goingBack ? { lt: cursor.id } : { gt: cursor.id } }
            ]
        };
        const rows = await prisma.conversation.findMany({
            where: {
                conversationParticipants: {
                    some: { userId, deletedAt: null }
                },
                ...cursorWhere,
                deletedAt: null

            },
            select: {
                id: true,
                name: true,
                conversationType: true,
                lastMessageAt: true,
                conversationParticipants: {
                    where: { deletedAt: null },
                    orderBy: { userId: 'asc' },
                    select: {
                        role: true,
                        user: {
                            select: {
                                id: true,
                                username: true,
                                displayName: true,
                                picture: true
                            }
                        }
                    }
                }
            },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            // Mirror of the messages endpoint because the display order is
            // descending. Scrolling back keeps the newest pageSize rows and
            // drops the extra at the END (oldest); scrolling forward takes the
            // last pageSize+1 (closest to the cursor) and drops the extra at
            // the FRONT (newest). The extra row is only there to learn hasMore.
            take: goingBack ? pageSize + 1 : -(pageSize + 1)
        })
        const hasMore = rows.length > pageSize;
        const page = hasMore
            ? (goingBack ? rows.slice(0, pageSize) : rows.slice(1))
            : rows;
        // Cursor is the edge to continue FROM: oldest in the page when going
        // back, newest when going forward. Null when there is no next page.
        const nextCursor = hasMore
            ? encodeConversationCursor(
                page[goingBack ? page.length - 1 : 0]
            )
            : null;
        const conversations = page.map((row) => {
            const { conversationParticipants, ...conversation } = row;
            return {
                ...conversation,
                participants: conversationParticipants.map(({ user, role }) => ({
                    ...user,
                    role
                }))
            };
        });
        return ok(res, { conversations, nextCursor, hasMore })
    } catch (error) {
        next(error)
    }
};

exports.deleteConversation = async (req, res, next) => {
    try {
        const conversationId = parseInt(req.params.conversationId);
        const result = await prisma.$transaction(async (tx) => {

            const conversation = await tx.conversation.findFirst({
                where: {
                    id: conversationId,
                }
            })
            if (!conversation || conversation.deletedAt) {
                throw httpError(404, "no such GroupChat or Channel")
            }
            if (conversation.conversationType === ConversationType.DM) {
                throw httpError(403, "You can not delete a DM")
            }
            const participant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId: req.user.id, conversationId }
                }
            })
            if (!participant || participant.deletedAt) {
                throw httpError(403, "you are not a participant of this conversation")
            }
            if (participant.role !== Role.OWNER) {
                throw httpError(403, "only the conversation owner can do this")
            }
            const deletedConversation = await tx.conversation.update({
                where: { id: conversationId },
                data: {
                    deletedAt: new Date(),
                    deletedById: req.user.id
                },
                omit: {
                    dmKey: true
                }
            })
            return { deletedConversation }
        });
        return ok(res, { conversation: result.deletedConversation })
    } catch (error) {
        next(error)
    }
};
exports.addConversationParticipant = async (req, res, next) => {
    try {
        const { conversationId, targetUserId } = req.params;
        const userId = req.user.id;
        const result = await prisma.$transaction(async (tx) => {
            const user = await tx.conversationParticipant.findUnique({
                where: { userId_conversationId: { userId, conversationId } }
            })
            if (!user || user.deletedAt) {
                throw httpError(404, "you are not a participant in this conversation");
            }
            if (user.role === Role.MEMBER) {
                throw httpError(403, "you cannot add other members to this conversation");
            }
            const existingConversation = await tx.conversation.findUnique({
                where: {
                    id: conversationId,
                }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such a conversation")
            }
            if (existingConversation.conversationType == ConversationType.DM) {
                throw httpError(403, "u can not add new participant to a dm")
            }
            const targetUser = await tx.user.findUnique({
                where: {
                    id: targetUserId,
                }
            });
            if (!targetUser || targetUser.deletedAt) {
                throw httpError(404, "no such a user")
            }
            const existingParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId: targetUserId, conversationId },
                }
            });

            if (existingParticipant) {
                if (!existingParticipant.deletedAt) {
                    throw httpError(409, "user is already a participant in this conversation");
                }
                const conversationParticipant = await tx.conversationParticipant.update({
                    where: {
                        userId_conversationId: { userId: targetUserId, conversationId }
                    },
                    data: { deletedAt: null, deletedById: null }
                })
                return { conversationParticipant }
            }
            const conversationParticipant = await tx.conversationParticipant.create({
                data: {
                    userId: targetUserId,
                    conversationId
                }
            })
            return { conversationParticipant }
        })
        return created(res, { conversationParticipant: result.conversationParticipant })
    } catch (error) {
        next(error)
    }
};
exports.deleteConversationParticipant = async (req, res, next) => {
    try {
        const { conversationId, targetUserId } = req.params;
        const userId = req.user.id;
        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findUnique({
                where: { id: conversationId }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such conversation");
            }
            const user = await tx.conversationParticipant.findUnique({
                where: { userId_conversationId: { userId, conversationId } }
            })
            if (!user || user.deletedAt) {
                throw httpError(403, "you are not a participant in this conversation");
            }
            if (user.role === Role.MEMBER && userId !== targetUserId) {
                throw httpError(403, "you cannot remove other members from this conversation");
            }
            if (existingConversation.conversationType === ConversationType.DM) {
                throw httpError(403, "cannot delete a participant from a DM");
            }
            const targetUser = await tx.conversationParticipant.findUnique({
                where: { userId_conversationId: { userId: targetUserId, conversationId } },

            });
            if (!targetUser || targetUser.deletedAt) {
                throw httpError(404, "this targetUser is not a participant in this conversation");
            }
            if (user.role === Role.ADMIN && targetUser.role === Role.OWNER) {
                throw httpError(403, "you cannot remove owner as admin in this conversation");
            }
            if (user.role === Role.ADMIN
                && targetUser.role === Role.ADMIN
                && userId !== targetUserId) {
                throw httpError(403, "only the owner can remove an admin");
            }

            const targetUserDelete = await tx.conversationParticipant.update({
                where: { userId_conversationId: { userId: targetUserId, conversationId } },
                data: {
                    deletedAt: new Date(),
                    deletedById: req.user.id
                }
            });

            return { targetUserDelete };
        });

        return ok(res, { conversationParticipant: result.targetUserDelete })
    } catch (error) {
        next(error);
    }
};
exports.createMessage = async (req, res, next) => {
    try {
        const { conversationId } = req.params;
        const { messageContent } = req.body;
        const userId = req.user.id;
        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findUnique({
                where: { id: conversationId }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such conversation");
            }
            const conversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId, conversationId },
                }
            })
            if (!conversationParticipant || conversationParticipant.deletedAt) {
                throw httpError(404, "you are not a participant in this conversation");
            }
            if (existingConversation.conversationType == ConversationType.CHANNEL && conversationParticipant.role == Role.MEMBER) {
                throw httpError(403, "you can not message in a channel as member")
            }
            const message = await tx.message.create({
                data: { userId, conversationId, content: messageContent },
                select: {
                    id: true,
                    content: true,
                    createdAt: true,
                    conversationId: true,
                    user: {
                        select: { id: true, username: true, displayName: true, picture: true }
                    }
                }
            });
            // Bump the list position in the same transaction, so a message can
            // never be committed without its conversation moving to the top.
            await tx.conversation.update({
                where: { id: conversationId },
                data: { lastMessageAt: message.createdAt }
            });
            return { message }
        })
        return created(res, { message: result.message })
    } catch (error) {
        next(error)
    }
}
exports.deleteMessage = async (req, res, next) => {
    try {
        const { conversationId } = req.params;
        const { messageIds } = req.body;
        const userId = req.user.id;
        // The client may repeat an id. Every array this route returns is
        // set-like, so dedupe up front or requestedIds disagrees with the rest.
        const requestedIds = [...new Set(messageIds)];

        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findFirst({
                where: { id: conversationId, deletedAt: null }
            });
            if (!existingConversation) {
                throw httpError(404, "no such conversation");
            }

            const requesterParticipant = await tx.conversationParticipant.findUnique({
                where: { userId_conversationId: { userId, conversationId } }
            });
            if (!requesterParticipant || requesterParticipant.deletedAt) {
                throw httpError(403, "you are not a participant in this conversation");
            }

            // fetch the target messages, with their author's role in THIS conversation
            const existingMessages = await tx.message.findMany({
                where: { id: { in: requestedIds }, conversationId, deletedAt: null },
                select: {
                    id: true,
                    userId: true,
                    user: {
                        select: {
                            conversationParticipants: {
                                where: { conversationId },
                                select: { role: true }
                            }
                        }
                    }
                }
            });

            const allowedIds = existingMessages
                .filter((msg) => {
                    const isOwnMessage = msg.userId === userId;
                    const authorRole = msg.user.conversationParticipants[0]?.role;

                    if (requesterParticipant.role === Role.OWNER) return true;
                    if (requesterParticipant.role === Role.ADMIN) return isOwnMessage || authorRole === Role.MEMBER;
                    return isOwnMessage; // MEMBER
                })
                .map((msg) => msg.id);

            if (allowedIds.length > 0) {
                await tx.message.updateMany({
                    where: { id: { in: allowedIds } },
                    data: { deletedAt: new Date(), deletedById: userId }
                });
            }

            const existingIds = existingMessages.map((m) => m.id);
            // Not found in THIS conversation: unknown id, already deleted, or
            // an id from another conversation. All three share one bucket on
            // purpose - the response must never confirm that a message exists
            // somewhere the caller cannot see.
            const missingIds = requestedIds.filter((id) => !existingIds.includes(id));
            // Exists here, but the requester's role cannot delete it.
            const forbiddenIds = existingIds.filter((id) => !allowedIds.includes(id));
            const asc = (a, b) => a - b;

            // Sorted for a stable contract: findMany has no orderBy, so raw
            // row order depends on the query plan and could change between runs.
            return {
                requestedIds: [...requestedIds].sort(asc),
                existingIds: [...existingIds].sort(asc),
                deletedIds: [...allowedIds].sort(asc),
                missingIds: missingIds.sort(asc),
                forbiddenIds: forbiddenIds.sort(asc),
            };
        });

        // No per-message 403: this is a batch endpoint, so "you may not delete
        // this one" arrives as 200 + forbiddenIds. A 403 here would have to
        // delete nothing at all, and one bad id would cancel the whole batch.
        return ok(res, result);
    } catch (error) {
        next(error);
    }
};
exports.getConversationMessages = async (req, res, next) => {
    try {
        // Express 5 exposes req.query as a getter that re-parses on every
        // read, so express-validator's toInt() can never write back there
        // (body and params are plain objects; query is not). matchedData reads
        // the sanitized values from express-validator's own context instead.
        const { conversationId, before, after, limit } = matchedData(req);
        const pageSize = Math.min(limit || 30, 100);
        const userId = req.user.id;
        // Scrolling towards OLDER messages: the first page (no cursor) and a
        // `before` cursor. Only `after` moves towards newer messages.
        const goingBack = after === undefined;
        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findUnique({
                where: { id: conversationId }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such conversation");
            }
            const conversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId, conversationId },
                }
            })
            if (!conversationParticipant || conversationParticipant.deletedAt) {
                throw httpError(403, "you are not a participant in this conversation");
            }
            // NOTE: deliberately `id: { lt/gt }` instead of Prisma's
            // `cursor: { id } + skip: 1`. That skip is an OFFSET on the
            // filtered rows, not "skip the cursor row": if the cursor message
            // was soft-deleted between pages, Prisma also drops the NEXT
            // visible message (verified against the test DB). lt/gt only
            // compare ids, so a deleted cursor still yields a correct page.
            const rows = await tx.message.findMany({
                where: {
                    conversationId,
                    ...(before && { id: { lt: before } }),
                    ...(after && { id: { gt: after } }),
                    deletedAt: null
                },
                select: {
                    id: true,
                    content: true,
                    createdAt: true,
                    user: {
                        select: { id: true, username: true, displayName: true, picture: true }
                    }
                },
                // Ascending in BOTH directions. A negative take asks Postgres
                // for the last N rows while keeping that ascending order, so
                // the first page and `before` need no reverse() and no offset
                // math. limit+1 fetches one extra row purely to learn whether
                // another page exists.
                orderBy: { id: 'asc' },
                take: goingBack ? -(pageSize + 1) : pageSize + 1,
            })
            return { rows };
        });
        // The extra row is the one FURTHEST from the direction of travel:
        // oldest when scrolling back, newest when scrolling forward.
        const hasMore = result.rows.length > pageSize;
        const messages = hasMore
            ? (goingBack ? result.rows.slice(1) : result.rows.slice(0, pageSize))
            : result.rows;
        // Cursor is the edge the client continues FROM, and only exists when
        // there is actually another page - so no wasted empty request.
        const nextCursor = hasMore
            ? messages[goingBack ? 0 : messages.length - 1].id
            : null;
        return ok(res, {
            messages, nextCursor, hasMore
        });
    } catch (error) {
        next(error);
    }
};
exports.demoteConversationParticipant = async (req, res, next) => {
    try {
        const { conversationId, targetUserId } = req.params;
        const userId = req.user.id
        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findUnique({
                where: { id: conversationId }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such conversation");
            }
            const targetUserConversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId: targetUserId, conversationId }
                }
            })
            if (!targetUserConversationParticipant || targetUserConversationParticipant.deletedAt) {
                throw httpError(404, "this user dosent exist in this conversation");
            }
            if (targetUserConversationParticipant.role === Role.MEMBER) {
                throw httpError(409, "this user can not be demoted further");
            }
            const jwtUserConversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId, conversationId }
                }
            })
            if (!jwtUserConversationParticipant
                || jwtUserConversationParticipant.deletedAt
                || jwtUserConversationParticipant.role === Role.MEMBER) {
                throw httpError(403, "you are not a admin/owner in this conversation");
            }
            if (targetUserConversationParticipant.role === Role.OWNER) {
                throw httpError(403, "the owner cannot be demoted");
            }
            if (jwtUserConversationParticipant.role === Role.ADMIN
                && targetUserConversationParticipant.role === Role.ADMIN) {
                throw httpError(403, "only the owner can demote an admin");
            }
            const targetUserDemotion = await tx.conversationParticipant.update({
                where: { userId_conversationId: { userId: targetUserId, conversationId } },
                data: {
                    role: Role.MEMBER
                },
                select: {
                    id: true,
                    userId: true,
                    conversationId: true,
                    role: true
                }
            })
            return { targetUserDemotion };
        });
        return ok(res, { conversationParticipant: result.targetUserDemotion })
    } catch (error) {
        next(error)
    }
}
exports.promoteConversationParticipant = async (req, res, next) => {
    try {
        const { conversationId, targetUserId } = req.params;
        const userId = req.user.id
        const result = await prisma.$transaction(async (tx) => {
            const existingConversation = await tx.conversation.findUnique({
                where: { id: conversationId }
            });
            if (!existingConversation || existingConversation.deletedAt) {
                throw httpError(404, "no such conversation");
            }
            const targetUserConversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId: targetUserId, conversationId }
                }
            })
            if (!targetUserConversationParticipant || targetUserConversationParticipant.deletedAt) {
                throw httpError(404, "this user dosent exist in this conversation");
            }
            if (targetUserConversationParticipant.role !== Role.MEMBER) {
                throw httpError(409, "this user can not be promoted further");
            }
            const jwtUserConversationParticipant = await tx.conversationParticipant.findUnique({
                where: {
                    userId_conversationId: { userId, conversationId }
                }
            })
            if (!jwtUserConversationParticipant
                || jwtUserConversationParticipant.deletedAt
                || jwtUserConversationParticipant.role === Role.MEMBER) {
                throw httpError(403, "you are not a admin/owner in this conversation");
            }
            const targetUserPromotion = await tx.conversationParticipant.update({
                where: { userId_conversationId: { userId: targetUserId, conversationId } },
                data: {
                    role: Role.ADMIN
                },
                select: {
                    id: true,
                    userId: true,
                    conversationId: true,
                    role: true
                }
            })
            return { targetUserPromotion };
        });
        return ok(res, { conversationParticipant: result.targetUserPromotion })
    } catch (error) {
        next(error)
    }
}
exports.messagesRead = async (req, res, next) => {
    try {
        // Range endpoint, not keyset pagination: no hasMore/nextCursor here.
        // matchedData because req.query is a getter under Express 5.
        const { conversationId, from, to } = matchedData(req);
        const userId = req.user.id
        const result = await prisma.$transaction(async (tx) => {
            const existingConversationParticipant = await tx.conversationParticipant.findUnique({
                where: { userId_conversationId: { userId, conversationId } }
            });
            if (!existingConversationParticipant || existingConversationParticipant.deletedAt) {
                throw httpError(404, "no such conversationparticipant");
            }
            const existingMessages = await tx.message.findMany({
                where: {
                    id: {
                        gte: from,
                        lte: to
                    },
                    conversationId,
                    deletedAt: null, deletedById: null
                },
                select: { id: true, userId: true }
            })
            const messagesReadBefore = await tx.messageRead.findMany({
                where: {
                    messageId: {
                        gte: from,
                        lte: to
                    },
                    userId,
                },
                select: { id: true, messageId: true, userId: true }
            })
            const messagesReadBeforeMessageIds = new Set(messagesReadBefore.map(obj => obj.messageId));
            const messagesNotReadYet = existingMessages.filter(obj => !messagesReadBeforeMessageIds.has(obj.id));
            await tx.messageRead.createMany({
                data: messagesNotReadYet
                    .filter(obj => obj.userId !== userId)
                    .map(obj => ({
                        messageId: obj.id,
                        userId
                    }))
            })
            const messagesReadNow = await tx.messageRead.findMany({
                where: {
                    messageId: { in: messagesNotReadYet.map((obj) => obj.id) },
                    userId,
                },
                select: { id: true, messageId: true, userId: true }
            })
            return { existingMessages, messagesReadBefore, messagesReadNow };
        });
        return created(res, {
            userId,
            readMessageIds: result.messagesReadNow.map((msgObj) => msgObj.messageId)
        })
    } catch (error) {
        next(error)
    }
}
