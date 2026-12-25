import test from 'node:test';
import assert from 'node:assert/strict';
import {
    callGeminiWithRetry,
    extractJson,
    scrubPii,
    getCircuitBreakerState,
    resetCircuitBreaker,
    CB_FAILURE_THRESHOLD,
} from '../services/geminiService.js';

const makeMockClient = (handler) => ({
    getGenerativeModel: () => ({
        generateContent: handler,
    }),
});

test('extractJson parses valid JSON wrapped in markdown fences', () => {
    const raw = '```json\n{"speciality":"Cardiologist","urgency":"high"}\n```';
    assert.deepEqual(extractJson(raw), { speciality: 'Cardiologist', urgency: 'high' });
});

test('extractJson returns null for truncated JSON', () => {
    const raw = '{"speciality":"Cardiologist","urgency":"high","suggestion":"Please see a';
    assert.equal(extractJson(raw), null);
});

test('scrubPii redacts emails and phone numbers', () => {
    const out = scrubPii('Contact john.doe@example.com or +91 98765 43210 about fever.');
    assert.equal(out.includes('john.doe@example.com'), false);
    assert.equal(out.includes('98765'), false);
    assert.equal(out.includes('[REDACTED_EMAIL]'), true);
    assert.equal(out.includes('[REDACTED_PHONE]'), true);
});

test('callGeminiWithRetry retries transient 429 errors and succeeds', async () => {
    resetCircuitBreaker();
    let calls = 0;
    const client = makeMockClient(async () => {
        calls += 1;
        if (calls < 3) {
            const err = new Error('429 Too Many Requests');
            err.status = 429;
            throw err;
        }
        return { response: { text: () => '{"ok":true}' } };
    });

    const result = await callGeminiWithRetry(client, 'test', { baseDelayMs: 5, maxRetries: 5 });
    assert.equal(calls, 3);
    assert.equal(result.attempts, 3);
    assert.equal(typeof result.roundTripMs, 'number');
    assert.equal(getCircuitBreakerState().state, 'CLOSED');
});

test('callGeminiWithRetry fails fast on permanent 400 error', async () => {
    resetCircuitBreaker();
    let calls = 0;
    const client = makeMockClient(async () => {
        calls += 1;
        const err = new Error('API key invalid');
        err.status = 400;
        throw err;
    });

    await assert.rejects(
        () => callGeminiWithRetry(client, 'test', { baseDelayMs: 5, maxRetries: 5 }),
        /API key invalid/
    );
    assert.equal(calls, 1);
    assert.equal(getCircuitBreakerState().state, 'CLOSED');
});

test('circuit breaker opens after repeated transient failures and fails fast', async () => {
    resetCircuitBreaker();
    let calls = 0;
    const client = makeMockClient(async () => {
        calls += 1;
        const err = new Error('503 Service Unavailable');
        err.status = 503;
        throw err;
    });

    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
        await assert.rejects(
            () => callGeminiWithRetry(client, 'test', { baseDelayMs: 1, maxRetries: 0 }),
            /503 Service Unavailable/
        );
    }

    assert.equal(getCircuitBreakerState().state, 'OPEN');
    const callsBeforeOpen = calls;

    await assert.rejects(
        () => callGeminiWithRetry(client, 'test', { baseDelayMs: 1, maxRetries: 0 }),
        /circuit breaker is OPEN/i
    );
    assert.equal(calls, callsBeforeOpen);
    resetCircuitBreaker();
});
