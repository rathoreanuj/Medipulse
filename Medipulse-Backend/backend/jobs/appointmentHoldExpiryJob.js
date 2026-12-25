import appointmentModel from '../models/appointmentModel.js'
import doctorModel from '../models/doctorModel.js'
import logger from '../utils/logger.js'

const HOLD_TTL_MS = 10 * 60 * 1000 // 10 minutes
const SWEEP_INTERVAL_MS = 60 * 1000 // run every minute

const expireAbandonedHolds = async () => {
  const cutoff = Date.now() - HOLD_TTL_MS

  const expired = await appointmentModel.find({
    status: 'reserved',
    payment: false,
    cancelled: false,
    reservedAt: { $ne: null, $lte: cutoff },
  }).limit(100)

  for (const appt of expired) {
    const updated = await appointmentModel.findOneAndUpdate(
      { _id: appt._id, status: 'reserved', payment: false },
      { $set: { cancelled: true, status: 'cancelled' } },
      { new: true }
    )
    if (!updated) continue

    const doctor = await doctorModel.findById(appt.docId)
    const slots_booked = doctor?.slots_booked || {}
    if (Array.isArray(slots_booked[appt.slotDate])) {
      slots_booked[appt.slotDate] = slots_booked[appt.slotDate].filter((t) => t !== appt.slotTime)
      await doctorModel.findByIdAndUpdate(appt.docId, { slots_booked })
    }

    logger.info('Expired abandoned reserved slot hold', {
      appointmentId: appt._id,
      docId: appt.docId,
      slotDate: appt.slotDate,
      slotTime: appt.slotTime,
    })
  }

  return expired.length
}

const startAppointmentHoldExpiryJob = () => {
  const run = () => {
    expireAbandonedHolds().catch((error) => {
      logger.warn('Hold expiry job error', { error: error.message })
    })
  }
  run()
  return setInterval(run, SWEEP_INTERVAL_MS)
}

export { HOLD_TTL_MS, expireAbandonedHolds, startAppointmentHoldExpiryJob }
