import { GoogleGenerativeAI } from '@google/generative-ai';
import logger from '../utils/logger.js';

const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_OUTPUT_TOKENS = 2048;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 8000;

// In-memory circuit breaker (CLOSED -> OPEN -> HALF_OPEN)
const CB_FAILURE_THRESHOLD = 5;
const CB_OPEN_DURATION_MS = 60 * 1000;

let circuitState = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
let consecutiveFailures = 0;
let circuitOpenedAt = 0;

const getCircuitBreakerState = () => ({
    state: circuitState,
    consecutiveFailures,
    circuitOpenedAt,
});

const resetCircuitBreaker = () => {
    circuitState = 'CLOSED';
    consecutiveFailures = 0;
    circuitOpenedAt = 0;
};

const canAttemptCircuit = () => {
    if (circuitState === 'CLOSED') return true;
    if (circuitState === 'OPEN') {
        if (Date.now() - circuitOpenedAt >= CB_OPEN_DURATION_MS) {
            circuitState = 'HALF_OPEN';
            return true;
        }
        return false;
    }
    return true; // HALF_OPEN allows probe
};

const recordCircuitSuccess = () => {
    consecutiveFailures = 0;
    circuitState = 'CLOSED';
    circuitOpenedAt = 0;
};

const recordCircuitFailure = () => {
    consecutiveFailures += 1;
    if (circuitState === 'HALF_OPEN' || consecutiveFailures >= CB_FAILURE_THRESHOLD) {
        circuitState = 'OPEN';
        circuitOpenedAt = Date.now();
    }
};

/**
 * Strips common direct PII patterns (emails, phone numbers) before sending text to external LLMs.
 */
const scrubPii = (text) => {
    if (!text) return '';
    return String(text)
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
        .replace(/(\+?\d[\d\s\-()]{8,}\d)/g, '[REDACTED_PHONE]');
};

let cachedGenAI = null;
let cachedApiKey = null;

const getGenAI = () => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) return null;
    if (!cachedGenAI || cachedApiKey !== apiKey) {
        cachedGenAI = new GoogleGenerativeAI(apiKey);
        cachedApiKey = apiKey;
    }
    return cachedGenAI;
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableError = (error) => {
    const status = error?.status ?? error?.response?.status;
    if (status === 429 || (status >= 500 && status < 600)) return true;

    const message = String(error?.message || '').toLowerCase();
    return (
        message.includes('429') ||
        message.includes('500') ||
        message.includes('502') ||
        message.includes('503') ||
        message.includes('504') ||
        message.includes('rate limit') ||
        message.includes('resource exhausted') ||
        message.includes('overloaded') ||
        message.includes('unavailable') ||
        message.includes('timeout') ||
        message.includes('timed out') ||
        message.includes('econnreset') ||
        message.includes('etimedout') ||
        message.includes('fetch failed') ||
        message.includes('network')
    );
};

const extractJson = (rawText) => {
    if (!rawText) return null;

    const cleaned = rawText.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;

    const jsonSlice = cleaned.slice(firstBrace, lastBrace + 1);
    try {
        return JSON.parse(jsonSlice);
    } catch {
        return null;
    }
};

const callGeminiWithRetry = async (client, prompt, options = {}) => {
    const {
        modelName = GEMINI_MODEL,
        temperature = 0.3,
        maxOutputTokens = MAX_OUTPUT_TOKENS,
        responseMimeType = 'application/json',
        maxRetries = MAX_RETRIES,
        timeoutMs = REQUEST_TIMEOUT_MS,
        baseDelayMs = BASE_RETRY_DELAY_MS,
    } = options;

    if (!canAttemptCircuit()) {
        const err = new Error('Gemini circuit breaker is OPEN — failing fast to fallback');
        err.code = 'CIRCUIT_OPEN';
        err.attempts = 0;
        err.roundTripMs = 0;
        throw err;
    }

    const model = client.getGenerativeModel({ model: modelName });
    const startTime = performance.now();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const completion = await model.generateContent(
                {
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    generationConfig: {
                        temperature,
                        maxOutputTokens,
                        responseMimeType,
                    },
                },
                { timeout: timeoutMs }
            );

            recordCircuitSuccess();

            return {
                completion,
                attempts: attempt + 1,
                roundTripMs: Math.round(performance.now() - startTime),
            };
        } catch (error) {
            const shouldRetry = attempt < maxRetries && isRetryableError(error);
            if (!shouldRetry) {
                if (isRetryableError(error) || error?.code === 'CIRCUIT_OPEN') {
                    recordCircuitFailure();
                }
                error.attempts = attempt + 1;
                error.roundTripMs = Math.round(performance.now() - startTime);
                throw error;
            }

            const jitter = Math.floor(Math.random() * 250);
            const backoffMs = baseDelayMs * Math.pow(2, attempt) + jitter;
            logger.warn('Gemini call failed, retrying with exponential backoff', {
                modelName,
                attempt: attempt + 1,
                maxRetries,
                nextRetryInMs: backoffMs,
                error: error?.message,
            });
            await delay(backoffMs);
        }
    }
};

export {
    GEMINI_MODEL,
    MAX_OUTPUT_TOKENS,
    MAX_RETRIES,
    REQUEST_TIMEOUT_MS,
    CB_FAILURE_THRESHOLD,
    getGenAI,
    callGeminiWithRetry,
    extractJson,
    scrubPii,
    getCircuitBreakerState,
    resetCircuitBreaker,
};
