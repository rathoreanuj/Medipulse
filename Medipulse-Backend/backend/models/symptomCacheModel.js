import mongoose from 'mongoose';

const symptomCacheSchema = new mongoose.Schema(
    {
        cacheId: { type: String, required: true, unique: true },
        prompt: { type: String, required: true },
        keywords: { type: [String], default: [] },
        result: { type: Object, required: true },
        createdAt: { type: String, required: true },
    },
    { versionKey: false }
);

const symptomCacheModel =
    mongoose.models.symptomCache || mongoose.model('symptomCache', symptomCacheSchema);

export default symptomCacheModel;
