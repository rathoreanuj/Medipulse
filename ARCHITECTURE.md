# Medipulse — Architecture Guide (Interview-Ready)

Medipulse is a **healthcare appointment platform** where patients book in-person or video consultations with doctors, pay online, chat in real time, and join video calls. Admins manage doctors and appointments; doctors manage their schedule and consultations.

The codebase is a **monorepo with three deployable apps**:

| App | Path | Users | Dev port |
|-----|------|-------|----------|
| Patient portal | `Medipulse-Frontend/frontend/` | Patients | 5173 |
| Admin/Doctor panel | `Medipulse-Frontend/admin/` | Admin + Doctors | 5174 |
| Backend API | `Medipulse-Backend/backend/` | All clients | 4000 |

---

## Table of Contents

1. [High-Level Architecture](#1-high-level-architecture)
2. [Architecture Diagram](#2-architecture-diagram)
3. [Request / Data Flow Diagrams](#3-request--data-flow-diagrams)
4. [Component-Wise Explanation](#4-component-wise-explanation)
5. [Database Architecture](#5-database-architecture)
6. [Authentication & Authorization Flow](#6-authentication--authorization-flow)
7. [API Flow](#7-api-flow)
8. [Important Technical Decisions](#8-important-technical-decisions)
9. [Scalability & Performance](#9-scalability--performance)
10. [Failure Handling](#10-failure-handling)
11. [Deployment Architecture](#11-deployment-architecture)
12. [Interview-Ready 1–2 Minute Answer](#12-interview-ready-12-minute-answer)
13. [Follow-Up Questions & Answers](#13-follow-up-questions--answers)

---

## 1. High-Level Architecture

The system follows a **classic three-tier architecture** with real-time capabilities:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           CLIENT LAYER                                   │
│  ┌──────────────────────┐          ┌──────────────────────────────┐     │
│  │  Patient SPA (React) │          │  Admin/Doctor SPA (React)    │     │
│  │  Browse, book, pay,  │          │  Manage doctors, appointments│     │
│  │  chat, video call    │          │  chat, video, revenue stats  │     │
│  └──────────┬───────────┘          └──────────────┬───────────────┘     │
└─────────────┼──────────────────────────────────────┼─────────────────────┘
              │  REST (axios) + Socket.IO            │
              ▼                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         BACKEND LAYER (Node.js)                          │
│  ┌─────────────────────────────────────────────────────────────────┐    │
│  │  Express REST API  (/api/user, /api/doctor, /api/admin, ...)    │    │
│  │  + Socket.IO server (chat, notifications, WebRTC signaling)     │    │
│  │  + Background jobs (reminders, revenue alerts)                  │    │
│  └─────────────────────────────────────────────────────────────────┘    │
└─────────────┬───────────────────────────────────────────────────────────┘
              │
              ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    DATA & EXTERNAL SERVICES                              │
│  MongoDB (Mongoose)  │  Stripe  │  Cloudinary  │  Gmail (Nodemailer)   │
│                      │  Google OAuth  │  Google Gemini AI               │
└─────────────────────────────────────────────────────────────────────────┘
```

**How components interact:**

- Both frontends talk to **one backend** via REST (`VITE_BACKEND_URL`) and **Socket.IO** on the same server.
- The backend is **stateless for HTTP** (JWT in headers) but **stateful for real-time** (Socket.IO rooms).
- MongoDB is the single source of truth for users, doctors, appointments, chat, reviews, and notifications.
- External services handle payments, file storage, email, AI, and OAuth — the backend orchestrates them.

---

## 2. Architecture Diagram

```mermaid
flowchart TB
    subgraph Clients["Client Layer"]
        PF["Patient Frontend<br/>(React + Vite :5173)"]
        AD["Admin/Doctor Frontend<br/>(React + Vite :5174)"]
    end

    subgraph Backend["Backend (Node.js + Express :4000)"]
        API["REST API<br/>/api/*"]
        WS["Socket.IO Server"]
        JOBS["Background Jobs<br/>(reminders, revenue)"]
        MW["Middleware<br/>CORS, rate limit, JWT auth, metrics"]
    end

    subgraph Data["Data Layer"]
        MDB[("MongoDB<br/>(Mongoose)")]
    end

    subgraph External["External Services"]
        STRIPE["Stripe<br/>(payments)"]
        CLD["Cloudinary<br/>(images)"]
        EMAIL["Gmail / Nodemailer<br/>(OTP, reminders)"]
        GOOGLE["Google OAuth<br/>(patient login)"]
        GEMINI["Google Gemini AI<br/>(symptom check, summaries)"]
    end

    PF -->|"axios REST + JWT header"| API
    AD -->|"axios REST + JWT header"| API
    PF -->|"Socket.IO"| WS
    AD -->|"Socket.IO"| WS

    API --> MW --> MDB
    WS --> MDB
    JOBS --> MDB

    API --> STRIPE
    API --> CLD
    API --> EMAIL
    API --> GOOGLE
    API --> GEMINI
    WS --> EMAIL
```

---

## 3. Request / Data Flow Diagrams

### Flow A: Patient Login (Email + OTP)

```mermaid
sequenceDiagram
    participant P as Patient Frontend
    participant B as Backend API
    participant DB as MongoDB
    participant E as Gmail (Nodemailer)

    P->>B: POST /api/user/login {email, password}
    B->>DB: Find user, bcrypt.compare(password)
    B->>DB: Save OTP + expiry (10 min)
    B->>E: Send OTP email
    B-->>P: { success, tempToken }

    P->>B: POST /api/user/verify-otp {otp, tempToken}
    B->>B: Verify tempToken (purpose: otp-verification)
    B->>DB: Validate OTP
    B->>B: Sign JWT { id: userId }
    B-->>P: { success, token }
    P->>P: localStorage.setItem('token', token)
```

### Flow B: Book Appointment (Online Payment)

```mermaid
sequenceDiagram
    participant P as Patient Frontend
    participant B as Backend API
    participant DB as MongoDB
    participant S as Stripe

    P->>B: POST /api/user/book-appointment<br/>{docId, slotDate, slotTime, paymentMode: 'online'}
    Note over B,DB: Atomic findOneAndUpdate upsert<br/>status = 'reserved'
    B-->>P: { appointmentId, amount }

    P->>B: POST /api/payment/create-payment-intent {appointmentId}
    B->>S: stripe.paymentIntents.create (INR)
    B-->>P: { clientSecret }

    P->>S: Stripe.js confirms payment
    P->>B: POST /api/payment/verify-payment<br/>{paymentIntentId, appointmentId}
    B->>S: stripe.paymentIntents.retrieve
    alt Payment succeeded
        B->>DB: status='booked', payment=true, update slots_booked
        B-->>P: { success: true }
    else Payment failed
        B->>DB: status='cancelled', free slot
        B-->>P: { success: false }
    end
```

**Cash booking** skips Stripe: `book-appointment` immediately sets `status: 'booked'`.

### Flow C: Real-Time Chat

```mermaid
sequenceDiagram
    participant P as Patient
    participant D as Doctor
    participant WS as Socket.IO
    participant DB as MongoDB
    participant E as Email

    P->>WS: join-room {appointmentId, token}
    WS->>DB: Verify appointment.userId === patient
    WS-->>P: joined

    P->>WS: send-message {message}
    WS->>DB: Save to chat collection
    WS->>WS: Broadcast new-message to room
    WS->>E: Email notification to doctor (async)
    WS->>WS: Push notification-created to doctor room
```

### Flow D: Video Consultation (WebRTC)

```mermaid
sequenceDiagram
    participant P as Patient
    participant D as Doctor
    participant B as Backend REST
    participant WS as Socket.IO

    P->>B: POST /api/video/join-room {appointmentId}
    B->>B: Validate JWT + appointment ownership
    B-->>P: { videoRoomId }

    P->>WS: join-video-room
    D->>WS: join-video-room
    Note over P,D: WebRTC signaling via Socket.IO
    P->>WS: video-offer
    WS->>D: video-offer
    D->>WS: video-answer
    WS->>P: video-answer
    Note over P,D: ICE candidates exchanged
    Note over P,D: Peer-to-peer video stream (browser WebRTC)

    D->>B: POST /api/video/generate-summary
    B->>B: Google Gemini AI → consultation summary
    B->>DB: Save summary on appointment
```

---

## 4. Component-Wise Explanation

### Frontend — Patient SPA (`Medipulse-Frontend/frontend/`)

| Component | Responsibility |
|-----------|----------------|
| `App.jsx` + React Router | Page routing (Home, Doctors, Appointment, Chat, Video, etc.) |
| `AppContext.jsx` | Global state: doctors list, user profile, notifications, Socket.IO |
| Pages (`Login`, `Appointment`, `Chat`, `VideoConsultation`, etc.) | Feature UI + direct axios calls to backend |
| `StripeCheckout.jsx` | Stripe payment UI for appointments/subscriptions |
| `SymptomChecker.jsx` | AI symptom triage modal (calls Gemini via backend) |

**Pattern:** React Context for state, axios per page (no centralized API client in active use).

### Frontend — Admin/Doctor SPA (`Medipulse-Frontend/admin/`)

| Component | Responsibility |
|-----------|----------------|
| `App.jsx` | Auth gate: no token → Login only |
| `AdminContext.jsx` | Admin token, appointments, doctors, dashboard, notifications |
| `DoctorContext.jsx` | Doctor token, appointments, profile, notifications |
| `Sidebar.jsx` | Role-based navigation (`aToken` → admin links, `dToken` → doctor links) |
| Admin pages | Add/manage doctors, view all appointments, revenue analytics |
| Doctor pages | Appointments, profile, chat, video, subscription plan |

**Key design choice:** Admin and doctor share **one SPA** but use **separate JWT tokens and contexts**.

### Backend — Express API (`Medipulse-Backend/backend/`)

| Layer | Files | Responsibility |
|-------|-------|----------------|
| Entry | `server.js` | Bootstrap: DB, Cloudinary, HTTP + Socket.IO, jobs, graceful shutdown |
| App factory | `app/createExpressApp.js` | Mount routes, CORS, rate limiting, metrics |
| Routes | `routes/*.js` | URL → controller mapping |
| Controllers | `controllers/*.js` | Business logic, validation, external service calls |
| Middleware | `middleware/*.js` | JWT auth (`authUser`, `authDoctor`, `authAdmin`), multer, rate limits |
| Models | `models/*.js` | Mongoose schemas |
| Services | `services/*.js` | Email, notifications (reusable logic) |
| Jobs | `jobs/*.js` | Interval-based background tasks |
| Socket | `socket/registerSocketHandlers.js` | Real-time chat, notifications, WebRTC signaling |

### External Services

| Service | Used for |
|---------|----------|
| **MongoDB** | All persistent data |
| **Stripe** | Appointment payments (INR), subscriptions (USD) |
| **Cloudinary** | Profile/doctor image uploads |
| **Gmail/Nodemailer** | OTP, password reset, reminders, chat alerts, contact form |
| **Google OAuth** | Patient sign-in (verify ID token server-side) |
| **Google Gemini** | Symptom checker, post-consultation AI summary |

---

## 5. Database Architecture

MongoDB with **7 collections**. Relationships use **string IDs** (no Mongoose `ref`/`populate`). Appointments **denormalize** `userData` and `docData` snapshots at booking time.

```mermaid
erDiagram
    USER ||--o{ APPOINTMENT : books
    DOCTOR ||--o{ APPOINTMENT : receives
    APPOINTMENT ||--o| REVIEW : "one review max"
    APPOINTMENT ||--o{ CHAT : "messages in"
    USER ||--o{ NOTIFICATION : receives
    DOCTOR ||--o{ NOTIFICATION : receives

    USER {
        string _id PK
        string email UK
        string password "bcrypt hashed"
        string plan "free | premium"
        string googleId
        string otp
    }

    DOCTOR {
        string _id PK
        string email UK
        string speciality
        number fees
        object slots_booked "date -> [times]"
        string plan "free | pro"
        number averageRating
    }

    APPOINTMENT {
        string _id PK
        string userId FK
        string docId FK
        string slotDate
        string slotTime
        object userData "snapshot"
        object docData "snapshot"
        string status "reserved | booked | cancelled"
        boolean payment
        string paymentMode "cash | online"
        string consultationType "in-person | video"
        string videoRoomId
        object consultationSummary
    }

    REVIEW {
        string appointmentId UK
        string userId
        string docId
        number rating "1-5"
        string comment
    }

    CHAT {
        string appointmentId
        string senderId
        string senderType "user | doctor"
        string message
    }

    NOTIFICATION {
        string recipientType "user | doctor | admin"
        string recipientId
        string type
        boolean isRead
    }

    ANALYTICS_EVENT {
        string category "api | auth"
        string endpoint
        boolean success
    }
```

**Important indexes:**

- `appointment`: unique partial index on `(docId, slotDate, slotTime)` where `status = 'booked'` — prevents double booking
- `review`: unique `appointmentId` — one review per appointment
- `doctor`: index on `speciality`, `available`

**Doctor slot management:** `doctor.slots_booked` is a nested object `{ "day_month_year": ["10:00 AM", "11:00 AM"] }` updated when appointments are booked/cancelled.

---

## 6. Authentication & Authorization Flow

### Three roles, three tokens, three middlewares

| Role | Login endpoint | Token header | Middleware | Payload |
|------|----------------|--------------|------------|---------|
| **Patient** | `/api/user/login` → OTP → `/api/user/verify-otp` | `token` | `authUser.js` | `{ id: userId }` |
| **Doctor** | `/api/doctor/login` | `dtoken` | `authDoctor.js` | `{ id: docId }` |
| **Admin** | `/api/admin/login` | `atoken` | `authAdmin.js` | `ADMIN_EMAIL + ADMIN_PASSWORD` string |

### Patient auth (most complex)

1. **Register/Login** → credentials validated → 6-digit OTP emailed → short-lived `tempToken` returned
2. **Verify OTP** → if valid → long-lived JWT issued → stored in `localStorage` as `token`
3. **Google OAuth** → frontend gets Google ID token → `/api/user/google-auth` verifies server-side → JWT issued directly (no OTP)
4. **Password reset** → email with reset link/token → `/api/user/reset-password`

### Authorization model

This is **role-based access control (RBAC) via route-level middleware**, not a permission matrix:

- Patient routes check `authUser` → sets `req.body.userId` from JWT
- Doctor routes check `authDoctor` → sets `req.body.docId`
- Admin routes check `authAdmin` → validates admin JWT
- Socket handlers re-verify JWT on `join-room`, `join-video-room`, etc.
- Controllers additionally check ownership (e.g., cancel appointment only if `appointment.userId === userId`)

**No server-side sessions** — fully stateless JWT. Token expiry errors on profile fetch trigger logout on the frontend.

---

## 7. API Flow

Generic request lifecycle:

```
Patient clicks "Book Appointment"
        │
        ▼
┌──────────────────────────────────────────────────┐
│ 1. FRONTEND (Appointment.jsx)                    │
│    axios.post(backendUrl + '/api/user/book-...') │
│    headers: { token: localStorage.getItem(...) } │
└──────────────────────┬───────────────────────────┘
                       ▼
┌──────────────────────────────────────────────────┐
│ 2. EXPRESS MIDDLEWARE CHAIN                      │
│    CORS → express.json() → globalLimiter         │
│    → apiMetricsTracker → authUser (JWT verify)   │
└──────────────────────┬───────────────────────────┘
                       ▼
┌──────────────────────────────────────────────────┐
│ 3. ROUTE → CONTROLLER                            │
│    userRoute.js → userController.bookAppointment │
│    Business logic + MongoDB operations           │
└──────────────────────┬───────────────────────────┘
                       ▼
┌──────────────────────────────────────────────────┐
│ 4. RESPONSE                                      │
│    res.json({ success: true/false, ...data })    │
│    (metrics middleware logs to analyticsEvent)   │
└──────────────────────┬───────────────────────────┘
                       ▼
┌──────────────────────────────────────────────────┐
│ 5. FRONTEND handles response                     │
│    success → toast + redirect                    │
│    failure → show error message                  │
└──────────────────────────────────────────────────┘
```

**Response convention:** Almost all endpoints return `{ success: boolean, message: string, ...data }` — the frontend checks `data.success`.

---

## 8. Important Technical Decisions

| Decision | Why |
|----------|-----|
| **Two separate React SPAs** | Patient and admin/doctor have very different UX; separate deploys and bundles keep each app lean |
| **Express + MongoDB** | Fast to build, flexible schema for healthcare data (embedded snapshots, slot objects) |
| **JWT in custom headers** (`token`, `dtoken`, `atoken`) | Simple role separation without a unified auth service; each role has its own middleware |
| **OTP email verification** | Extra security layer for patient accounts beyond password |
| **Atomic slot reservation** (`findOneAndUpdate` upsert) | Prevents race conditions when two users book the same slot |
| **Denormalized userData/docData in appointments** | Avoids joins/populate; appointment record is self-contained even if profile changes later |
| **Socket.IO on same server as REST** | Single deployment, shared auth logic, real-time chat + notifications + WebRTC signaling |
| **WebRTC peer-to-peer (not a video SaaS)** | Lower cost; backend only does signaling, media goes directly between browsers |
| **Stripe Payment Intents** | Industry-standard online payments with server-side verification |
| **Cloudinary for images** | Offloads file storage/CDN; backend uses multer temporarily then uploads |
| **Interval-based jobs (not node-cron)** | Simple reminder/revenue tasks without extra infrastructure |
| **React Context (not Redux)** | App size doesn't warrant Redux; contexts split by role (patient/admin/doctor) |

---

## 9. Scalability & Performance

**What's already in place:**

| Optimization | Where |
|--------------|-------|
| MongoDB indexes | `appointment` (userId, docId, date, unique slot), `doctor` (speciality, available), `review`, `notification` |
| Rate limiting | Global: 300 req/15min (prod); Auth: 15 req/15min; Payment: 20 req/hour |
| Atomic booking | `findOneAndUpdate` upsert prevents double-booking race conditions |
| Partial unique index | Only `booked` appointments block a slot (reserved slots can expire) |
| Denormalized data | Appointments carry user/doctor snapshots — fewer DB reads at display time |
| Cloudinary CDN | Images served from CDN, not backend disk |
| WebRTC P2P | Video traffic doesn't go through backend servers |
| Background job batching | Reminder job processes max 200 candidates per run |
| Render keep-alive ping | Prevents free-tier cold starts (every 14 min) |

**How you'd scale (interview talking points):**

- **Horizontal scaling:** Run multiple backend instances behind a load balancer; use **sticky sessions** or a **Redis adapter for Socket.IO** so WebSocket connections work across instances
- **Database:** MongoDB replica set for reads; shard by `userId` or `docId` if data grows large
- **Background jobs:** Move interval jobs to a dedicated worker (Bull/BullMQ + Redis) or a cron service
- **Caching:** Redis cache for `/api/doctor/list` (high read, low write)
- **CDN:** Frontends already deployable to Vercel with edge caching
- **File uploads:** Already offloaded to Cloudinary

---

## 10. Failure Handling

| Scenario | Handling |
|----------|----------|
| **Invalid/missing JWT** | Middleware returns `{ success: false, message: 'Not Authorized...' }`; frontend clears token on 401 |
| **Payment fails** | `verifyPayment` cancels appointment, frees doctor slot, returns failure message |
| **Slot already taken** | Atomic upsert + status check returns `'Slot Not Available'` |
| **Doctor unavailable** | Checked at booking and payment-intent creation |
| **OTP expired** | `verifyOtp` returns `'Session expired. Please login again.'` |
| **Duplicate email** | Registration catches MongoDB error code `11000` |
| **Rate limit exceeded** | Returns `{ success: false, message: 'Too many requests...' }` |
| **Socket auth failure** | Emits `'error'` event to client |
| **API errors** | Controller-level `try/catch` → log via `logger.js` → `{ success: false, message }` |
| **Metrics write failure** | Logged as warning; doesn't block the request |
| **Graceful shutdown** | `server.js` handles SIGINT/SIGTERM: clears timers, closes Socket.IO, HTTP server, MongoDB |

**What's NOT present (be honest if asked):**

- No global Express error handler middleware
- No automatic retry logic for external API calls (Stripe, Gemini, email)
- Most error responses use HTTP 200 with `success: false` in the body (not semantic status codes)

---

## 11. Deployment Architecture

```mermaid
flowchart LR
    subgraph Vercel["Vercel (or Render)"]
        PF["Patient SPA<br/>medipulse-frontend"]
        AD["Admin SPA<br/>medipulse-admin"]
    end

    subgraph Render["Render"]
        BE["Backend API + Socket.IO<br/>medipulse-backend.onrender.com"]
    end

    subgraph Cloud["Managed Services"]
        MDB[("MongoDB Atlas")]
        STRIPE["Stripe"]
        CLD["Cloudinary"]
        GMAIL["Gmail SMTP"]
        GEMINI["Google Gemini API"]
    end

    PF -->|"HTTPS REST + WSS"| BE
    AD -->|"HTTPS REST + WSS"| BE
    BE --> MDB
    BE --> STRIPE
    BE --> CLD
    BE --> GMAIL
    BE --> GEMINI
    BE -->|"keep-alive ping every 14min"| BE
```

| Component | Deploy target | Config |
|-----------|---------------|--------|
| Patient frontend | Vercel / Render | `frontend/vercel.json` — SPA rewrite to `/` |
| Admin frontend | Vercel / Render | `admin/vercel.json` — same pattern |
| Backend | Render (primary) or Vercel | `backend/vercel.json` routes to `server.js` |
| MongoDB | MongoDB Atlas (via `MONGODB_URI`) | Database name: `Medipulse` |

**Environment variables** (from `.env.example`): `MONGODB_URI`, `JWT_SECRET`, `STRIPE_SECRET_KEY`, `CLOUDINARY_*`, `EMAIL_USER/PASS`, `GOOGLE_CLIENT_ID`, `GEMINI_API_KEY`, `ADMIN_EMAIL/PASSWORD`, etc.

**CORS** whitelists Render URLs and localhost dev ports (`config/corsConfig.js`).

**No Docker** in the repo — deployment is platform-native (Vercel/Render).

---

## 12. Interview-Ready 1–2 Minute Answer

> **"Medipulse is a full-stack healthcare appointment platform I built with the MERN stack — React frontends, Node/Express backend, and MongoDB."**
>
> **"Architecturally, it's three separate apps: a patient portal for browsing doctors and booking appointments, an admin/doctor panel for managing the platform, and a single Node.js backend that serves both via REST APIs and Socket.IO for real-time features."**
>
> **"Patients can book in-person or video consultations, pay via Stripe, chat with their doctor in real time, and join peer-to-peer video calls using WebRTC signaling through our Socket.IO server. We also integrated Google Gemini for an AI symptom checker and consultation summaries."**
>
> **"For auth, we use JWT tokens — separate tokens for patients, doctors, and admins — with email OTP verification for patients and Google OAuth as an alternative login. Authorization is enforced through role-specific middleware on every protected route."**
>
> **"On the data side, MongoDB stores seven collections. Appointments denormalize patient and doctor snapshots at booking time, and we use an atomic upsert with a partial unique index to prevent double-booking the same doctor slot."**
>
> **"For reliability, we have rate limiting, background jobs for appointment reminders, API metrics tracking, and graceful server shutdown. The frontends deploy to Vercel, the backend to Render, and we use Cloudinary for images and Gmail for transactional email."**

*(~90 seconds at a natural pace)*

---

## 13. Follow-Up Questions & Answers

**Q: Why two frontends instead of one?**
> The patient and admin/doctor experiences are completely different — public marketing + booking vs. internal dashboards. Separate SPAs mean smaller bundles, independent deployments, and cleaner separation of concerns.

**Q: Why MongoDB over SQL?**
> Flexible schema works well for nested data like `slots_booked` (date → time array) and denormalized appointment snapshots. We didn't need complex joins — most queries are by userId, docId, or appointmentId.

**Q: How do you prevent double booking?**
> We use `findOneAndUpdate` with upsert on `(docId, slotDate, slotTime)` where status isn't `'booked'`, plus a partial unique index on booked appointments. Only one user can hold a slot at a time.

**Q: Why JWT instead of sessions?**
> Stateless auth scales horizontally — any backend instance can verify the token without a shared session store. Trade-off: can't revoke tokens server-side without a blocklist (we rely on expiry).

**Q: How does real-time chat work?**
> Socket.IO rooms per appointment. When a message is sent, it's persisted to MongoDB, broadcast to the room, and a notification + email is sent to the other party.

**Q: How does video calling work without Twilio/Zoom?**
> Browser WebRTC for peer-to-peer media. The backend only handles signaling (offer/answer/ICE candidates) via Socket.IO. This keeps costs low but means no recording or TURN server for strict NAT environments.

**Q: What happens if payment fails after slot reservation?**
> The verify endpoint checks Stripe's payment status. On failure, it marks the appointment cancelled and removes the slot from the doctor's `slots_booked`.

**Q: How would you scale this to 100K users?**
> Horizontal backend scaling with a Redis adapter for Socket.IO, MongoDB replica sets, Redis caching for doctor listings, move background jobs to a dedicated worker queue, and add a TURN server for video reliability.

**Q: What security measures do you have?**
> bcrypt password hashing, email OTP, JWT auth, role-based middleware, rate limiting on auth and payment endpoints, CORS whitelist, server-side Google token verification, and ownership checks in controllers.

**Q: Why denormalize user/doctor data in appointments?**
> At booking time we snapshot the profile so the appointment record stays accurate even if the doctor changes their fees or the patient updates their name later. Avoids populate/joins on every appointment fetch.

**Q: What's the biggest architectural limitation?**
> Background jobs run in-process with `setInterval` — if the server restarts, timing resets. For production at scale, I'd move these to a job queue like Bull with Redis. Also, WebRTC without a TURN server can fail behind certain firewalls.

**Q: Why Context API instead of Redux?**
> The app has moderate state complexity split by role. Context providers (`AppContext`, `AdminContext`, `DoctorContext`) handle auth, notifications, and shared data without Redux boilerplate.

---

This guide reflects the **actual codebase**. If an interviewer asks about something not listed here (Redis, microservices, Kubernetes, etc.), say honestly that the current architecture doesn't include it and explain how you'd add it.
