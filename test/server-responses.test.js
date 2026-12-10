import assert from 'node:assert/strict';
import test from 'node:test';
import { init } from '../src/server.js';

function fixture({ readObjects } = {}) {
    const handlers = new Map();
    const requests = [];
    const sent = [];
    const emails = [];
    const socket = { id: 'socket' };
    const clientSockets = new Map();
    const deletedSockets = [];
    const server = {
        async send(data) {
            sent.push(data);
            if (data.execute === 'socket.session.invalidate') {
                for (const [id, connection] of [...clientSockets]) {
                    if (data.userId && connection.userId !== data.userId) continue;
                    if (id === data.preserveSocketId) {
                        if (data.clearPreservedSocket) connection.userId = connection.expires = null;
                    } else if (connection.userId) {
                        deletedSockets.push(id);
                        clientSockets.delete(id);
                    }
                }
            }
            return data;
        },
        on(name, handler) { handlers.set(name, handler); },
        emit(name, data) { emails.push({ name, data }); return true; },
        socket: {
            get(id) { return id === 'socket' ? socket : clientSockets.get(id); },
            clients: { get() { return clientSockets; } },
            delete(id) { deletedSockets.push(id); clientSockets.delete(id); }
        },
        authenticate: { execute: async (payload, token, authenticatedSocket) => {
            assert.equal(token, 'recovery-secret');
            if (payload.userId === 'sender') payload.userId = 'record';
            else delete payload.userId;
            if (authenticatedSocket && payload.userId) {
                authenticatedSocket.userId = payload.userId;
                authenticatedSocket.expires = Date.now() + 60000;
            }
            return payload;
        } },
        kms: { security: { generateApiKey: () => ({ apiKey: 'session-token', hashedKey: 'session-hash' }) } },
        db: {
            async execute(request) {
                requests.push(request);
                const object = request.execute === 'db.object.create' && request.array === 'users'
                    ? [{ uuid: 'record', _id: 'record' }]
                    : readObjects
                    ? readObjects(request)
                    : request.execute === 'db.object.read' && !request.filter?.query?.email && request.filter?.query?.$or && !request.filter?.query?.type
                        ? []
                    : [{ _id: 'record', uuid: 'identity-key-record', userId: 'record', key: 'record', type: 'user', password: 'credential-secret', recoveryId: 'recovery-secret' }];
                return { ...request, success: true, storage: 'dev', database: 'app', object };
            }
        }
    };
    init(server);
    for (const name of ['signUp', 'signIn', 'signOut', 'userStatus', 'checkSession',
        'inviteUser', 'acceptInvite', 'forgotPassword', 'resetPassword']) {
        handlers.set(name, payload => server[name].execute(payload));
    }
    return { handlers, requests, sent, socket, emails, clientSockets, deletedSockets };
}

function request(method) {
    return {
        method, organizationId: 'org', host: 'host.test', userId: 'sender',
        socketId: 'socket', clientId: 'client', uuid: 'original-request', frameId: 'frame',
        broadcast: true, subscriptionKeys: ['keys'], response: true,
        socket: {},
        email: 'user@example.test', password: 'new-password', token: 'recovery-secret',
        from: 'support@example.test', origin: 'https://host.test', path: '/auth/', hostname: 'host.test',
        filter: { query: { email: 'user@example.test', password: 'password' } }
    };
}

for (const method of ['signIn', 'forgotPassword', 'resetPassword']) {
    test(`${method} keeps credential CRUD private and correlates only its final response`, async () => {
        const f = fixture();
        await f.handlers.get(method)(request(method));
        assert.equal(f.requests.length, method === 'signIn' ? 3 : 1);
        const query = f.requests[0];
        assert.equal(query.organizationId, 'org');
        assert.equal(query.host, 'host.test');
        assert.equal(query.userId, 'sender');
        assert.deepEqual(query.socket, {});
        for (const field of ['socketId', 'clientId', 'uuid', 'broadcast', 'subscriptionKeys', 'response']) {
            assert.equal(field in query, false, `${field} must not route a credential result`);
        }
        const correlated = f.sent.filter(data => data.uuid === 'original-request');
        assert.equal(correlated.length, 1);
        assert.equal(correlated[0].execute, method);
        assert.equal(correlated[0].success, true);
        assert.equal(correlated[0].socketId, 'socket');
        assert.equal(correlated[0].clientId, 'client');
        assert.equal(correlated[0].object, undefined);
        if (method === 'signIn') {
            assert.equal(f.socket.userId, 'record');
            const update = f.requests.find(request => request.execute === 'db.object.update');
            assert.equal(update.filter.query.$or[0].userId, 'record');
            assert.equal('uuid' in update.object, false);
            assert.equal(update.object.$update.$set['clients.client.session'].token, 'session-hash');
            assert.equal(update.object.$update.$set.userId, 'record');
            assert.equal(Date.parse(update.object.$update.$set['clients.client.session'].expires), f.socket.expires);
            assert.equal(f.sent.find(data => data.uuid === 'original-request').token, 'session-token');
        }
        if (method === 'forgotPassword') assert.equal(f.emails[0].name, 'postmark');
    });
}

test('signup credentials and profile writes retain trusted scope without nested routing overrides', async () => {
    const f = fixture();
    const data = request('signUp');
    data.user = { array: 'users', clientId: 'forged-client', uuid: data.uuid, broadcast: true, userId: 'forged-user', object: { email: data.email, password: data.password } };
    data.userKey = { array: 'keys', socketId: 'forged-socket', uuid: data.uuid, broadcast: true, userId: 'forged-user', object: { password: data.password } };
    await f.handlers.get('signUp')(data);
    assert.equal(f.requests.length, 3);
    for (const query of f.requests) {
        assert.equal(query.organizationId, 'org');
        assert.equal(query.host, 'host.test');
        assert.equal(query.userId, 'sender');
        for (const field of ['clientId', 'socketId', 'uuid', 'broadcast']) assert.equal(field in query, false);
    }
    assert.equal(f.requests[1].object.password, undefined);
    assert.equal(f.requests[2].object.key, 'record');
    assert.equal(f.requests[2].object.type, 'user');
    assert.equal(f.requests[2].object.userId, 'record');
    const replies = f.sent.filter(data => data.uuid === 'original-request');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].success, true);
});

test('signOut removes only the authenticated client session from the user key', async () => {
    const f = fixture();
    f.socket.userId = 'record';
    const otherConnection = { id: 'other-socket', clientId: 'client', userId: 'record', expires: Date.now() + 60000 };
    f.clientSockets.set(otherConnection.id, otherConnection);
    await f.handlers.get('signOut')(request('signOut'));
    const update = f.requests.find(entry => entry.execute === 'db.object.update');
    assert.deepEqual(update.object.$update.$unset, { 'clients.client.session': true });
    assert.equal(f.socket.userId, null);
    assert.deepEqual(f.deletedSockets, ['other-socket']);
    assert.equal(f.sent.find(entry => entry.execute === 'signOut').success, true);
});

test('successful legacy password identity sign-in upgrades its type and stores only a client session hash', async () => {
    const f = fixture({ readObjects: () => [{ uuid: 'identity-key-record', key: 'profile', type: 'password' }] });
    await f.handlers.get('signIn')(request('signIn'));
    const update = f.requests.find(entry => entry.execute === 'db.object.update');
    assert.equal(update.object.$update.$set.type, 'user');
    assert.equal(update.object.$update.$set['clients.client.session'].token, 'session-hash');
    assert.equal(f.sent.find(entry => entry.execute === 'signIn').token, 'session-token');
});

test('sign-in replacement retires other authenticated sockets for the same client', async () => {
    const f = fixture();
    const previousSocket = { id: 'previous-socket', clientId: 'client', userId: 'record', expires: Date.now() + 60000 };
    f.clientSockets.set(previousSocket.id, previousSocket);
    await f.handlers.get('signIn')(request('signIn'));
    assert.deepEqual(f.deletedSockets, ['previous-socket']);
    assert.equal(f.clientSockets.has(previousSocket.id), false);
    assert.equal(f.socket.userId, 'record');
});

for (const [name, emailResult, expectedMessage, expectedReason] of [
    ['unknown email', [], 'Email not found', 'email_not_found'],
    ['wrong password', [{ uuid: 'record', key: 'user', recoveryId: 'recovery-secret' }], 'Password incorrect', 'password_mismatch']
]) {
    test(`sign-in reports ${name} without logging credentials`, async () => {
        const f = fixture({
            readObjects(request) {
                return request.filter?.query?.password ? [] : emailResult;
            }
        });
        const warnings = [];
        const infos = [];
        const originalWarn = console.warn;
        const originalInfo = console.info;
        console.warn = (...args) => warnings.push(args);
        console.info = (...args) => infos.push(args);
        try {
            await f.handlers.get('signIn')(request('signIn'));
        } finally {
            console.warn = originalWarn;
            console.info = originalInfo;
        }

        const response = f.sent.find(data => data.uuid === 'original-request');
        assert.equal(response.message, expectedMessage);
        assert.equal(response.success, false);
        assert.equal(response.storage, 'dev');
        assert.equal(response.database, 'app');
        assert.equal(f.requests.length, 2);
        assert.deepEqual(f.requests[1].filter.query, { email: 'user@example.test' });
        assert.equal(f.requests[1].filter.limit, 1);
        assert.equal(f.requests[1].storage, 'dev');
        assert.equal(f.requests[1].database, 'app');
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1].reason, expectedReason);
        assert.equal(JSON.stringify(warnings).includes('new-password'), false);
        assert.equal(JSON.stringify(warnings).includes('"password"'), false);
        assert.equal(JSON.stringify(warnings).includes('user@example.test'), false);
        const diagnosticLog = JSON.stringify(infos);
        assert.doesNotMatch(diagnosticLog, /sign-in incoming request/);
        assert.doesNotMatch(diagnosticLog, /sign-in response/);
        assert.doesNotMatch(diagnosticLog, /sign-in database request/);
        assert.doesNotMatch(diagnosticLog, /sign-in database response/);
        assert.match(diagnosticLog, /sign-in email lookup response/);
        assert.match(diagnosticLog, /user@example\.test/);
        assert.match(diagnosticLog, /"storage":"dev"/);
        assert.match(diagnosticLog, /"database":"app"/);
        assert.equal(diagnosticLog.includes('new-password'), false);
        assert.equal(diagnosticLog.includes('"password":"password"'), false);
        assert.equal(diagnosticLog.includes('recovery-secret'), false);
    });
}
