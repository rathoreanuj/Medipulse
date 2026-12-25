# Medipulse — Architecture & High-Level Design (HLD)

Medipulse is an AI-powered, full-stack doctor appointment booking and online video consultation platform. This document provides the complete System Architecture and High-Level Design (HLD), detailing component interactions, data flows, database modeling, and reliability considerations.

---

## Table of Contents

- [Part 1: System Architecture](#part-1-system-architecture)
  - [1. Architectural Overview & Style](#1-architectural-overview--style)
  - [2. System Architecture Diagram](#2-system-architecture-diagram)
  - [3. Component & Layer Breakdown](#3-component--layer-breakdown)
    - [A. Client Layer (Presentation)](#a-client-layer-presentation)
    - [B. Gateway & Middleware Layer](#b-gateway--middleware-layer)
    - [C. Backend Engine & Real-Time Layer](#c-backend-engine--real-time-layer)
    - [D. Data & Persistence Layer](#d-data--persistence-layer)
    - [E. External Integrations](#e-external-integrations)
  - [4. Deployment Topology](#4-deployment-topology)
- [Part 2: High-Level Design (HLD)](#part-2-high-level-design-hld)
  - [1. Core Functional Subsystems](#1-core-functional-subsystems)
  - [2. End-to-End Architectural Workflows](#2-end-to-end-architectural-workflows)
    - [Flow A: Atomic Appointment Booking & Payment](#flow-a-atomic-appointment-booking--payment)
    - [Flow B: WebRTC Peer-to-Peer Video Consultation](#flow-b-webrtc-peer-to-peer-video-consultation)
    - [Flow C: Real-Time Chat & Notification Subsystem](#flow-c-real-time-chat--notification-subsystem)
    - [Flow D: Two-Factor (OTP) & OAuth Authentication](#flow-d-two-factor-otp--oauth-authentication)
  - [3. Database Entity-Relationship (ER) Architecture](#3-database-entity-relationship-er-architecture)
  - [4. Non-Functional & Reliability Decisions](#4-non-functional--reliability-decisions)
  - [5. Future Scalability Roadmap](#5-future-scalability-roadmap)

---

# Part 1: System Architecture

## 1. Architectural Overview & Style

Medipulse follows a **Three-Tier Client-Server Architecture** augmented with an **Event-Driven Real-Time Gateway (WebSockets via Socket.IO)** and **Peer-to-Peer Media Streaming (WebRTC)**.

The project is structured as a monorepo housing three deployable applications:
1. **Patient Web Client** (`Medipulse-Frontend/frontend/`): React 18 + Vite SPA for discovery, booking, payments, chat, and video calls.
2. **Admin & Doctor Dashboard** (`Medipulse-Frontend/admin/`): React 18 + Vite SPA featuring role-based route separation for platform operations and doctor scheduling.
3. **Backend API & Realtime Server** (`Medipulse-Backend/backend/`): Node.js + Express REST API combined with Socket.IO server on a unified port.

---

## 2. System Architecture Diagram

```mermaid
flowchart TB
    subgraph ClientLayer["1. Client Layer (SPAs)"]
        PClient["Patient Portal (React + Vite :5173)<br/>• Doctor Search & Specialty Filter<br/>• Slot Booking & Stripe Checkout<br/>• Realtime Chat & P2P Video<br/>• Gemini AI Symptom Checker"]
        DClient["Admin & Doctor Panel (React + Vite :5174)<br/>• Slot & Schedule Management<br/>• Video Consultations & AI Summaries<br/>• Admin Doctor Verification & Analytics"]
    end

    subgraph BackendLayer["2. Backend & Application Layer (Node.js :4000)"]
        direction TB
        MW["Middleware Pipeline<br/>(CORS, Rate Limiters, JWT Auth, Metrics Tracker)"]
        
        subgraph CoreBackend["Core Services & Handlers"]
            REST["Express REST API<br/>(/api/user, /api/doctor, /api/admin, /api/payment...)"]
            SIO["Socket.IO Gateway<br/>(Chat Rooms, Notification Rooms, WebRTC Signaling)"]
            JOBS["Background Workers<br/>(Reminder Scheduler, Cold-Start Keep-Alive)"]
        end
    end

    subgraph DataLayer["3. Data & Storage Layer"]
        MDB[("MongoDB Atlas<br/>• Users, Doctors, Appointments<br/>• Chats, Reviews, Notifications, Analytics")]
    end

    subgraph ThirdParty["4. External Managed Services"]
        STRIPE["Stripe API<br/>(PaymentIntents & Verification)"]
        CLD["Cloudinary CDN<br/>(Doctor/User Profile Images)"]
        GEMINI["Google Gemini AI<br/>(Symptom Triage & Consultation Summaries)"]
        GMAIL["Gmail / Nodemailer<br/>(OTPs, Appointment Reminders, Summaries)"]
        GOAUTH["Google OAuth 2.0<br/>(Server-side ID Token Verification)"]
    end

    PClient -->|"HTTPS REST + WSS"| MW
    DClient -->|"HTTPS REST + WSS"| MW
    MW --> REST
    MW --> SIO

    REST --> MDB
    SIO --> MDB
    JOBS --> MDB

    REST --> STRIPE
    REST --> CLD
    REST --> GEMINI
    REST --> GMAIL
    REST --> GOAUTH
    SIO --> GMAIL

    PClient <===>|"Direct P2P WebRTC Media Stream (SRTP)"| DClient
```

---

## 3. Component & Layer Breakdown

### A. Client Layer (Presentation)
- **Patient SPA** (`frontend/`):
  - Built with React 18, React Router, Context API (`AppContext.jsx`), Tailwind CSS, and Framer Motion.
  - Interacts with the backend via Axios with HTTP headers for token injection (`token`).
  - Manages real-time WebRTC media streams directly in the browser via native `RTCPeerConnection`.
- **Admin/Doctor SPA** (`admin/`):
  - Single deployable SPA hosting two distinct roles:
    - **Admin**: System-wide oversight, doctor approvals/availability toggles, and revenue analytics (`AdminContext.jsx`).
    - **Doctor**: Appointment management, availability schedule, patient chat, and video consults (`DoctorContext.jsx`).
  - Routing is guarded by presence of respective tokens (`aToken` or `dToken`).

### B. Gateway & Middleware Layer
All incoming HTTP traffic is processed through an Express middleware pipeline (`createExpressApp.js`):
- **CORS Whitelist**: Rejects non-registered origins, configured for development and production domains.
- **Hierarchical Rate Limiting**:
  - `globalLimiter`: 300 requests / 15 minutes.
  - `authLimiter`: 15 requests / 15 minutes (mitigates credential stuffing/brute force).
  - `paymentLimiter`: 20 requests / hour.
- **Role-Based Authentication Guards**:
  - `authUser.js`: Verifies `token` header, injects `userId` into request context.
  - `authDoctor.js`: Verifies `dtoken` header, injects `docId`.
  - `authAdmin.js`: Validates `atoken` against configured administrator credentials.
- **Telemetry & Metrics**:
  - `apiMetricsTracker.js`: Records request duration, status code, and endpoint stats into MongoDB asynchronously without impacting response latency.

### C. Backend Engine & Real-Time Layer
- **REST Endpoints**: Modular controllers for users, doctors, admins, payments, video sessions, and subscriptions.
- **Socket.IO Real-Time Gateway** (`registerSocketHandlers.js`):
  - Multiplexes real-time traffic using distinct room conventions: `appointment_<id>`, `user_<id>`, and `doctor_<id>`.
  - Handles chat persistence and live message broadcasts.
  - Operates as a lightweight **WebRTC Signaling Server** by relaying Session Description Protocol (SDP) offers/answers and ICE candidates.
- **Background Jobs** (`reminderJob.js`):
  - Runs in-process on an interval timer.
  - Evaluates pending appointments and sends reminder emails and in-app notifications (1 hour prior for video consults, 4 hours prior for in-person visits).

### D. Data & Persistence Layer
- **MongoDB Atlas** accessed through Mongoose models.
- **Denormalization Strategy**: Snapshots of `userData` and `docData` are embedded within each appointment at the time of booking. This prevents historical corruption if a doctor modifies their fees or a user edits their name later.

### E. External Integrations
- **Stripe**: Client-side Stripe Elements confirm payments; backend confirms and verifies `PaymentIntent` status before booking confirmation.
- **Google Gemini 1.5/Pro**: AI triage engine analyzing user-reported symptoms to recommend specialities and urgency levels, plus post-consultation clinical summary generation.
- **Cloudinary**: Cloud storage and CDN optimization for profile pictures and doctor credentials via temporary Multer buffers.
- **Nodemailer / Gmail SMTP**: Transactional emails for 2FA OTPs, password reset links, reminder notifications, and clinical summaries.

---

## 4. Deployment Topology

```mermaid
flowchart LR
    subgraph Edge["Client Edge (Vercel / Render)"]
        PF["Patient SPA<br/>(medipulse-frontend)"]
        AD["Admin SPA<br/>(medipulse-admin)"]
    end

    subgraph Compute["App Server (Render Web Service)"]
        BE["Node.js + Express API + Socket.IO<br/>(medipulse-backend)"]
    end

    subgraph Managed["Managed Cloud Services"]
        MDB[("MongoDB Atlas")]
        STRIPE["Stripe"]
        CLD["Cloudinary CDN"]
        GMAIL["Gmail SMTP"]
        GEMINI["Google Gemini AI"]
    end

    PF -->|"HTTPS / WSS"| BE
    AD -->|"HTTPS / WSS"| BE
    BE --> MDB
    BE --> STRIPE
    BE --> CLD
    BE --> GMAIL
    BE --> GEMINI
    BE -->|"Keep-Alive Ping (every 14 min)"| BE
```

---

# Part 2: High-Level Design (HLD)

## 1. Core Functional Subsystems

```
┌────────────────────────────────────────────────────────────────────────────┐
│                             MEDIPULSE PLATFORM                             │
├─────────────────┬──────────────────┬─────────────────┬─────────────────────┤
│ Patient Subsystem│ Doctor Subsystem │ Admin Subsystem │ Communication & AI  │
├─────────────────┼──────────────────┼─────────────────┼─────────────────────┤
│ • Auth & 2FA/OTP│ • Slot/Calendar  │ • Doctor Audit  │ • WebRTC Video P2P  │
│ • Doctor Search │ • Consultation Log│ • Admin Stats  │ • Socket.IO Chat    │
│ • Slot Booking  │ • Earnings & Plan│ • Appointments  │ • Gemini AI Triage  │
│ • Stripe Pay    │ • AI Summaries   │ • Revenue Metric│ • Nodemailer Alerts │
│ • Reviews & Star│ • Profile Editor │ • Global Alerts │ • Cloudinary CDN    │
└─────────────────┴──────────────────┴─────────────────┴─────────────────────┘
```

---

## 2. End-to-End Architectural Workflows

### Flow A: Atomic Appointment Booking & Payment
To eliminate double-booking race conditions when multiple users attempt to reserve the same doctor slot simultaneously, the system uses an **atomic reservation phase** followed by a **payment verification phase**:

```mermaid
sequenceDiagram
    autonumber
    actor P as Patient
    participant B as Backend API
    participant DB as MongoDB
    participant S as Stripe

    P->>B: POST /api/user/book-appointment {docId, slotDate, slotTime, mode: "online"}
    B->>DB: Atomic findOneAndUpdate() -> Reserve slot (status: 'reserved')
    alt Slot is already booked or reserved
        DB-->>B: Conflict / Unavailable
        B-->>P: 400 Bad Request: "Slot Not Available"
    else Slot successfully reserved
        DB-->>B: Reservation confirmed
        B-->>P: 200 OK {appointmentId, amount}
    end

    P->>B: POST /api/payment/create-payment-intent {appointmentId}
    B->>S: stripe.paymentIntents.create({amount, currency: "inr"})
    S-->>B: {clientSecret, paymentIntentId}
    B-->>P: {clientSecret}

    P->>S: Stripe.js client-side confirms card payment
    S-->>P: Payment Succeeded

    P->>B: POST /api/payment/verify-payment {paymentIntentId, appointmentId}
    B->>S: stripe.paymentIntents.retrieve(paymentIntentId)
    alt Payment status === 'succeeded'
        B->>DB: Update appointment: status='booked', payment=true
        B->>DB: Append slot to doctor.slots_booked
        B-->>P: {success: true, message: "Appointment Booked"}
    else Payment failed / cancelled
        B->>DB: Update appointment: status='cancelled', release slot
        B-->>P: {success: false, message: "Payment Failed"}
    end
```

---

### Flow B: WebRTC Peer-to-Peer Video Consultation
Medipulse utilizes WebRTC for video media streaming. The backend server acts strictly as a **Signaling Gateway** via Socket.IO, ensuring near-zero server bandwidth overhead during consultations:

```mermaid
sequenceDiagram
    autonumber
    actor Patient
    actor Doctor
    participant REST as Backend REST
    participant WS as Socket.IO Signaling Server
    participant AI as Google Gemini API

    Patient->>REST: POST /api/video/join-room {appointmentId}
    Doctor->>REST: POST /api/video/join-room {appointmentId}
    REST-->>Patient: Authorized + VideoRoomId
    REST-->>Doctor: Authorized + VideoRoomId

    Patient->>WS: socket.emit("join-video-room", {roomId})
    Doctor->>WS: socket.emit("join-video-room", {roomId})

    Note over Patient,Doctor: WebRTC Signaling Phase (via Socket.IO)
    Patient->>WS: socket.emit("video-offer", {sdpOffer})
    WS->>Doctor: socket.to(room).emit("video-offer", {sdpOffer})
    Doctor->>WS: socket.emit("video-answer", {sdpAnswer})
    WS->>Patient: socket.to(room).emit("video-answer", {sdpAnswer})
    Patient<->Doctor: Exchange ICE Candidates via WebSocket

    Note over Patient,Doctor: Direct P2P Media Stream Established (SRTP)

    Doctor->>REST: POST /api/video/generate-summary {appointmentId, clinicalNotes}
    REST->>AI: generateContent(clinicalNotes + structured prompt)
    AI-->>REST: Return structured clinical summary
    REST->>REST: Persist summary in appointment & email to patient
```

---

### Flow C: Real-Time Chat & Notification Subsystem

```mermaid
sequenceDiagram
    autonumber
    actor Patient
    actor Doctor
    participant WS as Socket.IO Server
    participant DB as MongoDB
    participant Mail as Email Service

    Patient->>WS: send-message {appointmentId, text, sender: "user"}
    WS->>DB: chatModel.create(...)
    WS->>WS: Broadcast to room `appointment_<id>`
    WS-->>Doctor: Receive "new-message" event in UI
    WS->>DB: notificationModel.create({recipient: doctorId, type: 'chat'})
    WS->>WS: Emit "notification-created" to room `doctor_<id>`
    WS-)Mail: Async email notification if doctor is currently offline
```

---

### Flow D: Two-Factor (OTP) & OAuth Authentication

```mermaid
sequenceDiagram
    autonumber
    actor User as Patient
    participant B as Backend API
    participant DB as MongoDB
    participant M as Nodemailer (Gmail)
    participant G as Google OAuth

    alt Email & Password Login with 2FA
        User->>B: POST /api/user/login {email, password}
        B->>DB: Verify user credentials (bcrypt.compare)
        B->>DB: Store 6-digit OTP & 10-minute expiry
        B->>M: Send OTP email to user
        B-->>User: {success: true, tempToken}

        User->>B: POST /api/user/verify-otp {otp, tempToken}
        B->>B: Validate tempToken signature
        B->>DB: Verify OTP matching and expiry
        B->>B: Sign standard JWT {id: user._id}
        B-->>User: {success: true, token}
    else Google OAuth Login
        User->>G: Authenticate in popup
        G-->>User: Google ID Token
        User->>B: POST /api/user/google-auth {tokenId}
        B->>G: Verify Google Token integrity
        B->>DB: Find or create user
        B->>B: Sign standard JWT {id: user._id}
        B-->>User: {success: true, token}
    end
```

---

## 3. Database Entity-Relationship (ER) Architecture

```mermaid
erDiagram
    USER ||--o{ APPOINTMENT : "places"
    DOCTOR ||--o{ APPOINTMENT : "attends"
    APPOINTMENT ||--o| REVIEW : "has"
    APPOINTMENT ||--o{ CHAT : "contains"
    USER ||--o{ NOTIFICATION : "receives"
    DOCTOR ||--o{ NOTIFICATION : "receives"

    USER {
        ObjectId _id PK
        string name
        string email UK
        string password "bcrypt hashed"
        string phone
        string plan "free | premium"
        string otp "hashed"
        Date otpExpires
        string googleId
    }

    DOCTOR {
        ObjectId _id PK
        string name
        string email UK
        string speciality
        string degree
        number experience
        number fees
        boolean available
        object slots_booked "date -> [time strings]"
        string plan "free | pro"
        number averageRating
    }

    APPOINTMENT {
        ObjectId _id PK
        string userId FK
        string docId FK
        string slotDate
        string slotTime
        object userData "immutable snapshot"
        object docData "immutable snapshot"
        number amount
        string status "reserved | booked | cancelled | completed"
        boolean payment
        string paymentMode "cash | online"
        string consultationType "in-person | video"
        string videoRoomId
        object consultationSummary
    }

    REVIEW {
        ObjectId _id PK
        string appointmentId UK
        string docId FK
        string userId FK
        number rating "1 - 5"
        string comment
    }

    CHAT {
        ObjectId _id PK
        string appointmentId FK
        string senderId
        string senderType "user | doctor"
        string message
        Date timestamp
    }

    NOTIFICATION {
        ObjectId _id PK
        string recipientType "user | doctor | admin"
        string recipientId
        string title
        string message
        boolean isRead
    }

    ANALYTICS_EVENT {
        ObjectId _id PK
        string category "api | auth"
        string endpoint
        number responseTimeMs
        boolean success
    }
```

---

## 4. Non-Functional & Reliability Decisions

| Concern | Architectural Solution | Rationale |
|---|---|---|
| **Double Booking** | Compound partial unique index on `(docId, slotDate, slotTime)` where `status = 'booked'`, plus atomic upsert. | Guarantees database-level exclusivity even under concurrent booking surges. |
| **Authentication Security** | Role-separated JWT headers (`token`, `dtoken`, `atoken`) + email OTP verification. | Prevents role privilege escalation across patient, doctor, and admin portals while avoiding server-side session stores. |
| **Media Bandwidth Costs** | Peer-to-peer WebRTC streaming with Socket.IO signaling. | Offloads high-bandwidth video/audio transport from backend servers directly to clients. |
| **Historical Data Integrity** | Snapshotting `userData` and `docData` into the appointment document. | Changes in doctor fees, specialty, or user details do not alter historical appointment/billing records. |
| **AI Degradation & Fallback** | Deterministic rule/keyword-based fallback for symptom triage and consultation summary. | Platform remains fully operational during Gemini API outages or quota limits. |
| **Process Lifecycle** | `server.js` traps `SIGINT` / `SIGTERM` signals. | Flushes pending metrics, cancels background intervals, disconnects Socket.IO, and terminates MongoDB connections cleanly. |

---

## 5. Future Scalability Roadmap

1. **Distributed Real-Time Layer**: Introduce a **Redis Pub/Sub Adapter for Socket.IO** to allow horizontal scaling of the backend across multiple container instances.
2. **NAT Traversal & Media Relay**: Integrate a cloud **STUN/TURN relay server** (e.g., Coturn or Twilio Network Traversal) to guarantee WebRTC call connectivity for patients behind symmetric NATs or corporate firewalls.
3. **Dedicated Job Queue**: Migrate in-process `setInterval` background schedulers to a persistent queue (e.g., **BullMQ + Redis**) for guaranteed task execution and retry policies across server restarts.
4. **Caching Layer**: Deploy **Redis caching** for high-read, low-write endpoints such as `/api/doctor/list` and doctor profile lookups.
