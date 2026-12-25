import { GoogleGenerativeAI } from '@google/generative-ai';
import doctorModel from '../models/doctorModel.js';
import logger from '../utils/logger.js';
import { findMoreLikeThis, saveToSymptomCache } from '../cache/symptomCache.js';

const GEMINI_MODEL = 'gemini-3.8-flash'; 
const MAX_OUTPUT_TOKENS = 2048; 
const MAX_RETRIES = 5; 
const BASE_RETRY_DELAY_MS = 500; 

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

const callGeminiWithRetry = async (client, prompt) => {
    const model = client.getGenerativeModel({ model: GEMINI_MODEL });
    const startTime = performance.now();

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            const completion = await model.generateContent({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.3,
                    maxOutputTokens: MAX_OUTPUT_TOKENS,
                    responseMimeType: 'application/json',
                },
            });

            return {
                completion,
                attempts: attempt + 1,
                roundTripMs: Math.round(performance.now() - startTime),
            };
        } catch (error) {
            const shouldRetry = attempt < MAX_RETRIES && isRetryableError(error);
            if (!shouldRetry) {
                error.attempts = attempt + 1;
                error.roundTripMs = Math.round(performance.now() - startTime);
                throw error;
            }

            const jitter = Math.floor(Math.random() * 250);
            const backoffMs = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + jitter;
            logger.warn('Gemini call failed, retrying with exponential backoff', {
                attempt: attempt + 1,
                maxRetries: MAX_RETRIES,
                nextRetryInMs: backoffMs,
                error: error?.message,
            });
            await delay(backoffMs);
        }
    }
};

const SUPPORTED_SPECIALITIES = [
    'General physician', 'Gynecologist', 'Dermatologist',
    'Pediatricians', 'Neurologist', 'Gastroenterologist',
    'Cardiologist', 'Orthopedic', 'Psychiatrist', 'ENT Specialist',
    'Ophthalmologist', 'Urologist', 'Dentist', 'Pulmonologist',
];

const SYSTEM_PROMPT = `
You are MediPulse AI — a medical triage assistant for a doctor-booking platform in India.
Given a patient's symptom description, respond with ONLY valid JSON (no markdown, no extra text):
{
  "speciality": "<one of the supported specialities>",
  "urgency": "low" | "medium" | "high",
  "urgencyReason": "<one short sentence>",
  "suggestion": "<2-3 sentences of friendly, non-alarming advice>",
  "keywords": ["<symptom1>", "<symptom2>", "<symptom3>"]
}
Supported specialities: ${SUPPORTED_SPECIALITIES.join(', ')}.
Rules: Never diagnose. Never prescribe. Always recommend booking a doctor. If unclear use "General physician".
`.trim();

// ─── Keyword-based fallback (works without Gemini) ────────────────────────────
const KEYWORD_MAP = [
    { keywords: ['chest pain', 'heart', 'palpitation', 'shortness of breath', 'breathless', 'cardiac', 'irregular heartbeat'], speciality: 'Cardiologist', urgency: 'high', reason: 'Chest and heart symptoms can be serious and require prompt medical evaluation.' },
    { keywords: ['headache', 'migraine', 'seizure', 'paralysis', 'numbness', 'dizziness', 'neurological', 'memory loss', 'tremor', 'blurred vision'], speciality: 'Neurologist', urgency: 'medium', reason: 'Neurological symptoms need professional assessment.' },
    { keywords: ['skin', 'rash', 'acne', 'itch', 'eczema', 'allergy', 'hives', 'psoriasis', 'hair loss', 'nail'], speciality: 'Dermatologist', urgency: 'low', reason: 'Skin conditions are best evaluated by a specialist.' },
    { keywords: ['stomach', 'abdomen', 'nausea', 'vomit', 'diarrhea', 'constipation', 'gastric', 'ulcer', 'bloating', 'acidity', 'liver', 'jaundice'], speciality: 'Gastroenterologist', urgency: 'medium', reason: 'Digestive symptoms should be assessed promptly.' },
    { keywords: ['child', 'infant', 'baby', 'toddler', 'kid', 'pediatric', 'vaccination'], speciality: 'Pediatricians', urgency: 'medium', reason: "Children's health needs specialized care." },
    { keywords: ['bone', 'joint', 'back pain', 'fracture', 'sprain', 'knee', 'shoulder', 'arthritis', 'spine', 'orthopedic'], speciality: 'Orthopedic', urgency: 'medium', reason: 'Musculoskeletal issues need specialized evaluation.' },
    { keywords: ['anxiety', 'depression', 'mental', 'stress', 'panic', 'mood', 'insomnia', 'psychiatric', 'suicidal', 'bipolar'], speciality: 'Psychiatrist', urgency: 'medium', reason: 'Mental health concerns deserve professional attention.' },
    { keywords: ['ear', 'nose', 'throat', 'tonsil', 'sinus', 'hearing', 'cold', 'snoring', 'nasal'], speciality: 'ENT Specialist', urgency: 'low', reason: 'ENT symptoms are best evaluated by a specialist.' },
    { keywords: ['eye', 'vision', 'cataract', 'glaucoma', 'retina', 'conjunctivitis', 'spectacles'], speciality: 'Ophthalmologist', urgency: 'medium', reason: 'Eye symptoms should be checked promptly.' },
    { keywords: ['kidney', 'urine', 'bladder', 'urinary', 'prostate', 'uti', 'burning urination'], speciality: 'Urologist', urgency: 'medium', reason: 'Urinary symptoms need medical evaluation.' },
    { keywords: ['teeth', 'tooth', 'gum', 'dental', 'cavity', 'mouth', 'jaw', 'toothache'], speciality: 'Dentist', urgency: 'low', reason: 'Dental issues should be addressed by a dentist.' },
    { keywords: ['breathing', 'asthma', 'cough', 'lung', 'tuberculosis', 'pneumonia', 'bronchitis', 'wheeze', 'oxygen'], speciality: 'Pulmonologist', urgency: 'medium', reason: 'Respiratory symptoms need professional assessment.' },
    { keywords: ['period', 'pregnancy', 'gynec', 'ovary', 'uterus', 'cervical', 'vaginal', 'menstrual', 'pcos', 'fertility'], speciality: 'Gynecologist', urgency: 'medium', reason: 'Gynaecological concerns need specialist attention.' },
];

const keywordFallback = (symptoms) => {
    const text = symptoms.toLowerCase();
    let best = null;
    let bestCount = 0;

    for (const entry of KEYWORD_MAP) {
        const matches = entry.keywords.filter(k => text.includes(k));
        if (matches.length > bestCount) {
            bestCount = matches.length;
            best = { ...entry, matched: matches };
        }
    }

    if (!best) {
        return {
            speciality: 'General physician',
            urgency: 'medium',
            urgencyReason: 'A general physician can evaluate your symptoms and refer you to the right specialist.',
            suggestion: 'Based on your description, we recommend consulting a General Physician who can assess your condition and guide you to the right specialist if needed. Please book an appointment at your earliest convenience.',
            keywords: symptoms.trim().split(/\s+/).slice(0, 4),
        };
    }

    return {
        speciality: best.speciality,
        urgency: best.urgency,
        urgencyReason: best.reason,
        suggestion: `Based on your symptoms, a ${best.speciality} would be best placed to help you. Please book an appointment soon. Remember — early consultation leads to better outcomes.`,
        keywords: best.matched.slice(0, 4),
    };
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

// ─── Main controller ──────────────────────────────────────────────────────────
const checkSymptoms = async (req, res) => {
    const requestStart = performance.now();

    try {
        const { symptoms } = req.body;
        const trimmedSymptoms = typeof symptoms === 'string' ? symptoms.trim() : '';

        if (trimmedSymptoms.length < 5) {
            return res.json({ success: false, message: 'Please describe your symptoms in more detail.' });
        }
        if (trimmedSymptoms.length > 1000) {
            return res.json({ success: false, message: 'Symptom description is too long. Please be concise.' });
        }

        let aiResult = null;
        let usedFallback = false;
        let cached = false;
        let aiRoundTripMs = null;
        let attempts = 0;

        // 1. Check MLT inverted-index cache first
        const cacheStart = performance.now();
        const cacheHit = findMoreLikeThis(trimmedSymptoms);
        if (cacheHit) {
            aiResult = cacheHit.doc.result;
            cached = true;
            aiRoundTripMs = Math.round(performance.now() - cacheStart);
        } else {
            // 2. Call Gemini on cache miss
            try {
                const genAI = getGenAI();
                if (!genAI) throw new Error('GEMINI_API_KEY is not configured');

                const prompt = `${SYSTEM_PROMPT}\n\nPatient says: "${trimmedSymptoms}"`;
                const response = await callGeminiWithRetry(genAI, prompt);

                attempts = response.attempts;
                aiRoundTripMs = response.roundTripMs;

                const candidate = response.completion.response?.candidates?.[0];
                const raw = response.completion.response?.text?.()?.trim();
                aiResult = extractJson(raw);
                if (aiResult) {
                    saveToSymptomCache(trimmedSymptoms, aiResult);
                } else {
                    logger.warn('Gemini non-JSON response, using fallback', {
                        finishReason: candidate?.finishReason,
                        rawPreview: raw?.slice(0, 200),
                    });
                }
            } catch (aiError) {
                attempts = aiError?.attempts ?? attempts;
                aiRoundTripMs = aiError?.roundTripMs ?? aiRoundTripMs;
                logger.warn('Gemini unavailable, using keyword fallback', {
                    error: aiError?.message,
                    attempts,
                    aiRoundTripMs,
                });
            }
        }

        // Use fallback if Gemini failed
        if (!aiResult) {
            aiResult = keywordFallback(trimmedSymptoms);
            usedFallback = true;
        }

        // Normalise speciality
        const matchedSpeciality = SUPPORTED_SPECIALITIES.find(
            s => s.toLowerCase() === (aiResult.speciality || '').toLowerCase()
        ) || 'General physician';

        // Fetch top 3 matching doctors
        const doctors = await doctorModel
            .find({ speciality: matchedSpeciality, available: true })
            .select('name speciality image fees averageRating totalReviews experience isFeatured address')
            .sort({ isFeatured: -1, averageRating: -1 })
            .limit(3)
            .lean();

        return res.json({
            success: true,
            cached,
            usedFallback,
            roundTripMs: Math.round(performance.now() - requestStart),
            aiRoundTripMs,
            attempts,
            result: {
                speciality: matchedSpeciality,
                urgency: aiResult.urgency || 'medium',
                urgencyReason: aiResult.urgencyReason || '',
                suggestion: aiResult.suggestion || '',
                keywords: aiResult.keywords || [],
            },
            doctors,
        });

    } catch (error) {
        logger.error('Symptom check error', { error: error?.message });
        res.json({ success: false, message: 'Symptom check failed. Please try again.' });
    }
};

export { checkSymptoms };

