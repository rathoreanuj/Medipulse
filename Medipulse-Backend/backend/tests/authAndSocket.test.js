import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { EventEmitter } from 'node:events';
import registerSocketHandlers from '../socket/registerSocketHandlers.js';
import authAdmin from '../middleware/authAdmin.js';
import authUser from '../middleware/authUser.js';
import authUserOrDoctor from '../middleware/authUserOrDoctor.js';

const makeMockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (payload) => {
        res.body = payload;
        return res;
    };
    return res;
};

test('authUser returns 401 when token missing', async () => {
    process.env.JWT_SECRET = 'test-secret';
    const res = makeMockRes();
    let nextCalled = false;
    await authUser({ headers: {}, body: {} }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body?.success, false);
});

test('authAdmin validates structured admin JWT role claim and rejects legacy/forged tokens', async () => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.ADMIN_EMAIL = 'admin@medipulse.test';

    const validToken = jwt.sign({ role: 'admin', email: 'admin@medipulse.test' }, 'test-secret');
    const resOk = makeMockRes();
    let nextOk = false;
    await authAdmin({ headers: { atoken: validToken } }, resOk, () => { nextOk = true; });
    assert.equal(nextOk, true);

    const forgedToken = jwt.sign({ role: 'user', email: 'admin@medipulse.test' }, 'test-secret');
    const resBad = makeMockRes();
    let nextBad = false;
    await authAdmin({ headers: { atoken: forgedToken } }, resBad, () => { nextBad = true; });
    assert.equal(nextBad, false);
    assert.equal(resBad.statusCode, 403);
});

test('authUserOrDoctor accepts both patient token and doctor dtoken', () => {
    process.env.JWT_SECRET = 'test-secret';
    const uToken = jwt.sign({ id: 'u1' }, 'test-secret');
    const reqU = { headers: { token: uToken }, body: {} };
    const resU = makeMockRes();
    let calledU = false;
    authUserOrDoctor(reqU, resU, () => { calledU = true; });
    assert.equal(calledU, true);
    assert.deepEqual(reqU.auth, { id: 'u1', role: 'user' });

    const dToken = jwt.sign({ id: 'd1' }, 'test-secret');
    const reqD = { headers: { dtoken: dToken }, body: {} };
    const resD = makeMockRes();
    let calledD = false;
    authUserOrDoctor(reqD, resD, () => { calledD = true; });
    assert.equal(calledD, true);
    assert.deepEqual(reqD.auth, { id: 'd1', role: 'doctor' });
});

test('socket signaling blocks unauthorized video-offer and mismatched videoRoomId', () => {
    const io = new EventEmitter();
    const emittedToRoom = [];
    io.to = (room) => ({
        emit: (event, payload) => emittedToRoom.push({ room, event, payload }),
    });

    registerSocketHandlers(io);

    const socket = new EventEmitter();
    socket.data = {};
    const errors = [];
    const dispatchClientEvent = EventEmitter.prototype.emit.bind(socket);
    socket.emit = (event, msg) => {
        if (event === 'video-error') errors.push(msg);
    };
    socket.to = (room) => ({
        emit: (event, payload) => emittedToRoom.push({ room, event, payload }),
    });

    EventEmitter.prototype.emit.call(io, 'connection', socket);

    // Unjoined socket cannot send video-offer
    dispatchClientEvent('video-offer', { videoRoomId: 'room-1', sdp: 'fake' });
    assert.equal(emittedToRoom.length, 0);
    assert.equal(errors.length, 1);

    // Even when joined to room-1, cannot target room-2
    socket.data.videoRoomId = 'room-1';
    dispatchClientEvent('end-call', { videoRoomId: 'room-2' });
    assert.equal(emittedToRoom.length, 0);
    assert.equal(errors.length, 2);

    // Allowed when targeting its own authenticated room-1
    dispatchClientEvent('end-call', { videoRoomId: 'room-1' });
    assert.equal(emittedToRoom.length, 1);
    assert.equal(emittedToRoom[0].room, 'room-1');
    assert.equal(emittedToRoom[0].event, 'call-ended');
    assert.equal(errors.length, 2);
});
