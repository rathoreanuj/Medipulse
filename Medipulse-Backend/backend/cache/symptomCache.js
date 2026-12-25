import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';
import symptomCacheModel from '../models/symptomCacheModel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CACHE_FILE_PATH = path.join(__dirname, 'symptomCache.json');

const STOPWORDS = new Set([
    'i', 'me', 'my', 'myself', 'we', 'our', 'you', 'your', 'he', 'she', 'it',
    'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
    'do', 'does', 'did', 'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on',
    'at', 'to', 'for', 'of', 'with', 'from', 'by', 'about', 'as', 'into', 'after',
    'before', 'since', 'that', 'this', 'these', 'those', 'very', 'really', 'just',
    'some', 'feel', 'feeling', 'having', 'got', 'get', 'experiencing',
]);

const normalizePrompt = (text) =>
    String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Extracts normalized, deduplicated symptom keywords from free text.
 */
const extractKeywords = (text) => {
    const tokens = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((token) => token.length > 0 && !STOPWORDS.has(token));

    return [...new Set(tokens)];
};

const docsById = new Map();
const invertedIndex = new Map();

const getIndexedTokensForDoc = (doc) => {
    const fromPrompt = extractKeywords(doc.prompt);
    const fromKeywords = extractKeywords((doc.keywords || []).join(' '));
    const fromResultKeywords = extractKeywords((doc.result?.keywords || []).join(' '));
    return new Set([...fromPrompt, ...fromKeywords, ...fromResultKeywords]);
};

const indexDocument = (doc) => {
    const docTokens = getIndexedTokensForDoc(doc);
    docsById.set(doc.id, { ...doc, _tokens: docTokens });

    for (const token of docTokens) {
        if (!invertedIndex.has(token)) {
            invertedIndex.set(token, new Set());
        }
        invertedIndex.get(token).add(doc.id);
    }
};

const loadCacheFromDisk = () => {
    try {
        if (!fs.existsSync(CACHE_FILE_PATH)) return;
        const raw = fs.readFileSync(CACHE_FILE_PATH, 'utf-8');
        const entries = JSON.parse(raw);
        if (!Array.isArray(entries)) return;

        for (const doc of entries) {
            if (doc?.id && doc?.prompt && doc?.result) {
                indexDocument(doc);
            }
        }
        logger.info('Symptom cache loaded', { entries: docsById.size, indexedTerms: invertedIndex.size });
    } catch (error) {
        logger.warn('Failed to load symptom cache file', { error: error?.message });
    }
};

const persistCacheToDisk = () => {
    try {
        const serializable = Array.from(docsById.values()).map(({ _tokens, ...doc }) => doc);
        fs.mkdirSync(path.dirname(CACHE_FILE_PATH), { recursive: true });
        fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify(serializable, null, 2), 'utf-8');
    } catch (error) {
        logger.warn('Failed to persist symptom cache file', { error: error?.message });
    }
};

const persistDocToMongo = (doc) => {
    if (mongoose.connection.readyState !== 1) return;
    symptomCacheModel
        .updateOne(
            { cacheId: doc.id },
            {
                $setOnInsert: {
                    cacheId: doc.id,
                    prompt: doc.prompt,
                    keywords: doc.keywords,
                    result: doc.result,
                    createdAt: doc.createdAt,
                },
            },
            { upsert: true }
        )
        .catch((error) => {
            logger.warn('Failed to sync symptom cache entry to MongoDB', { error: error?.message });
        });
};

/**
 * Loads shared cache entries from MongoDB into memory so instances stay consistent
 * across restarts (survives ephemeral container filesystems).
 */
const syncCacheFromMongo = async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
        const docs = await symptomCacheModel.find({}).lean();
        let added = 0;
        for (const row of docs) {
            if (row?.cacheId && row?.prompt && row?.result && !docsById.has(row.cacheId)) {
                indexDocument({
                    id: row.cacheId,
                    prompt: row.prompt,
                    keywords: row.keywords || [],
                    result: row.result,
                    createdAt: row.createdAt,
                });
                added += 1;
            }
        }
        // Seed any local entries missing in MongoDB
        for (const doc of docsById.values()) {
            persistDocToMongo(doc);
        }
        logger.info('Symptom cache synced with MongoDB', { mongoEntries: docs.length, loadedNew: added });
    } catch (error) {
        logger.warn('Symptom cache MongoDB sync failed', { error: error?.message });
    }
};

// Initialize in-memory cache and inverted index on startup
loadCacheFromDisk();

/**
 * More-Like-This (MLT) lookup against the inverted index.
 * Matches only when ALL extracted user symptom keywords exist in a cached doc.
 */
const findMoreLikeThis = (symptoms) => {
    const normalizedInput = normalizePrompt(symptoms);
    if (!normalizedInput) return null;

    // Fast exact-prompt check
    for (const doc of docsById.values()) {
        if (normalizePrompt(doc.prompt) === normalizedInput) {
            return { doc, score: 1, matchedKeywords: [...doc._tokens] };
        }
    }

    const queryKeywords = extractKeywords(symptoms);
    if (queryKeywords.length === 0) return null;

    // Intersect inverted-index posting lists: every query keyword must be present
    let candidateIds = null;
    for (const keyword of queryKeywords) {
        const postingList = invertedIndex.get(keyword);
        if (!postingList || postingList.size === 0) {
            return null;
        }
        if (candidateIds === null) {
            candidateIds = new Set(postingList);
        } else {
            for (const id of candidateIds) {
                if (!postingList.has(id)) {
                    candidateIds.delete(id);
                }
            }
        }
        if (candidateIds.size === 0) {
            return null;
        }
    }

    // Rank matching docs by Jaccard similarity (MLT overlap)
    let bestMatch = null;
    let bestScore = -1;
    const querySet = new Set(queryKeywords);

    for (const id of candidateIds) {
        const doc = docsById.get(id);
        if (!doc) continue;

        const unionSize = new Set([...querySet, ...doc._tokens]).size;
        const score = unionSize > 0 ? querySet.size / unionSize : 0;

        if (score > bestScore) {
            bestScore = score;
            bestMatch = doc;
        }
    }

    return bestMatch
        ? { doc: bestMatch, score: Number(bestScore.toFixed(3)), matchedKeywords: queryKeywords }
        : null;
};

/**
 * Stores a validated (non-fallback) Gemini result in memory, updates the inverted index,
 * and persists it to symptomCache.json.
 */
const saveToSymptomCache = (prompt, result) => {
    const normalizedInput = normalizePrompt(prompt);
    if (!normalizedInput || !result) return null;

    for (const existing of docsById.values()) {
        if (normalizePrompt(existing.prompt) === normalizedInput) {
            return existing;
        }
    }

    const doc = {
        id: `cache-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        prompt: prompt.trim(),
        keywords: extractKeywords(prompt),
        result,
        createdAt: new Date().toISOString(),
    };

    indexDocument(doc);
    persistCacheToDisk();
    persistDocToMongo(doc);
    return doc;
};

export { findMoreLikeThis, saveToSymptomCache, extractKeywords, syncCacheFromMongo };
