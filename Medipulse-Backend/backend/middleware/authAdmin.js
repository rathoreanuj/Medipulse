import jwt from "jsonwebtoken"
import logger from "../utils/logger.js"

const authAdmin = async (req, res, next) => {
    try {
        const { atoken } = req.headers
        if (!atoken) {
            return res.status(401).json({ success: false, message: 'Not Authorized Login Again' })
        }
        const token_decode = jwt.verify(atoken, process.env.JWT_SECRET)
        const isValidAdmin =
            token_decode &&
            typeof token_decode === 'object' &&
            token_decode.role === 'admin' &&
            token_decode.email === process.env.ADMIN_EMAIL
        if (!isValidAdmin) {
            return res.status(403).json({ success: false, message: 'Not Authorized Login Again' })
        }
        next()
    } catch (error) {
        logger.error('authAdmin middleware error', { error: error.message })
        res.status(401).json({ success: false, message: error.message })
    }
}

export default authAdmin;