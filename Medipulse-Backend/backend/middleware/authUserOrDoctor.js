import jwt from 'jsonwebtoken'
import logger from '../utils/logger.js'

/**
 * Allows either an authenticated patient (`token` header) or doctor (`dtoken` header).
 * Attaches req.auth = { id, role: 'user' | 'doctor' }.
 */
const authUserOrDoctor = (req, res, next) => {
    const { token, dtoken } = req.headers

    if (!token && !dtoken) {
        return res.status(401).json({ success: false, message: 'Not Authorized Login Again' })
    }

    try {
        if (token) {
            const decoded = jwt.verify(token, process.env.JWT_SECRET)
            req.auth = { id: decoded.id, role: 'user' }
            req.body.userId = decoded.id
            return next()
        }

        const decoded = jwt.verify(dtoken, process.env.JWT_SECRET)
        req.auth = { id: decoded.id, role: 'doctor' }
        req.body.docId = decoded.id
        return next()
    } catch (error) {
        logger.error('authUserOrDoctor middleware error', { error: error.message })
        return res.status(401).json({ success: false, message: error.message })
    }
}

export default authUserOrDoctor
