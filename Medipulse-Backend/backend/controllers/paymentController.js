import Stripe from 'stripe';
import appointmentModel from '../models/appointmentModel.js';
import doctorModel from '../models/doctorModel.js';
import logger from '../utils/logger.js';

// Initialize Stripe
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Create Stripe payment intent for appointment
const createPaymentIntent = async (req, res) => {
    try {
        const { appointmentId, userId } = req.body;

        if (!appointmentId) return res.status(400).json({ success: false, message: 'appointmentId is required. Reserve slot first via /api/user/book-appointment' });

        // Load reservation
        const appointment = await appointmentModel.findById(appointmentId);
        if (!appointment) return res.status(404).json({ success: false, message: 'Reservation not found' });
        if (String(appointment.userId) !== String(userId)) {
            return res.status(403).json({ success: false, message: 'Not authorized for this appointment' });
        }
        if (appointment.status === 'booked') return res.status(409).json({ success: false, message: 'Appointment already booked' });
        if (appointment.status === 'cancelled') return res.status(409).json({ success: false, message: 'Appointment cancelled' });

        const docData = appointment.docData;
        const userData = appointment.userData;

        // Ensure doctor is still available
        const doctor = await doctorModel.findById(appointment.docId).select('-password');
        if (!doctor || !doctor.available) return res.json({ success: false, message: 'Doctor Not Available' });

        const finalAmount = Math.round((appointment.amount || 0) * 100) / 100;

        // Create Stripe payment intent (INR, minimum ₹50 per Stripe rules)
        const chargeAmount = Math.max(Math.round(finalAmount), 50);
        const paymentIntent = await stripe.paymentIntents.create({
            amount: chargeAmount * 100, // Stripe INR uses paise
            currency: 'inr',
            metadata: {
                appointmentId: appointment._id.toString(),
                userId: appointment.userId,
                docId: appointment.docId,
                doctorName: docData.name,
                patientName: userData.name,
            },
            description: `Payment for appointment with Dr. ${docData.name} on ${appointment.slotDate} at ${appointment.slotTime}`,
        });

        res.json({
            success: true,
            clientSecret: paymentIntent.client_secret,
            appointmentId: appointment._id,
            originalFee: docData.fees,
            finalAmount: chargeAmount,
            message: 'Payment intent created successfully'
        });

    } catch (error) {
        logger.error('Payment controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

// Helper to roll back a reserved appointment and release its doctor slot
const rollbackAppointmentReservation = async (appointment) => {
    if (!appointment) return;

    await appointmentModel.findByIdAndUpdate(appointment._id, {
        cancelled: true,
        status: 'cancelled',
    });

    const doctorData = await doctorModel.findById(appointment.docId);
    const slots_booked = doctorData?.slots_booked || {};
    if (Array.isArray(slots_booked[appointment.slotDate])) {
        slots_booked[appointment.slotDate] = slots_booked[appointment.slotDate].filter(
            e => e !== appointment.slotTime
        );
        await doctorModel.findByIdAndUpdate(appointment.docId, { slots_booked });
    }
};

// Confirm a paid appointment and append slot to doctor.slots_booked (idempotent)
const confirmAppointmentPayment = async (appointment) => {
    const commissionRate = appointment.commissionRate ?? 10;
    const commission = Math.round(((appointment.amount || 0) * commissionRate / 100) * 100) / 100;

    try {
        await appointmentModel.findByIdAndUpdate(appointment._id, {
            payment: true,
            commission,
            status: 'booked',
        });
    } catch (updateError) {
        if (updateError?.code === 11000) {
            await rollbackAppointmentReservation(appointment);
            return { ok: false, reason: 'Slot is no longer available' };
        }
        throw updateError;
    }

    const doctorData = await doctorModel.findById(appointment.docId);
    const slots_booked = doctorData?.slots_booked || {};
    if (Array.isArray(slots_booked[appointment.slotDate])) {
        if (!slots_booked[appointment.slotDate].includes(appointment.slotTime)) {
            slots_booked[appointment.slotDate].push(appointment.slotTime);
        }
    } else {
        slots_booked[appointment.slotDate] = [appointment.slotTime];
    }
    await doctorModel.findByIdAndUpdate(appointment.docId, { slots_booked });
    return { ok: true };
};

// Verify payment and update appointment status
const verifyPayment = async (req, res) => {
    try {
        const { paymentIntentId, appointmentId, userId } = req.body;
        if (!paymentIntentId || !appointmentId) {
            return res.status(400).json({ success: false, message: 'paymentIntentId and appointmentId are required' });
        }

        const appointment = await appointmentModel.findById(appointmentId);
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found' });
        }
        if (String(appointment.userId) !== String(userId)) {
            return res.status(403).json({ success: false, message: 'Not authorized for this appointment' });
        }

        // Retrieve the payment intent from Stripe and verify metadata binding
        const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (String(paymentIntent.metadata?.appointmentId) !== String(appointmentId)) {
            return res.status(400).json({ success: false, message: 'Payment intent does not match this appointment' });
        }

        if (paymentIntent.status === 'succeeded') {
            const result = await confirmAppointmentPayment(appointment);
            if (!result.ok) {
                return res.status(409).json({ success: false, message: result.reason });
            }

            res.json({
                success: true,
                message: 'Payment verified and appointment confirmed'
            });
        } else {
            // If payment failed, cancel the appointment and free up the slot
            await rollbackAppointmentReservation(appointment);

            res.status(402).json({
                success: false,
                message: 'Payment verification failed'
            });
        }
    } catch (error) {
        logger.error('Payment controller error', { error: error.message });
        res.status(500).json({ success: false, message: error.message });
    }
};

// Process payment for existing unpaid appointment
const payForAppointment = async (req, res) => {
    try {
        const { appointmentId, userId } = req.body;

        // Get appointment details
        const appointment = await appointmentModel.findById(appointmentId);

        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found' });
        }

        if (String(appointment.userId) !== String(userId)) {
            return res.status(403).json({ success: false, message: 'Not authorized for this appointment' });
        }

        if (appointment.payment) {
            return res.status(409).json({ success: false, message: 'Appointment already paid' });
        }

        if (appointment.cancelled) {
            return res.status(409).json({ success: false, message: 'Appointment is cancelled' });
        }

        // Create Stripe payment intent (INR, minimum ₹50 per Stripe rules)
        const chargeAmount = Math.max(Math.round(appointment.amount), 50)
        const paymentIntent = await stripe.paymentIntents.create({
            amount: chargeAmount * 100, // paise
            currency: 'inr',
            metadata: {
                appointmentId: appointment._id.toString(),
                userId: appointment.userId,
                docId: appointment.docId,
                doctorName: appointment.docData.name,
                patientName: appointment.userData.name,
            },
            description: `Payment for appointment with Dr. ${appointment.docData.name} on ${appointment.slotDate} at ${appointment.slotTime}`,
        });

        res.json({
            success: true,
            clientSecret: paymentIntent.client_secret,
            appointmentId: appointment._id,
            message: 'Payment intent created successfully'
        });

    } catch (error) {
        logger.error('Payment controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

// Stripe Webhook handler (requires raw body middleware BEFORE express.json())
const handleStripeWebhook = async (req, res) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
        logger.warn('Stripe webhook received but STRIPE_WEBHOOK_SECRET is not configured');
        return res.status(503).json({ success: false, message: 'Webhook secret not configured' });
    }

    const signature = req.headers['stripe-signature'];
    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (err) {
        logger.warn('Stripe webhook signature verification failed', { error: err.message });
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        const paymentIntent = event.data?.object;
        const appointmentId = paymentIntent?.metadata?.appointmentId;

        if (appointmentId) {
            const appointment = await appointmentModel.findById(appointmentId);
            if (appointment) {
                if (event.type === 'payment_intent.succeeded' && !appointment.payment) {
                    await confirmAppointmentPayment(appointment);
                } else if (
                    (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') &&
                    appointment.status === 'reserved'
                ) {
                    await rollbackAppointmentReservation(appointment);
                }
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        logger.error('Stripe webhook handler error', { error: error.message });
        return res.status(500).json({ received: false });
    }
};

export {
    createPaymentIntent,
    verifyPayment,
    payForAppointment,
    handleStripeWebhook,
    rollbackAppointmentReservation,
    confirmAppointmentPayment,
};
