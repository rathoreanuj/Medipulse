import test from 'node:test';
import assert from 'node:assert/strict';
import { extractKeywords, findMoreLikeThis } from '../cache/symptomCache.js';

test('extractKeywords strips punctuation, lowercases, deduplicates, and removes stopwords', () => {
    const kws = extractKeywords('I have chest pain, and CHEST shortness of breath!');
    assert.deepEqual(kws, ['chest', 'pain', 'shortness', 'breath']);
});

test('findMoreLikeThis matches exact boilerplate symptoms', () => {
    const hit1 = findMoreLikeThis('I have chest pain and shortness of breath');
    const hit2 = findMoreLikeThis('My child has high fever and rash for 3 days');
    assert.equal(hit1?.doc?.id, 'seed-1');
    assert.equal(hit1?.score, 1);
    assert.equal(hit2?.doc?.id, 'seed-2');
});

test('findMoreLikeThis enforces strict AND matching across inverted index', () => {
    const subsetHit = findMoreLikeThis('child fever rash');
    assert.equal(subsetHit?.doc?.id, 'seed-2');

    const miss = findMoreLikeThis('child fever rash elbow');
    assert.equal(miss, null);
});
