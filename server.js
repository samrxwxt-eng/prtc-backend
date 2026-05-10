const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const { Pool: PgPool } = require('pg');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
const PORT = process.env.PORT || 5000;

const runtimeDataDir = process.env.VERCEL || process.env.RENDER ? '/tmp' : __dirname;
const uploadDir = path.join(runtimeDataDir, 'uploads');
const dataFile = path.join(runtimeDataDir, 'complaints.json');

const adminId = process.env.ADMIN_ID || 'admin';
const adminPassword = process.env.ADMIN_PASSWORD || 'secure235';
const adminSecret = process.env.ADMIN_TOKEN_SECRET || 'prtc-admin-secret';

const genAI = new GoogleGenerativeAI("AIzaSyDlCHgClQD5WFdHm_k2lDTkgUARdIiZFCY");

fs.mkdirSync(uploadDir, { recursive: true });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static(uploadDir));

let dbReady = false;
let dbType = 'json';
let db = null;
let dbError = null;

const hasPostgresUrl = /^postgres(?:ql)?:\/\//i.test(process.env.DATABASE_URL || '');

async function initDatabase() {
  try {
    if (hasPostgresUrl) {
      dbType = 'postgres';
      db = new PgPool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS || 10000),
        ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false }
      });

      await db.query(`
        CREATE TABLE IF NOT EXISTS complaints (
          id SERIAL PRIMARY KEY,
          ticket VARCHAR(20) NOT NULL UNIQUE,
          category VARCHAR(100) NOT NULL,
          bus_no VARCHAR(50),
          description TEXT NOT NULL,
          image_path VARCHAR(255),
          status VARCHAR(30) NOT NULL DEFAULT 'Pending',
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } else {
      dbType = 'mysql';
      db = mysql.createPool({
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'prtc_db',
        connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT_MS || 10000),
        waitForConnections: true,
        connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 5)
      });

      await db.query(`
        CREATE TABLE IF NOT EXISTS complaints (
          id INT AUTO_INCREMENT PRIMARY KEY,
          ticket VARCHAR(20) NOT NULL UNIQUE,
          category VARCHAR(100) NOT NULL,
          bus_no VARCHAR(50),
          description TEXT NOT NULL,
          image_path VARCHAR(255),
          status VARCHAR(30) NOT NULL DEFAULT 'Pending',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    }

    dbReady = true;
    dbError = null;
    console.log(`${dbType} connected`);
  } catch (err) {
    dbReady = false;
    dbType = 'json';
    dbError = err.message;
    console.log('Database unavailable, using local JSON storage.');
    console.log(err.message);
  }
}

const dbInitPromise = initDatabase();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),

  filename: (req, file, cb) => {
    const safeName = file.originalname
      .replace(/[^a-z0-9.]+/gi, '-')
      .toLowerCase();

    cb(null, `${Date.now()}-${safeName}`);
  }
});

const upload = multer({
  storage,

  limits: {
    fileSize: 5 * 1024 * 1024
  },

  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpe?g|webp|gif)$/i.test(file.mimetype)) {
      cb(null, true);
      return;
    }

    cb(new Error('Only image uploads are supported.'));
  }
});

function readLocalComplaints() {
  if (!fs.existsSync(dataFile)) return [];

  try {
    return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  } catch {
    return [];
  }
}

function writeLocalComplaints(complaints) {
  fs.writeFileSync(
    dataFile,
    JSON.stringify(complaints, null, 2)
  );
}

function makeTicket() {
  return `PRT-${Math.floor(10000 + Math.random() * 90000)}`;
}

function normalizeComplaint(row) {
  return {
    id: row.id,
    ticket: row.ticket,
    category: row.category,
    bus_no: row.bus_no || '',
    description: row.description,
    image_path: row.image_path || null,
    status: row.status || 'Pending',
    created_at: row.created_at || new Date().toISOString()
  };
}

async function getDbComplaints() {
  if (dbType === 'postgres') {
    const result = await db.query(
      'SELECT * FROM complaints ORDER BY created_at DESC'
    );
    return result.rows;
  }

  const [rows] = await db.query(
    'SELECT * FROM complaints ORDER BY created_at DESC'
  );
  return rows;
}

async function createDbComplaint(complaint) {
  if (dbType === 'postgres') {
    const result = await db.query(
      `INSERT INTO complaints
       (ticket, category, bus_no, description, image_path, status)
       VALUES ($1, $2, $3, $4, $5, 'Pending')
       RETURNING *`,
      [
        complaint.ticket,
        complaint.category,
        complaint.bus_no,
        complaint.description,
        complaint.image_path
      ]
    );
    return result.rows[0];
  }

  const [result] = await db.query(
    `INSERT INTO complaints
     (ticket, category, bus_no, description, image_path, status)
     VALUES (?, ?, ?, ?, ?, 'Pending')`,
    [
      complaint.ticket,
      complaint.category,
      complaint.bus_no,
      complaint.description,
      complaint.image_path
    ]
  );

  return {
    id: result.insertId,
    ...complaint,
    status: 'Pending'
  };
}

async function updateDbComplaintStatus(id, status) {
  if (dbType === 'postgres') {
    await db.query(
      'UPDATE complaints SET status = $1 WHERE id = $2',
      [status, id]
    );
    return;
  }

  await db.query(
    'UPDATE complaints SET status = ? WHERE id = ?',
    [status, id]
  );
}

async function deleteDbComplaint(id) {
  if (dbType === 'postgres') {
    await db.query(
      'DELETE FROM complaints WHERE id = $1',
      [id]
    );
    return;
  }

  await db.query(
    'DELETE FROM complaints WHERE id = ?',
    [id]
  );
}

function makeAdminToken() {
  const payload = Buffer.from(
    JSON.stringify({
      sub: adminId,
      role: 'admin'
    })
  ).toString('base64url');

  const signature = crypto
    .createHmac('sha256', adminSecret)
    .update(payload)
    .digest('base64url');

  return `${payload}.${signature}`;
}

function requireAdmin(req, res, next) {
  const token = (req.headers.authorization || '')
    .replace(/^Bearer\s+/i, '');

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Admin login required.'
    });
  }

  const [payload, signature] = token.split('.');

  const expectedSignature = crypto
    .createHmac('sha256', adminSecret)
    .update(payload || '')
    .digest('base64url');

  const signatureBuffer = Buffer.from(signature || '');
  const expectedBuffer = Buffer.from(expectedSignature);

  if (
    !payload ||
    !signature ||
    signatureBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    return res.status(401).json({
      success: false,
      error: 'Invalid admin session.'
    });
  }

  next();
}

/* =========================
   ADMIN LOGIN
========================= */

app.post('/api/admin/login', (req, res) => {
  const { adminId: submittedId, password } = req.body;

  if (
    submittedId === adminId &&
    password === adminPassword
  ) {
    return res.json({
      success: true,
      token: makeAdminToken(),
      adminId
    });
  }

  res.status(401).json({
    success: false,
    error: 'Invalid admin ID or password.'
  });
});

/* =========================
   HEALTH CHECK
========================= */

app.get('/api/health', async (req, res) => {
  await dbInitPromise.catch(() => {});

  res.json({
    ok: true,
    storage: dbReady ? dbType : 'json',
    databaseReady: dbReady,
    databaseError: dbReady ? null : dbError
  });
});

/* =========================
   GET COMPLAINTS
========================= */

app.get('/api/complaints', requireAdmin, async (req, res) => {
  await dbInitPromise.catch(() => {});

  if (!dbReady) {
    const complaints = readLocalComplaints()
      .map(normalizeComplaint)
      .sort(
        (a, b) =>
          new Date(b.created_at) -
          new Date(a.created_at)
      );

    return res.json(complaints);
  }

  try {
    const complaints = await getDbComplaints();
    res.json(complaints.map(normalizeComplaint));
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

/* =========================
   ADD COMPLAINT
========================= */

app.post(
  '/api/complaints',
  upload.single('photo'),
  async (req, res) => {
    await dbInitPromise.catch(() => {});

    const category = (req.body.category || '').trim();
    const busNo = (req.body.busno || '').trim();
    const description = (req.body.description || '').trim();

    if (!category || !description) {
      return res.status(400).json({
        success: false,
        error: 'Category and description are required.'
      });
    }

    const ticket = makeTicket();

    const imagePath = req.file
      ? `/uploads/${req.file.filename}`
      : null;

    if (!dbReady) {

      const complaints = readLocalComplaints();

      const complaint = normalizeComplaint({
        id: Date.now(),
        ticket,
        category,
        bus_no: busNo,
        description,
        image_path: imagePath,
        status: 'Pending',
        created_at: new Date().toISOString()
      });

      complaints.unshift(complaint);

      writeLocalComplaints(complaints);

      return res.status(201).json({
        success: true,
        ticket,
        complaint
      });
    }

    try {
      const complaint = await createDbComplaint({
        ticket,
        category,
        bus_no: busNo,
        description,
        image_path: imagePath
      });

      res.status(201).json({
        success: true,
        ticket,
        complaint: normalizeComplaint(complaint)
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message
      });
    }
  }
);

/* =========================
   UPDATE STATUS
========================= */

app.put(
  '/api/complaints/:id/status',
  requireAdmin,
  async (req, res) => {
    await dbInitPromise.catch(() => {});

    const { id } = req.params;
    const { status } = req.body;

    const allowed = [
      'Pending',
      'In Progress',
      'Resolved'
    ];

    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid status.'
      });
    }

    if (!dbReady) {

      const complaints = readLocalComplaints();

      const updated = complaints.map((complaint) =>
        String(complaint.id) === String(id)
          ? { ...complaint, status }
          : complaint
      );

      writeLocalComplaints(updated);

      return res.json({
        success: true
      });
    }

    try {
      await updateDbComplaintStatus(id, status);

      res.json({
        success: true
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message
      });
    }
  }
);

/* =========================
   DELETE COMPLAINT
========================= */

app.delete(
  '/api/complaints/:id',
  requireAdmin,
  async (req, res) => {
    await dbInitPromise.catch(() => {});

    const { id } = req.params;

    if (!dbReady) {

      const updated = readLocalComplaints().filter(
        (complaint) =>
          String(complaint.id) !== String(id)
      );

      writeLocalComplaints(updated);

      return res.json({
        success: true
      });
    }

    try {
      await deleteDbComplaint(id);

      res.json({
        success: true
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err.message
      });
    }
  }
);

/* =========================
   AI CHATBOT API
========================= */

app.post('/api/chat', async (req, res) => {

  try {

    const message = req.body.message;

    const model = genAI.getGenerativeModel({
      model: "gemini-1.5-flash"
    });

    const result = await model.generateContent(
      `You are a helpful PRTC transport assistant.
       Answer shortly and clearly.
       User question: ${message}`
    );

    const response = result.response.text();

    res.json({
      success: true,
      reply: response
    });

  } catch (error) {

    console.log(error);

    res.status(500).json({
      success: false,
      error: 'AI server error'
    });
  }
});

const frontendBuildDir = path.join(__dirname, 'prtc-frontend', 'build');

if (fs.existsSync(frontendBuildDir)) {
  app.use(express.static(frontendBuildDir));

  app.get(/^\/(?!api|uploads).*/, (req, res) => {
    res.sendFile(path.join(frontendBuildDir, 'index.html'));
  });
}

/* =========================
   ERROR HANDLER
========================= */

app.use((err, req, res, next) => {
  res.status(400).json({
    success: false,
    error: err.message || 'Request failed.'
  });
});

/* =========================
   START SERVER
========================= */

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
