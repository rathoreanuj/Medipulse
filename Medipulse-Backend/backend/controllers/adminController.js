import jwt from "jsonwebtoken";
import appointmentModel from "../models/appointmentModel.js";
import doctorModel from "../models/doctorModel.js";
import bcrypt from "bcrypt";
import validator from "validator";
import { v2 as cloudinary } from "cloudinary";
import userModel from "../models/userModel.js";
import { createNotification } from "../services/notificationService.js";
import logger from "../utils/logger.js";

// this is the login controller
const loginAdmin = async (req, res) => {
    try {
        const { email, password } = req.body;
        if (email === process.env.ADMIN_EMAIL && password === process.env.ADMIN_PASSWORD) {
            const token = jwt.sign({ role: 'admin', email }, process.env.JWT_SECRET, { expiresIn: '1d' });
            res.json({ success: true, token });
        } else {
            res.status(401).json({ success: false, message: "Invalid credentials" });
        }
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.status(500).json({ success: false, message: error.message });
    }
};

const appointmentsAdmin = async (req, res) => {
    try {
        const page = Number(req.query.page) || 0;
        const limit = Number(req.query.limit) || 0;
        let query = appointmentModel.find({}).sort({ date: -1 });
        if (page > 0 && limit > 0) {
            query = query.skip((page - 1) * limit).limit(Math.min(limit, 200));
        }
        const appointments = await query.lean();
        res.json({ success: true, appointments });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.status(500).json({ success: false, message: error.message });
    }
};

const appointmentCancel = async (req, res) => {
    try {
        const { appointmentId } = req.body;
        const appointmentData = await appointmentModel.findById(appointmentId);
        await appointmentModel.findByIdAndUpdate(appointmentId, { cancelled: true, status: 'cancelled' });

        if (appointmentData) {
            const doctorData = await doctorModel.findById(appointmentData.docId);
            const slots_booked = doctorData?.slots_booked || {};
            if (Array.isArray(slots_booked[appointmentData.slotDate])) {
                slots_booked[appointmentData.slotDate] = slots_booked[appointmentData.slotDate].filter(
                    e => e !== appointmentData.slotTime
                );
                await doctorModel.findByIdAndUpdate(appointmentData.docId, { slots_booked });
            }
            await createNotification({
                recipientType: 'user',
                recipientId: appointmentData.userId,
                type: 'appointment',
                title: 'Appointment cancelled by admin',
                message: `Your appointment on ${appointmentData.slotDate} at ${appointmentData.slotTime} was cancelled by admin.`,
                link: '/my-appointments',
                meta: { appointmentId }
            });

            await createNotification({
                recipientType: 'doctor',
                recipientId: appointmentData.docId,
                type: 'admin',
                title: 'Appointment cancelled by admin',
                message: `An appointment on ${appointmentData.slotDate} at ${appointmentData.slotTime} was cancelled by admin.`,
                link: '/doctor-appointments',
                meta: { appointmentId }
            });
        }

        res.json({ success: true, message: 'Appointment Cancelled' });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

const addDoctor = async (req, res) => {
    try {
        const { name, email, password, speciality, degree, experience, about, fees, address } = req.body;
        const imageFile = req.file;
        if (!name || !email || !password || !speciality || !degree || !experience || !about || !fees || !address) {
            return res.json({ success: false, message: "Missing Details" });
        }
        if (!validator.isEmail(email)) {
            return res.json({ success: false, message: "Please enter a valid email" });
        }
        if (password.length < 8) {
            return res.json({ success: false, message: "Please enter a strong password" });
        }
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);
        const imageUpload = await cloudinary.uploader.upload(imageFile.path, { resource_type: "image" });
        const imageUrl = imageUpload.secure_url;
        const doctorData = {
            name,
            email,
            image: imageUrl,
            password: hashedPassword,
            speciality,
            degree,
            experience,
            about,
            fees,
            address: JSON.parse(address),
            date: Date.now()
        };
        const newDoctor = new doctorModel(doctorData);
        await newDoctor.save();

        res.json({ success: true, message: 'Doctor Added' });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

const allDoctors = async (req, res) => {
    try {
        const doctors = await doctorModel.find({}).select('-password');
        res.json({ success: true, doctors });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

const adminDashboard = async (req, res) => {
    try {
        const [doctorCount, patientCount, appointmentCount, latestAppointments] = await Promise.all([
            doctorModel.countDocuments({}),
            userModel.countDocuments({}),
            appointmentModel.countDocuments({}),
            appointmentModel.find({}).sort({ date: -1 }).limit(50).lean(),
        ]);
        const dashData = {
            doctors: doctorCount,
            appointments: appointmentCount,
            patients: patientCount,
            latestAppointments,
        };
        res.json({ success: true, dashData });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.status(500).json({ success: false, message: error.message });
    }
};

// Fix completed appointments that show unpaid status
const fixCompletedAppointments = async (req, res) => {
    try {
        const result = await appointmentModel.updateMany(
            {
                isCompleted: true,
                payment: false,
                cancelled: false
            },
            {
                $set: { payment: true }
            }
        );
        
        res.json({ 
            success: true, 
            message: `Fixed ${result.modifiedCount} completed appointment(s)`,
            count: result.modifiedCount
        });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

// Public stats endpoint for About page (no authentication required)
const publicStats = async (req, res) => {
    try {
        const [doctorCount, appointmentCount] = await Promise.all([
            doctorModel.countDocuments({}),
            appointmentModel.countDocuments({}),
        ]);

        const statsData = {
            doctors: doctorCount,
            appointments: appointmentCount
        };

        res.json({ success: true, stats: statsData });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.status(500).json({ success: false, message: error.message });
    }
};

const deleteDoctor = async (req, res) => {
    try {
        const { docId } = req.body;
        const doctorData = await doctorModel.findById(docId);
        await doctorModel.findByIdAndDelete(docId);
        // Also cancel all future appointments for this doctor
        await appointmentModel.updateMany(
            { docId, cancelled: false, isCompleted: false },
            { cancelled: true, status: 'cancelled' }
        );

        res.json({ success: true, message: 'Doctor Deleted' });
    } catch (error) {
        logger.error('Admin controller error', { error: error.message });
        res.json({ success: false, message: error.message });
    }
};

export {
    loginAdmin,
    appointmentsAdmin,
    appointmentCancel,
    addDoctor,
    allDoctors,
    adminDashboard,
    fixCompletedAppointments,
    publicStats,
    deleteDoctor
};
