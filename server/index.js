import express from 'express';
import cors from 'cors';
import compression from 'compression';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { query, getClient, testConnection, createNewTables, waitForDbReady } from './db.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Global error handlers to prevent crashes
process.on('unhandledRejection', (reason, promise) => {
  console.error('🔥 Unhandled Promise Rejection:', reason);
  // do NOT call process.exit() — let Render keep the process alive
});

process.on('uncaughtException', (err) => {
  console.error('🔥 Uncaught Exception:', err.message);
  // do NOT call process.exit()
});

// Multer for file uploads
import multer from 'multer';

// Setup upload directory
const uploadDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + '-' + file.originalname);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  // Message attachments are photos/PDFs only. Rejecting html/svg/scripts prevents
  // an uploaded file from being served same-origin and executing as stored XSS.
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
    if (allowed.includes(file.mimetype)) return cb(null, true);
    cb(new Error('Unsupported file type. Only images and PDFs are allowed.'));
  }
});
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { seed } from './seed.js';
import { hashPassword, comparePassword, signToken, requireAuth, requireAdmin, requireSuperAdmin, requireRole, effectiveRole } from './auth.js';
import { buildXlsx, STYLE, colName } from './xlsx.js';
import { registerListExports, listWorkbookJson } from './listExports.js';
import { registerAccountingOverview } from './accountingOverview.js';
import { cubicLineError, withCubicKeys, cubicKeys, lineAmountOf, isPerLoad, perLoadAmount, derivedUnitCost } from './cubic.js';
// The SAME module src/app/lib/payslipPrint.ts reads, so the exported breakdown and the printed
// payslip cannot disagree. Plain .js outside src/ precisely so both sides can import it.
import { payrollBand, payslipEarnings, payslipDeductions, adjustmentsOf } from '../shared/payrollLines.js';
import { createSalesOrder, createPurchaseOrder } from './order-service.js';
import { sendEmailToAdminsNewRequest, sendEmailToApplicant } from './email.js';

// One place to turn a thrown error into a client response. A bare
// `res.status(500).json({ error: err.message })` leaks raw Postgres text —
// constraint, table and column names — to the client, and reports plain bad
// input (a nonexistent FK, a missing required field, a non-numeric id) as a
// 500 instead of a 4xx. This maps the pg error codes we actually hit to clean
// statuses with a GENERIC message, logs the real error server-side, and only
// ever returns a non-generic message for a validation error we raised ourselves
// (err.statusCode set) — never the database's own words.
//   23505 unique_violation      -> 409  (duplicate)
//   23503 foreign_key_violation -> 400  (references something that doesn't exist)
//   23502 not_null_violation    -> 400  (a required field was missing)
//   22P02 invalid_text_repr     -> 400  (bad id / non-numeric where a number was needed)
//   23514 check_violation       -> 400  (a value outside its allowed set)
// Anything else is an unexpected server fault: 500 with "Something went wrong".
function sendDbError(res, err, context) {
  if (context) console.error(`${context}:`, err); else console.error(err);
  // A guard we raised on purpose (e.statusCode + a safe, human message) passes through as-is.
  if (err && err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message || 'Request could not be completed' });
  }
  switch (err && err.code) {
    case '23505': return res.status(409).json({ error: 'That record already exists' });
    case '23503': return res.status(400).json({ error: 'References a record that does not exist' });
    case '23502': return res.status(400).json({ error: 'A required field is missing' });
    case '22P02': return res.status(400).json({ error: 'Invalid value or identifier' });
    case '23514': return res.status(400).json({ error: 'A value is not allowed' });
    default:      return res.status(500).json({ error: 'Something went wrong' });
  }
}

// A tiny in-process rate limiter for the PUBLIC, unauthenticated register route. Without it an
// attacker can hammer POST /api/auth/register to flood admins with notification emails and pile up
// admin_approval_requests rows. Keyed per client IP over a sliding window; in-process state is
// enough for the single-Pi deployment (no external store / dependency). Not for authenticated
// routes — those are already gated by role.
const REGISTER_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const REGISTER_MAX = 5;                     // attempts per IP per window
const registerHits = new Map();             // ip -> number[] (timestamps within the window)
function registerRateLimit(req, res, next) {
  const ip = req.ip || (req.headers && req.headers['x-forwarded-for']) || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (registerHits.get(ip) || []).filter(t => now - t < REGISTER_WINDOW_MS);
  if (recent.length >= REGISTER_MAX) {
    return res.status(429).json({ error: 'Too many sign-up attempts. Please try again later.' });
  }
  recent.push(now);
  registerHits.set(ip, recent);
  // Opportunistic prune so the map can't grow without bound across many distinct IPs.
  if (registerHits.size > 5000) {
    for (const [k, v] of registerHits) { if (!v.some(t => now - t < REGISTER_WINDOW_MS)) registerHits.delete(k); }
  }
  next();
}

// OPT-IN pagination for the ERP list endpoints. Returns a `LIMIT/OFFSET` fragment + params ONLY
// when the caller explicitly asks (limit, offset, or page) — otherwise it returns an empty
// fragment and the query is unchanged, so the endpoint still returns the FULL array. This matters:
// the current frontend derives revenue/expense KPIs, per-project spend, NavBadge counts, and the
// NEXT PO/SO number by reducing/scanning the whole list client-side, so a silent default cap would
// corrupt those (and cause duplicate document numbers). Callers that want a page pass ?limit=&
// offset= (or ?page=, 1-based); everyone else is untouched. `startIndex` is the next positional
// placeholder ($N) after the query's existing params.
function pageClause(req, startIndex) {
  const q = req.query || {};
  const rawLimit = parseInt(q.limit, 10);
  const rawOffset = parseInt(q.offset, 10);
  const rawPage = parseInt(q.page, 10);
  if (!Number.isFinite(rawLimit) && !Number.isFinite(rawOffset) && !Number.isFinite(rawPage)) {
    return { sql: '', params: [] }; // no pagination requested → unchanged, full-array behaviour
  }
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 100, 1), 1000);
  let offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
  if (Number.isFinite(rawPage) && rawPage > 0) offset = (rawPage - 1) * limit;
  return { sql: ` LIMIT $${startIndex} OFFSET $${startIndex + 1}`, params: [limit, offset] };
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(compression()); // gzip/brotli text responses (JS/CSS/JSON) — ~3-4x smaller over the wire
// 5mb, not the 100kb default: scanned certificates of registration are stored as base64
// data URLs and a legible A4 scan exceeds 100kb easily. Note this also makes the per-route
// size guards (e.g. the signature routes' 2M-character check) reachable — under the default
// limit express rejected those payloads with a 413 before any handler ran.
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Add CSP headers to allow frontend connections
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com; " +
    "img-src 'self' data: blob: https://*.tile.openstreetmap.org; " +
    "connect-src 'self' ws: wss: http://localhost:3000 https://localhost:3000; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "object-src 'none'; " +
    "media-src 'self'; " +
    "frame-src 'self' https://www.openstreetmap.org;"
  );
  next();
});

// Smart cache middleware
app.use((req, res, next) => {
  // Never cache auth routes or mutations
  if (
    req.method !== 'GET' ||
    req.path.includes('/auth') ||
    req.path.includes('/login') ||
    req.path.includes('/logout')
  ) {
    res.setHeader('Cache-Control', 
      'no-store, no-cache, must-revalidate');
    return next();
  }

  // Cache GPS data for 15 seconds
  if (req.path.includes('/gps') || 
      req.path.includes('/location') ||
      req.path.includes('/tracking')) {
    res.setHeader('Cache-Control', 
      'private, max-age=15, stale-while-revalidate=10');
    return next();
  }

  // Fleet/vehicle data: never cache — user-edited CRUD must reflect changes
  // immediately (was max-age=60, which showed stale data after add/edit/delete).
  if (req.path.includes('/fleet') ||
      req.path.includes('/vehicle')) {
    res.setHeader('Cache-Control',
      'no-store, no-cache, must-revalidate');
    return next();
  }

  // General business data (orders, sales orders, inventory, transactions): never
  // cache. These are CRUD lists; HTTP caching made adds/deletes not show up on
  // reload for ~30s (was max-age=30, stale-while-revalidate=15).
  res.setHeader('Cache-Control',
    'no-store, no-cache, must-revalidate');
  next();
});

// Performance timing middleware — dev only. In production this logged every request
// (incl. the 1 Hz GPS pings) synchronously to stdout on the hot path.
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      console.log(`🚀 ${req.method} ${req.path} - ${res.statusCode} - ${duration}ms`);
      if (duration > 1000) {
        console.warn(`⚠️  SLOW RESPONSE: ${req.method} ${req.path} took ${duration}ms`);
      }
    });
    next();
  });
}

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).send('ok');
});

// Test endpoint for frontend connectivity
app.get('/api/test', (req, res) => {
  res.json({ 
    message: 'API is working!', 
    timestamp: new Date().toISOString(),
    port: PORT 
  });
});

// Environment health check
app.get('/health/env', (req, res) => {
  const envStatus = {
    DATABASE_URL: !!process.env.DATABASE_URL,
    NODE_ENV: !!process.env.NODE_ENV,
    SUPER_ADMIN_OWNER_EMAIL: !!process.env.SUPER_ADMIN_OWNER_EMAIL,
    SUPER_ADMIN_DEVELOPER_EMAIL: !!process.env.SUPER_ADMIN_DEVELOPER_EMAIL,
    SUPER_ADMIN_EMAILS: !!process.env.SUPER_ADMIN_EMAILS,
    SUPER_ADMIN_OWNER_PASSWORD: !!process.env.SUPER_ADMIN_OWNER_PASSWORD,
    SUPER_ADMIN_DEVELOPER_PASSWORD: !!process.env.SUPER_ADMIN_DEVELOPER_PASSWORD,
    JWT_SECRET: !!process.env.JWT_SECRET,
    SESSION_SECRET: !!process.env.SESSION_SECRET,
    SMTP_HOST: !!process.env.SMTP_HOST,
    SMTP_PORT: !!process.env.SMTP_PORT,
    SMTP_USER: !!process.env.SMTP_USER,
    SMTP_PASS: !!process.env.SMTP_PASS
  };
  
  // Check for critical missing vars
  const criticalMissing = [];
  if (!envStatus.DATABASE_URL) criticalMissing.push('DATABASE_URL');
  if (!envStatus.SUPER_ADMIN_OWNER_EMAIL && !envStatus.SUPER_ADMIN_DEVELOPER_EMAIL) criticalMissing.push('SUPER_ADMIN_EMAIL');
  
  if (criticalMissing.length > 0) {
    console.error('❌ CRITICAL: Missing environment variables:', criticalMissing);
  }
  
  res.json(envStatus);
});

// [removed] GET /health/super-admin-status — publicly leaked super-admin emails (security fix)

// Email test endpoint (protected)
app.post('/health/test-email', async (req, res) => {
  try {
    const { sendEmailToAdminsNewRequest } = await import('./email.js');
    
    await sendEmailToAdminsNewRequest('test@example.com', 'Test Applicant');
    
    res.json({
      success: true,
      message: 'Test email sent successfully'
    });
  } catch (error) {
    console.error('Test email failed:', error.message);
    res.status(500).json({
      success: false,
      error: error.message,
      message: 'Failed to send test email'
    });
  }
});

// [removed] GET /health/auth-debug — allowed account enumeration by email (security fix)

// [removed] GET /debug/users — publicly dumped every user account (security fix)

// [removed] POST /emergency-create-admin — let anyone create/upgrade a super-admin with no auth (security fix)

// Auto-migration: create new tables if they don't exist
async function runMigrations() {
  try {
    // Create sales_orders table
    await query(`
      CREATE TABLE IF NOT EXISTS sales_orders (
        id TEXT PRIMARY KEY,
        so_number TEXT NOT NULL UNIQUE,
        client TEXT NOT NULL,
        description TEXT NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_date DATE NOT NULL,
        delivery_date DATE NOT NULL,
        assigned_assets TEXT[] DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log('✅ sales_orders table ready');

    // Create inventory table
    await query(`
      CREATE TABLE IF NOT EXISTS inventory (
        id TEXT PRIMARY KEY,
        item_code TEXT NOT NULL UNIQUE,
        item_name TEXT NOT NULL,
        description TEXT,
        quantity NUMERIC(10,2) NOT NULL DEFAULT 0,
        unit TEXT NOT NULL DEFAULT 'pieces',
        reorder_level NUMERIC(10,2) NOT NULL DEFAULT 10,
        unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
        location TEXT,
        supplier TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log('✅ inventory table ready');
    // A per-load cubic line is costed per cu.m. as amount / total cubic (1,923.076923...), so the cost needs more than 2
    // decimals for the stock value (qty x cost) to come back to the line amount. Widening only; existing values keep.
    await query(`DO $$ BEGIN
      IF (SELECT numeric_scale FROM information_schema.columns WHERE table_name = 'inventory' AND column_name = 'unit_cost') < 6 THEN
        ALTER TABLE inventory ALTER COLUMN unit_cost TYPE NUMERIC(14,6);
      END IF;
    END $$`);

    // Create miscellaneous table
    await query(`
      CREATE TABLE IF NOT EXISTS miscellaneous (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        transaction_date DATE NOT NULL,
        category TEXT NOT NULL DEFAULT 'other',
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log('✅ miscellaneous table ready');

    // Alter purchase_orders: drop old status constraint and add new one with RECEIVED, PAID
    // and 'cancelled'. Logistics owns the tail of this lifecycle once an admin approves:
    //   approved --> in-progress --> RECEIVED    (terminal; RECEIVED is what counts as an expense)
    //           \-------------------> cancelled  (terminal)
    // 'in-progress' predates this and meant nothing — it now means "ongoing delivery".
    // A PO now clears two gates before it is 'approved' (Section C — #12): Purchasing raises it
    // ('pending', awaiting Accounting), Accounting reviews it ('accounting-approved', awaiting
    // Admin), Admin approves it ('approved', → Warehouse for delivery). A refusal at either gate
    // sends it back to Purchasing as 'rejected', who revise and resubmit (→ 'pending').
    //   pending --> accounting-approved --> approved --> in-progress --> RECEIVED  (terminal)
    //      \-------------\--------------------> rejected --> (resubmit) --> pending
    //                                        \--> cancelled (terminal)
    try {
      await query(`ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_status_check`);
      await query(`ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_status_check CHECK (status IN ('pending', 'accounting-approved', 'rejected', 'approved', 'in-progress', 'partially-received', 'RECEIVED', 'PAID', 'completed', 'cancelled'))`);
      console.log('✅ purchase_orders status constraint updated (added accounting-approved, rejected, partially-received)');
    } catch (err) {
      console.log('ℹ️ purchase_orders constraint update skipped:', err.message);
    }

    // The accounting review of a PO (Section C — #12). Distinct from the free-text reviewed_by,
    // which is create-form text the printout falls back on: these three are stamped ONLY by the
    // accounting-review route and name the real reviewer (→ accounting_accounts for a signature).
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS po_reviewed_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS po_reviewed_by_id INTEGER`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS po_reviewed_at TIMESTAMPTZ`);
      console.log('✅ purchase_orders accounting-review columns ready');
    } catch (err) {
      console.log('ℹ️ purchase_orders accounting-review columns skipped:', err.message);
    }

    // Who confirmed each step of the delivery, and when. Mirrors the approved_by/approved_at
    // naming already on this table. Without these, marking an order received would record the
    // fact but not the accountability.
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS in_transit_at TIMESTAMPTZ`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS in_transit_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS received_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS delivery_notes TEXT`);
      // What the receipt actually put onto the shelf, recorded AT the moment of receipt. This
      // was previously computed, returned once in the PUT response and thrown away — so the
      // delivery receipt could only ever be printed from that one response, and the resulting
      // stock figure was unreconstructable afterwards (production withdraws move it).
      //
      // NULL and '[]' mean different things and the document says so: NULL is "received before
      // this was recorded" (the two live orders), '[]' is "recorded, and nothing was an
      // inventory item" (a hand-raised order). Printing "nothing was added" for a NULL would
      // be a lie — both live orders did add stock.
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS received_lines JSONB`);
      console.log('✅ purchase_orders logistics/delivery columns ready');
    } catch (err) {
      console.log('ℹ️ purchase_orders delivery columns skipped:', err.message);
    }

    // The printed order names four people; approved_by/prepared_by hold display NAMES, which
    // cannot be joined back to an account for a signature. These ids close that gap.
    // processed_* is the purchasing employee who turned the request into an order — previously
    // squeezed into prepared_by, which the document now uses for the requesting employee.
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_by_id TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS processed_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS processed_by_id INTEGER`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ`);
      // One-time backfill for orders approved before the id existed. Idempotent via IS NULL;
      // matches on name, the only link those rows have.
      const bf = await query(
        `UPDATE purchase_orders po SET approved_by_id = u.id
           FROM users u
          WHERE po.approved_by_id IS NULL AND po.approved_by IS NOT NULL AND u.name = po.approved_by`
      );
      if (bf.rowCount) console.log(`✅ purchase_orders approved_by_id backfilled (${bf.rowCount} row(s))`);
      console.log('✅ purchase_orders signatory columns ready');
    } catch (err) {
      console.log('ℹ️ purchase_orders signatory columns skipped:', err.message);
    }

    // Add order_type column to distinguish Sales Orders from Purchase Orders
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS order_type VARCHAR(10) DEFAULT NULL`);
      console.log('✅ purchase_orders order_type column added');
    } catch (err) {
      console.log('ℹ️ purchase_orders order_type column already exists:', err.message);
    }

    // Alter sales_orders: ensure PAID status is allowed
    try {
      await query(`ALTER TABLE sales_orders DROP CONSTRAINT IF EXISTS sales_orders_status_check`);
      await query(`ALTER TABLE sales_orders ADD CONSTRAINT sales_orders_status_check CHECK (status IN ('pending', 'rejected', 'approved', 'in-progress', 'PAID', 'completed', 'Assigned', 'Picked Up', 'In Transit', 'Delivered'))`);
      console.log('✅ sales_orders status constraint set (includes rejected + PAID + delivery statuses)');
    } catch (err) {
      console.log('ℹ️ sales_orders constraint update skipped:', err.message);
    }

    // [removed] Fleet/GPS/Delivery tables (gps_locations, vehicles, drivers, deliveries)
    // — feature removed; these tables were dropped and are no longer created.

    // Add reservation columns to inventory (non-breaking)
    try {
      await query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS reserved_quantity NUMERIC(10,2) DEFAULT 0`);
      await query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS in_transit_quantity NUMERIC(10,2) DEFAULT 0`);
      console.log('✅ inventory reservation columns ready');
    } catch (err) {
      console.log('ℹ️ inventory reservation columns skipped:', err.message);
    }

    // Supplier statutory details. The certificate is a scan held as a data-URL in TEXT
    // (same approach as purchase_requests.checked_signature). It is deliberately NOT
    // returned by the suppliers list query — see GET /api/suppliers.
    try {
      await query(`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS tin TEXT`);
      await query(`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS certificate_of_registration TEXT`);
      await query(`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS certificate_filename TEXT`);
      console.log('✅ suppliers TIN/certificate columns ready');
    } catch (err) {
      console.log('ℹ️ suppliers TIN/certificate columns skipped:', err.message);
    }

    // [removed] sales_orders delivery-linking columns (driver_id, vehicle_id, delivery_id)
    // and driver_accounts/deliveries fleet migrations — feature removed.

    // Add migration for approved_by column type change (integer to text)
    try {
      // Change approved_by from INTEGER to VARCHAR(255) to store names
      await query(`ALTER TABLE employee_accounts ALTER COLUMN approved_by TYPE VARCHAR(255) USING approved_by::VARCHAR(255)`);
      console.log('✅ employee_accounts approved_by column migrated to VARCHAR(255)');
    } catch (err) {
      console.log('ℹ️ employee_accounts approved_by column migration skipped:', err.message);
    }

    // ============================================================
    // CRM + Sales Pipeline + Role-based views — additive only.
    // (Suppliers, Customers, Inquiries/Quotations,
    //  Work Schedule, plus links onto existing tables.)
    // ============================================================

    // Suppliers directory
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS suppliers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT CHECK (type IN ('Electrical parts','Mechanical parts','Both','Fabrication (subcon)','Raw materials')),
          products_supplied TEXT,
          contact_person TEXT,
          phone TEXT,
          email TEXT,
          location TEXT,
          payment_terms TEXT,
          price_level TEXT CHECK (price_level IN ('Cheap','Average','Expensive')),
          reliability TEXT CHECK (reliability IN ('Excellent','Good','OK','Poor')),
          last_ordered DATE,
          notes TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ suppliers table ready');
    } catch (err) { console.log('ℹ️ suppliers table skipped:', err.message); }

    // Customers directory (light CRM)
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS customers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT CHECK (type IN ('Contractor','Builder','Factory','Distributor','Maintenance','Other')),
          contact_person TEXT,
          phone TEXT,
          email TEXT,
          location TEXT,
          what_they_buy TEXT,
          source TEXT CHECK (source IN ('Referral','Facebook','Marketplace','Ad','Walk-in','Website','Existing contact')),
          status TEXT CHECK (status IN ('Lead','Active','Repeat','Inactive')),
          last_contact DATE,
          notes TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ customers table ready');
    } catch (err) { console.log('ℹ️ customers table skipped:', err.message); }

    // Inquiries / Quotations (sales pipeline; captures both supplier + client quotes)
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS inquiries (
          id TEXT PRIMARY KEY,
          inquiry_date DATE NOT NULL,
          customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
          customer_name TEXT,
          contact TEXT,
          what_they_want TEXT,
          line TEXT,
          source TEXT CHECK (source IN ('Referral','Facebook','Marketplace','Ad','Walk-in','Website','Existing contact')),
          status TEXT CHECK (status IN ('New','Quoted','Won','Lost','Follow-up')) DEFAULT 'New',
          quote_amount NUMERIC(12,2),
          supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
          supplier_name TEXT,
          supplier_quote_amount NUMERIC(12,2),
          follow_up_date DATE,
          sales_order_id TEXT,
          purchase_order_id TEXT,
          notes TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ inquiries table ready');
    } catch (err) { console.log('ℹ️ inquiries table skipped:', err.message); }

    // Product Lines module removed — drop its table if present (FK was product_lines -> suppliers,
    // so this does NOT affect the suppliers table or any supplier data).
    try {
      await query('DROP TABLE IF EXISTS product_lines');
      console.log('🗑️  product_lines table dropped (module removed)');
    } catch (err) {
      console.log('ℹ️ product_lines drop skipped:', err.message);
    }

    // [removed] operational_costs table — fleet operational-cost tracking removed.

    // Nullable links from existing tables to the new directories (non-breaking)
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS inquiry_id TEXT`);
      await query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS line TEXT`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS source TEXT`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS inquiry_id TEXT`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS cost_amount NUMERIC(12,2)`);
      console.log('✅ CRM link columns ready (purchase_orders / inventory / sales_orders)');
    } catch (err) {
      console.log('ℹ️ CRM link columns skipped:', err.message);
    }

    // Editable PDF header fields on orders (non-breaking; printed templates read these first)
    try {
      for (const t of ['sales_orders', 'purchase_orders']) {
        await query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS doc_date DATE`);
        await query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS prepared_by TEXT`);
        await query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS reviewed_by TEXT`);
        await query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS payment_terms TEXT`);
        await query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS terms_and_conditions TEXT`);
      }
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_address TEXT`);
      await query(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_contact TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_address TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_contact TEXT`);
      // #7 — domestic vs foreign purchase order, selectable in the create modal. Previously it
      // survived only inside the description blob ("PO Type:"); a real column makes it queryable,
      // editable and printable.
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS po_type TEXT`);
      // Mode of Payment (Cash / Credit). Nullable and NOT default-backfilled: legacy orders
      // always carried payment_terms, so the print layer reads a null mode as Credit and still
      // shows their terms. New orders always send an explicit mode from the create form.
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_mode TEXT`);
      // VAT type (vatable / non-vatable). Nullable and not backfilled: the print/summary layer
      // reads a null type as "vatable when a VAT amount was stored", so legacy orders keep their
      // breakdown. New orders always send an explicit type from the create form.
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS vat_type TEXT`);
      // Backfill existing orders so old/pre-change records show proper header values too.
      // [removed] the prepared_by = 'Kim Karen D. Tagle' backfill — it stamped one real person's
      // name onto every order that had no preparer, which is the same untruth the print layer
      // used to add as a default. Dropping the default there only fixed half of it: this wrote
      // the name into the column, so a hand-raised order would still print it. A blank Prepared
      // By line is honest. (No live row was ever stamped, so there is nothing to undo.)
      for (const t of ['sales_orders', 'purchase_orders']) {
        await query(`UPDATE ${t} SET doc_date = created_date WHERE doc_date IS NULL`);
        await query(`UPDATE ${t} SET payment_terms = '30 days from receipt/acceptance' WHERE payment_terms IS NULL OR btrim(payment_terms) = ''`);
      }
      console.log('✅ PDF header columns ready + backfilled (sales_orders / purchase_orders)');
    } catch (err) {
      console.log('ℹ️ PDF header columns skipped:', err.message);
    }

    // Extend allowed user roles for role-based dashboards (additive; existing rows unaffected)
    try {
      await query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`);
      await query(`ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('employee','admin','bookkeeper','purchasing','office_admin'))`);
      console.log('✅ users role constraint extended (bookkeeper, purchasing, office_admin)');
    } catch (err) {
      console.log('ℹ️ users role constraint update skipped:', err.message);
    }

    // Soft-disable flag for staff accounts (additive)
    try {
      await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true`);
      console.log('✅ users is_active column ready');
    } catch (err) {
      console.log('ℹ️ users is_active column skipped:', err.message);
    }

    // The admin's own signature — mountSignatureRoutes('admin', 'users', 'admin') reads and
    // writes it, and it resolves the Approved By / Supervised By blocks on the printed order.
    // Every other account table declares this column in its CREATE; `users` is the one table
    // created by schema.sql instead of here, so it was missed. Without it all four /signatures
    // routes 500 — and printPurchaseOrder swallows that into a silently unsigned document,
    // indistinguishable from "nobody has signed yet". The live DB already has the column; this
    // is a no-op there and closes the trap for any fresh bootstrap.
    try {
      await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signature TEXT`);
      console.log('✅ users signature column ready');
    } catch (err) {
      console.log('ℹ️ users signature column skipped:', err.message);
    }

    // Projects (admin-created; purchase requests can be charged to a project)
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          status TEXT CHECK (status IN ('Active','On Hold','Completed')) DEFAULT 'Active',
          client TEXT,
          location TEXT,
          start_date DATE,
          end_date DATE,
          budget_allocation NUMERIC(14,2) DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      // Additive: contract price + net-profit% feed the auto-calculated budget_allocation.
      // Kept nullable so existing rows (which only have budget_allocation) are untouched.
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS contract_price NUMERIC(14,2)`);
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS net_profit_percent INT`);
      // Net Profit % is now typeable with decimals (two-way linked with budget_allocation),
      // so widen the legacy INT column to NUMERIC. Value-preserving; guarded so it only runs once.
      await query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'projects' AND column_name = 'net_profit_percent' AND data_type = 'integer'
          ) THEN
            ALTER TABLE projects ALTER COLUMN net_profit_percent TYPE NUMERIC(6,2);
          END IF;
        END $$;
      `);
      // SOFT ARCHIVE. Completing a project is just status = 'Completed' -- deliberately reusing the
      // column that already exists rather than adding a second, overlapping "archived" flag that
      // could disagree with it. These two are pure audit trail for the admin-only complete action:
      // who pressed the button and when. Nullable with no default, so every existing row is
      // untouched and a project completed before this shipped simply has no stamp.
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`);
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS completed_by TEXT`);
      console.log('✅ projects table ready');
    } catch (err) { console.log('ℹ️ projects table skipped:', err.message); }

    // Facilities (admin/accounting-created; INTERNAL company equipment/items, not client projects).
    // Mirrors `projects` but simpler — a facility just has a budget target and its spend is tracked
    // from the purchase requests charged to it. No contract price / net-profit link.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS facilities (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          status TEXT CHECK (status IN ('Active','On Hold','Completed')) DEFAULT 'Active',
          location TEXT,
          budget_allocation NUMERIC(14,2) DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ facilities table ready');
    } catch (err) { console.log('ℹ️ facilities table skipped:', err.message); }

    // Project expenses — direct costs charged to a project that never go through a purchase
    // request (gas, Lalamove, meals, a one-off payment). A project's real spend is PRs + these,
    // summed in ONE place: PROJECT_SPEND_SQL behind GET /api/projects/spend.
    //
    // AMOUNT BASIS, recorded on purpose: `amount` is the full amount actually paid — the receipt
    // price as-is, VAT included, no VAT math. PR spend uses purchase_requests.final_total, the
    // VAT-EXCLUSIVE subtotal. The two bases differ deliberately; do not "fix" one to match the other.
    //
    // project_id is ON DELETE RESTRICT so a project with money records can't be hard-deleted out
    // from under them (PRs use SET NULL, which is how a deleted project's spend used to vanish).
    // DELETE /api/projects/:id turns that into a 409 pointing at Mark as Complete. Cancelling an
    // expense is a VOID — voided_* stamped, row kept for the audit trail — and voided rows don't
    // count toward spend. Facility expenses later, additively: add a nullable facility_id, drop NOT
    // NULL on project_id, CHECK (num_nonnulls(project_id, facility_id) = 1).
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS project_expenses (
          id BIGSERIAL PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
          description TEXT NOT NULL CHECK (btrim(description) <> ''),
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          expense_date DATE NOT NULL,
          payee TEXT,
          reference_no TEXT,
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          CONSTRAINT project_expenses_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> '')
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_project_expenses_project ON project_expenses(project_id)`);
      console.log('✅ project_expenses table ready');
    } catch (err) { console.log('ℹ️ project_expenses table skipped:', err.message); }

    // ======================= TRADINGS =======================
    // A trading deal as a first-class COST CENTRE, sibling to projects and facilities. Before this,
    // "Trading" was only purchase_requests.project_label = 'Trading' — a display string with no id,
    // so every trading purchase was indistinguishable from every other AND invisible to every spend
    // view (both spend queries require project_id / facility_id to be non-null).
    //
    // selling_price, NOT a budget, on purpose: the useful question for a trade is margin (what it
    // cost vs what it sold for), and the budget_allocation offered on facilities has sat at 0.00 on
    // all three of them since it was added. Mirrors how projects carry contract_price.
    //
    // sales_order_id is a deliberately UNCONSTRAINED text bridge for the day sales_orders is
    // actually used (it has 0 rows today). No FK: a hard dependency on an unused module would block
    // this feature on that module's adoption.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS tradings (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL CHECK (btrim(name) <> ''),
          client TEXT,
          status TEXT DEFAULT 'Active',
          selling_price NUMERIC(14,2),
          sales_order_id TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ tradings table ready');
    } catch (err) { console.log('ℹ️ tradings table skipped:', err.message); }

    // Dates the Accounting Overview watches: when a project should be finished, and when a trading deal is
    // expected to be delivered. Both optional (NULL = "no date set"), display/alert only -- nothing computes on them.
    try {
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS target_completion_date DATE`);
      await query(`ALTER TABLE tradings ADD COLUMN IF NOT EXISTS expected_delivery_date DATE`);
      console.log('✅ projects.target_completion_date / tradings.expected_delivery_date ready');
    } catch (err) { console.log('ℹ️ overview date columns skipped:', err.message); }

    // Charge a PR to a trading, exactly as project_id / facility_id already do. ON DELETE RESTRICT
    // rather than the SET NULL those two use: SET NULL is precisely "how a deleted project's spend
    // used to vanish" (see the project_expenses note above), and the whole point of this feature is
    // to stop trading money being invisible. A trading with PRs on it must be retired, not deleted.
    try {
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS trading_id TEXT`);
      await query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_requests_trading_id_fkey') THEN
          ALTER TABLE purchase_requests
            ADD CONSTRAINT purchase_requests_trading_id_fkey
            FOREIGN KEY (trading_id) REFERENCES tradings(id) ON DELETE RESTRICT;
        END IF;
      END $$`);
      await query(`CREATE INDEX IF NOT EXISTS idx_purchase_requests_trading ON purchase_requests(trading_id)`);
      console.log('✅ purchase_requests.trading_id ready');
    } catch (err) { console.log('ℹ️ purchase_requests.trading_id skipped:', err.message); }

    // ============== VAT BASIS on each entered price ==============
    // A price on its own is ambiguous. Supplier and client prices arrive sometimes VAT-inclusive and
    // sometimes VAT-exclusive, so "26,940" is two different revenues depending on which it is — and
    // the deal it sits on is then reported at the wrong profit either way. Each entered price
    // therefore carries its OWN basis, and the dual-basis profit view converts from it.
    //
    // NOT NULL DEFAULT 'inclusive' is the column AND the backfill in one step, and that default is
    // the deliberate choice for the rows already priced (4 tradings, 5 projects when this shipped):
    // those prices were typed the way the client is billed, i.e. VAT-inclusive. On an UNPRICED row
    // the basis is inert — revenue stays NULL, so nothing reads it until a price is entered.
    //
    // 'exempt' means VAT-free: both bases equal the entered number. It is offered because the COST
    // side already allows it — purchase_orders.vat_type can be 'non-vatable' — so a VAT-free trade
    // is already representable on the buy side, and without this option the sell side would be
    // forced to assert VAT that was never charged. No row uses it today.
    try {
      await query(`ALTER TABLE tradings ADD COLUMN IF NOT EXISTS selling_price_vat TEXT NOT NULL DEFAULT 'inclusive'`);
      await query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS contract_price_vat TEXT NOT NULL DEFAULT 'inclusive'`);
      // The CHECKs go on separately so they land on a table that already has the column, each
      // guarded by name so a restart never tries to add it twice.
      for (const [tbl, colName] of [['tradings', 'selling_price_vat'], ['projects', 'contract_price_vat']]) {
        await query(`DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${tbl}_${colName}_check') THEN
            ALTER TABLE ${tbl} ADD CONSTRAINT ${tbl}_${colName}_check
              CHECK (${colName} IN ('inclusive', 'exclusive', 'exempt'));
          END IF;
        END $$`);
      }
      console.log('✅ VAT basis ready (tradings.selling_price_vat, projects.contract_price_vat)');
    } catch (err) { console.log('ℹ️ VAT basis columns skipped:', err.message); }

    // ============== CUSTOMERS: the fields a Billing Invoice needs ==============
    // A BI issued in the Philippines has to carry the buyer's registered name, address and TIN.
    // customers held the name and a general `location`, so an invoice could not be produced from a
    // client record alone. All three are nullable ON PURPOSE: a salesperson meets a client before
    // the paperwork arrives, and refusing to record them until the TIN is in hand would push the
    // record into a notebook. The invoice itself is where a missing TIN should block, not the CRM.
    //
    // billing_address is SEPARATE from location rather than replacing it: location is "Laguna",
    // the shorthand sales uses to recognise a client, while the invoice needs the registered
    // address in full. Overwriting one with the other would lose whichever the typist cared about.
    //
    // default_payment_terms is a DEFAULT only. Real terms follow the client's PO and differ deal to
    // deal, so the invoice will capture its own; this just saves retyping the usual case. Free text,
    // not an enum — the UI offers presets but '50% DP, balance on delivery' has to be expressible.
    try {
      await query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS tin TEXT`);
      await query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_address TEXT`);
      await query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS default_payment_terms TEXT`);
      console.log('✅ customers invoice fields ready (tin, billing_address, default_payment_terms)');
    } catch (err) { console.log('ℹ️ customers invoice fields skipped:', err.message); }

    // ======================= DELIVERY RECEIPTS (client-facing, BIR) =======================
    // The document handed to the client with the goods. DISTINCT from the `deliveries` table,
    // which is the internal logistics dispatch record hanging off sales_orders (0 rows, untouched
    // by this). A DR here is issued against a trading deal or a project — the two things the
    // business actually sells — and its line items are pulled from the PR(s) linked to that
    // target so nobody retypes them.
    //
    // dr_number is the number PRE-PRINTED on the physical BIR booklet. It is typed in, never
    // generated: the paper is the legal document and the system records which sheet was used.
    // UNIQUE so the same sheet cannot be recorded twice — including against VOIDED rows, because
    // a spoiled sheet is spent, not returned to the pad. serial_no is the separate internal
    // reference (DR-YYYY-NNNN), mirroring expenses.serial_no.
    //
    // Exactly one of trading_id / project_id, enforced by CHECK rather than convention, so a DR
    // can never be orphaned or double-charged. ON DELETE RESTRICT: a deal with an issued DR
    // against it must not vanish underneath the paperwork.
    //
    // items is a SNAPSHOT taken at creation, not a live view of the PRs. What was delivered is a
    // fact about that day; later edits to a PR must not rewrite a document the client has signed.
    // Qty/unit/description only — a DR carries NO prices (that is the invoice's job, and printing
    // costs on a delivery note would expose margin to the client).
    //
    // Cancelling is a VOID, never a DELETE: voided_* stamped and the row kept, same convention as
    // expenses/project_expenses, with the same CHECK that a void must carry a reason.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS delivery_receipts (
          id BIGSERIAL PRIMARY KEY,
          serial_no TEXT,
          dr_number TEXT NOT NULL CHECK (btrim(dr_number) <> ''),
          trading_id TEXT REFERENCES tradings(id) ON DELETE RESTRICT,
          project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
          customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
          delivered_to TEXT NOT NULL CHECK (btrim(delivered_to) <> ''),
          delivered_address TEXT,
          delivered_tin TEXT,
          dr_date DATE NOT NULL,
          terms TEXT,
          c_r_no TEXT,
          ref_sales_invoice_no TEXT,
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          CONSTRAINT delivery_receipts_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> ''),
          CONSTRAINT delivery_receipts_one_source
            CHECK (num_nonnulls(trading_id, project_id) = 1)
        )
      `);
      // The UNIQUE goes on separately and by name, so a restart never tries to add it twice and a
      // table that already exists still gets it.
      await query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'delivery_receipts_dr_number_key') THEN
          ALTER TABLE delivery_receipts ADD CONSTRAINT delivery_receipts_dr_number_key UNIQUE (dr_number);
        END IF;
      END $$`);
      await query(`CREATE INDEX IF NOT EXISTS idx_delivery_receipts_trading ON delivery_receipts(trading_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_delivery_receipts_project ON delivery_receipts(project_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_delivery_receipts_date ON delivery_receipts(dr_date DESC)`);
      console.log('✅ delivery_receipts table ready (client-facing BIR DR)');
    } catch (err) { console.log('ℹ️ delivery_receipts table skipped:', err.message); }

    // ============== BILLING INVOICES + RECEIVABLES (stage 2 of billing) ==============
    // The billing invoice MIRRORS the client's purchase order. The system does not compute the
    // bill: every tax, discount and withholding figure is TYPED by the accountant to match the
    // PO, because the client's PO is the document that gets paid and ours has to agree with it
    // to the centavo. The only arithmetic here is qty x unit_price per line and the line sum.
    //
    // A BI was originally always raised FROM a delivery receipt, hence the NOT NULL in the CREATE
    // below. The DR is now optional and the invoice carries its own link to the trading deal or
    // project it bills: see the ALTERs after the indexes.
    //
    // bi_number is the pre-printed booklet number, typed by hand and UNIQUE, exactly like
    // dr_number. Cancelling is a VOID, never a DELETE.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS billing_invoices (
          id BIGSERIAL PRIMARY KEY,
          serial_no TEXT,
          bi_number TEXT NOT NULL CHECK (btrim(bi_number) <> ''),
          delivery_receipt_id BIGINT NOT NULL REFERENCES delivery_receipts(id) ON DELETE RESTRICT,
          customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
          billed_to TEXT NOT NULL CHECK (btrim(billed_to) <> ''),
          billed_address TEXT,
          billed_tin TEXT,
          sale_type TEXT NOT NULL DEFAULT 'charge' CHECK (sale_type IN ('cash', 'charge')),
          bi_date DATE NOT NULL,
          payment_terms TEXT,
          due_date DATE,
          due_date_2 DATE,
          dp_percent NUMERIC(5,2) CHECK (dp_percent IS NULL OR (dp_percent > 0 AND dp_percent < 100)),
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          vatable_sales NUMERIC(14,2),
          vat_exempt_sales NUMERIC(14,2),
          zero_rated_sales NUMERIC(14,2),
          vat_amount NUMERIC(14,2),
          less_vat NUMERIC(14,2),
          net_of_vat NUMERIC(14,2),
          less_discount NUMERIC(14,2),
          less_withholding NUMERIC(14,2),
          total_amount_due NUMERIC(14,2) NOT NULL CHECK (total_amount_due >= 0),
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          CONSTRAINT billing_invoices_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> ''),
          CONSTRAINT billing_invoices_second_due_needs_first
            CHECK (due_date_2 IS NULL OR due_date IS NOT NULL)
        )
      `);
      // Named + guarded so a restart never tries to add it twice, same as the DR's.
      await query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_invoices_bi_number_key') THEN
          ALTER TABLE billing_invoices ADD CONSTRAINT billing_invoices_bi_number_key UNIQUE (bi_number);
        END IF;
      END $$`);
      await query(`CREATE INDEX IF NOT EXISTS idx_billing_invoices_dr ON billing_invoices(delivery_receipt_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_billing_invoices_date ON billing_invoices(bi_date DESC)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_billing_invoices_due ON billing_invoices(due_date)`);

      // THE DELIVERY RECEIPT IS OPTIONAL. An invoice can be raised with no DR behind it (a service, a
      // progress billing), so delivery_receipt_id is nullable -- the FK and its RESTRICT stay for the
      // invoices that do have one. What an invoice bills is recorded ON THE INVOICE: trading_id or
      // project_id (at most one, both optional). A DR-based invoice copies them from its DR when it is
      // saved, and the rows that existed before this are backfilled once below, so every screen and
      // report reads the invoice's own link and never has to reach through the DR.
      await query(`ALTER TABLE billing_invoices ALTER COLUMN delivery_receipt_id DROP NOT NULL`);
      await query(`ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS trading_id TEXT REFERENCES tradings(id) ON DELETE RESTRICT`);
      await query(`ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT`);
      await query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_invoices_one_target') THEN
          ALTER TABLE billing_invoices ADD CONSTRAINT billing_invoices_one_target
            CHECK (trading_id IS NULL OR project_id IS NULL);
        END IF;
      END $$`);
      // Only rows that have a DR and no link yet: idempotent, and it never overwrites a link.
      await query(`
        UPDATE billing_invoices bi
           SET trading_id = dr.trading_id, project_id = dr.project_id
          FROM delivery_receipts dr
         WHERE dr.id = bi.delivery_receipt_id
           AND bi.trading_id IS NULL AND bi.project_id IS NULL
           AND (dr.trading_id IS NOT NULL OR dr.project_id IS NOT NULL)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_billing_invoices_trading ON billing_invoices(trading_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_billing_invoices_project ON billing_invoices(project_id)`);

      // RECEIVABLES. One row per collection against an invoice, so a 50/50 client is simply two
      // rows. The balance and the paid/partial/unpaid status are DERIVED from these rows at read
      // time and never stored — a stored status is one more thing that can disagree with the money.
      await query(`
        CREATE TABLE IF NOT EXISTS invoice_payments (
          id BIGSERIAL PRIMARY KEY,
          billing_invoice_id BIGINT NOT NULL REFERENCES billing_invoices(id) ON DELETE RESTRICT,
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          paid_on DATE NOT NULL,
          or_number TEXT,
          reference TEXT,
          notes TEXT,
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          CONSTRAINT invoice_payments_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> '')
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_invoice_payments_bi ON invoice_payments(billing_invoice_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_invoice_payments_paid_on ON invoice_payments(paid_on DESC)`);
      console.log('✅ billing_invoices + invoice_payments tables ready (BI + receivables)');
    } catch (err) { console.log('ℹ️ billing_invoices tables skipped:', err.message); }

    // ============== EXPENSES + ALLOCATIONS (replaces project_expenses) ==============
    // One expense, many allocation lines. A ₱1,000 gas receipt can be split ₱600 to a project and
    // ₱400 to a trading; a single-target expense is simply one allocation line.
    //
    // This REPLACES the one-expense-one-project shape of project_expenses, and supersedes the plan
    // written in that table's comment (add a nullable facility_id + num_nonnulls CHECK on the
    // expense itself). Half-building both would leave two code paths summing money. project_expenses
    // is LEFT IN PLACE, frozen and no longer read by anything, as a pre-migration audit copy.
    //
    // AMOUNT BASIS, unchanged and still deliberate: expenses.amount is the full amount paid — the
    // receipt as-is, VAT included. PR spend uses purchase_requests.final_total, the VAT-EXCLUSIVE
    // subtotal. The two bases differ on purpose; do not "fix" one to match the other.
    //
    // Cancelling is still a VOID (voided_* stamped, rows kept); voiding the parent takes all of its
    // allocation lines out of every spend sum at once, since each spend CTE joins back to the parent
    // and filters voided_at IS NULL.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS expenses (
          id BIGSERIAL PRIMARY KEY,
          -- EXP-YYYY-NNNN, the VOUCHER number: one per receipt, never one per allocation line. A
          -- voucher that splits across two projects is still a single voucher, which is the whole
          -- reason the serial lives on the parent. Backfilled, then made UNIQUE/NOT NULL/immutable
          -- in its own block below, after the project_expenses migration has landed its rows.
          serial_no TEXT,
          description TEXT NOT NULL CHECK (btrim(description) <> ''),
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          expense_date DATE NOT NULL,
          payee TEXT,
          reference_no TEXT,
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          migrated_from_project_expense_id BIGINT,
          CONSTRAINT expenses_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> '')
        )
      `);
      // CREATE TABLE IF NOT EXISTS adds nothing to a table that already exists, so the live DB
      // needs the explicit ALTER as well.
      await query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS serial_no TEXT`);
      // Makes the project_expenses migration below idempotent across restarts.
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_migrated_from
                     ON expenses(migrated_from_project_expense_id)
                   WHERE migrated_from_project_expense_id IS NOT NULL`);
      await query(`
        CREATE TABLE IF NOT EXISTS expense_allocations (
          id BIGSERIAL PRIMARY KEY,
          expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
          trading_id TEXT REFERENCES tradings(id) ON DELETE RESTRICT,
          facility_id TEXT REFERENCES facilities(id) ON DELETE RESTRICT,
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          -- Exactly one target per line. Real FKs, never a polymorphic target_type/target_id: a
          -- polymorphic column cannot carry a foreign key, so a stale or mistyped id would silently
          -- orphan money -- the exact failure this system already got burned by.
          CONSTRAINT expense_allocations_one_target
            CHECK (num_nonnulls(project_id, trading_id, facility_id) = 1)
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_expense_alloc_expense  ON expense_allocations(expense_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_expense_alloc_project  ON expense_allocations(project_id)  WHERE project_id  IS NOT NULL`);
      await query(`CREATE INDEX IF NOT EXISTS idx_expense_alloc_trading  ON expense_allocations(trading_id)  WHERE trading_id  IS NOT NULL`);
      await query(`CREATE INDEX IF NOT EXISTS idx_expense_alloc_facility ON expense_allocations(facility_id) WHERE facility_id IS NOT NULL`);
      console.log('✅ expenses + expense_allocations tables ready');
    } catch (err) { console.log('ℹ️ expenses/expense_allocations skipped:', err.message); }

    // ============== GL accounts: a chart-of-accounts label an expense line may carry ==============
    // Optional on every expense line (existing lines stay NULL and show a dash). A GL account is never
    // hard-deleted while a line uses it: the FK is ON DELETE RESTRICT and the API checks first, so the
    // way to retire one is to deactivate it. No seed data: the accountant enters her own list.
    try {
      await query(`CREATE TABLE IF NOT EXISTS gl_accounts (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by TEXT,
        updated_at TIMESTAMPTZ
      )`);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS gl_accounts_name_ci_key ON gl_accounts (LOWER(BTRIM(name)))`);
      await query(`ALTER TABLE expense_allocations ADD COLUMN IF NOT EXISTS gl_account_id INTEGER REFERENCES gl_accounts(id) ON DELETE RESTRICT`);
      await query(`CREATE INDEX IF NOT EXISTS idx_expense_alloc_gl ON expense_allocations(gl_account_id) WHERE gl_account_id IS NOT NULL`);
      console.log('✅ gl_accounts ready');
    } catch (err) { console.log('ℹ️ gl_accounts skipped:', err.message); }


    // ============== PCF (petty cash fund): settings, their change log, replenishments ==============
    // See the PCF block above the attendance module. A replenishment is money INTO the fund and lives in
    // its own table: no spend CTE, expense total or disbursement figure reads it. Settings is one row.
    try {
      await query(`CREATE TABLE IF NOT EXISTS pcf_settings (
        id INT PRIMARY KEY CHECK (id = 1),
        custodian TEXT NOT NULL CHECK (btrim(custodian) <> ''),
        fund_amount NUMERIC(14,2) NOT NULL CHECK (fund_amount >= 0),
        opening_balance NUMERIC(14,2) NOT NULL CHECK (opening_balance >= 0),
        opening_date DATE NOT NULL,
        updated_by TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE TABLE IF NOT EXISTS pcf_settings_log (
        id BIGSERIAL PRIMARY KEY,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        changed_by TEXT,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT
      )`);
      await query(`CREATE TABLE IF NOT EXISTS pcf_replenishments (
        id BIGSERIAL PRIMARY KEY,
        repl_date DATE NOT NULL,
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        reference TEXT,
        notes TEXT,
        created_by TEXT,
        created_by_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        voided_at TIMESTAMPTZ,
        voided_by TEXT,
        voided_by_id TEXT,
        void_reason TEXT,
        CONSTRAINT pcf_replenishments_void_needs_reason
          CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> '')
      )`);
      await query(`CREATE INDEX IF NOT EXISTS idx_pcf_replenishments_date ON pcf_replenishments(repl_date)`);
      console.log('✅ pcf tables ready (petty cash fund)');
    } catch (err) { console.log('ℹ️ pcf tables skipped:', err.message); }

    // ============== DISBURSEMENT VOUCHERS: PO payments + payment details ==============
    // A voucher IS the existing `expenses` row (EXP-YYYY-NNNN) — Kimoel's single cash-out document.
    // It already pays EXPENSES through expense_allocations above. It now also pays SUPPLIER INVOICES:
    // voucher_po_payments is a second kind of line, against a purchase order. Existing vouchers are
    // simply vouchers with expense lines only: no migration of their rows, no renumbering.
    //
    // THE RULE THAT MATTERS: a PO payment is NOT spend. A PO's cost already counts toward its
    // project / trading / facility through its purchase request (prSpendCte), so counting the cash that
    // later settles that PO as well would charge the same peso twice. That is enforced structurally,
    // not by convention: PO payments live in their OWN table, and every spend CTE reads
    // expense_allocations only. Nothing here touches allocSpendCte, prSpendCte or the /spend endpoints.
    //
    // What a voucher still must do is balance: its total is the sum of BOTH kinds of line, checked by
    // the same deferred trigger below, in whole centavos.
    //
    // What is owed per PO is DERIVED on read (PO amount - non-voided payments), never stored.
    // There is no void column here: a payment line is voided by voiding its voucher, which is what
    // makes "void the voucher" reverse its payables and its spend in the one write.
    try {
      await query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_mode TEXT`);
      await query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS check_no TEXT`);
      await query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS bank TEXT`);
      await query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS check_date DATE`);
      // Edit history for a saved voucher's payment details: one row per field that changed.
      await query(`
        CREATE TABLE IF NOT EXISTS voucher_edit_log (
          id BIGSERIAL PRIMARY KEY,
          expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
          field TEXT NOT NULL,
          old_value TEXT,
          new_value TEXT,
          edited_by TEXT,
          edited_by_id TEXT,
          edited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          reason TEXT
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS voucher_edit_log_expense_idx ON voucher_edit_log (expense_id)`);
      // Existing rows are all NULL here, so both constraints validate trivially.
      await query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_payment_mode_check') THEN
          ALTER TABLE expenses ADD CONSTRAINT expenses_payment_mode_check
            CHECK (payment_mode IS NULL OR payment_mode IN ('cash', 'check', 'bank_transfer', 'petty_cash'));
        END IF;
        -- Existing databases: allow 'petty_cash' as a payment mode. Only ever widens the allowed values,
        -- and only runs while the constraint does not yet mention it.
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_payment_mode_check'
                    AND pg_get_constraintdef(oid) NOT LIKE '%petty_cash%') THEN
          ALTER TABLE expenses DROP CONSTRAINT expenses_payment_mode_check;
          ALTER TABLE expenses ADD CONSTRAINT expenses_payment_mode_check
            CHECK (payment_mode IS NULL OR payment_mode IN ('cash', 'check', 'bank_transfer', 'petty_cash'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_check_details_need_check') THEN
          ALTER TABLE expenses ADD CONSTRAINT expenses_check_details_need_check
            CHECK (payment_mode = 'check' OR (check_no IS NULL AND bank IS NULL AND check_date IS NULL));
        END IF;
      END $$`);
      await query(`
        CREATE TABLE IF NOT EXISTS voucher_po_payments (
          id BIGSERIAL PRIMARY KEY,
          expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
          -- RESTRICT: a purchase order that has been paid against cannot be deleted out from under
          -- the payments. purchase_orders.id is TEXT, hence TEXT here.
          purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE RESTRICT,
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_voucher_po_payments_expense ON voucher_po_payments(expense_id)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_voucher_po_payments_po ON voucher_po_payments(purchase_order_id)`);
      console.log('✅ disbursement vouchers ready (payment details + voucher_po_payments)');
    } catch (err) { console.log('ℹ️ disbursement voucher tables skipped:', err.message); }

    // DB-LEVEL balance guard: allocations must sum to the parent's amount. A plain CHECK cannot see
    // across rows, so this is a CONSTRAINT TRIGGER — and DEFERRABLE INITIALLY DEFERRED, which is
    // what makes it usable: the write transaction inserts the parent and its lines one statement at
    // a time, so the books only have to balance at COMMIT, not after every INSERT. The API also
    // checks the sum before writing; this is the backstop that makes an unbalanced expense
    // impossible even from psql or a future endpoint that forgets.
    try {
      const hasPo = (await query(`SELECT to_regclass('voucher_po_payments') AS t`)).rows[0].t !== null;
      await query(`
        CREATE OR REPLACE FUNCTION expense_balance_check() RETURNS trigger AS $fn$
        DECLARE eid BIGINT; total NUMERIC(14,2); alloc NUMERIC(14,2); po_paid NUMERIC(14,2);
        BEGIN
          IF TG_TABLE_NAME = 'expenses' THEN
            IF TG_OP = 'DELETE' THEN eid := OLD.id; ELSE eid := NEW.id; END IF;
          ELSE
            IF TG_OP = 'DELETE' THEN eid := OLD.expense_id; ELSE eid := NEW.expense_id; END IF;
          END IF;
          SELECT amount INTO total FROM expenses WHERE id = eid;
          -- Parent already gone (ON DELETE CASCADE removed its lines): nothing left to balance.
          IF total IS NULL THEN RETURN NULL; END IF;
          SELECT COALESCE(SUM(amount), 0) INTO alloc FROM expense_allocations WHERE expense_id = eid;
          -- A voucher's total is its expense lines PLUS its PO-payment lines.
          ${hasPo
            ? 'SELECT COALESCE(SUM(amount), 0) INTO po_paid FROM voucher_po_payments WHERE expense_id = eid;'
            : 'po_paid := 0;'}
          -- Compared in whole centavos, as the API does, so no NUMERIC subtlety can pass a voucher a
          -- centavo out. A voucher with expense lines only has po_paid = 0 and is checked exactly as before.
          IF ROUND(alloc * 100)::bigint + ROUND(po_paid * 100)::bigint <> ROUND(total * 100)::bigint THEN
            RAISE EXCEPTION 'voucher % is %, but its lines total % (expenses %, PO payments %) — they must be equal',
                            eid, total, alloc + po_paid, alloc, po_paid
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN NULL;
        END $fn$ LANGUAGE plpgsql
      `);
      for (const [name, tbl, ev] of [
        ['trg_expense_alloc_balance', 'expense_allocations', 'INSERT OR UPDATE OR DELETE'],
        ['trg_expense_amount_balance', 'expenses', 'INSERT OR UPDATE'],
        ...(hasPo ? [['trg_voucher_po_balance', 'voucher_po_payments', 'INSERT OR UPDATE OR DELETE']] : []),
      ]) {
        await query(`DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${name}') THEN
            CREATE CONSTRAINT TRIGGER ${name} AFTER ${ev} ON ${tbl}
              DEFERRABLE INITIALLY DEFERRED
              FOR EACH ROW EXECUTE FUNCTION expense_balance_check();
          END IF;
        END $$`);
      }
      console.log('✅ expense balance guard ready');
    } catch (err) { console.log('ℹ️ expense balance guard skipped:', err.message); }

    // One-time migration: every project_expenses row becomes a parent expense with exactly ONE
    // allocation line pointing at the same project for the same amount, so spend does not move by a
    // centavo. Voided rows migrate too, void stamps intact — they are audit records, and the expense
    // list renders them struck through. Idempotent via migrated_from_project_expense_id.
    try {
      const mig = await query(`
        WITH src AS (
          SELECT pe.* FROM project_expenses pe
           WHERE NOT EXISTS (SELECT 1 FROM expenses e WHERE e.migrated_from_project_expense_id = pe.id)
        ), ins AS (
          INSERT INTO expenses (description, amount, expense_date, payee, reference_no, created_by,
                                created_by_id, created_at, updated_at, voided_at, voided_by,
                                voided_by_id, void_reason, migrated_from_project_expense_id)
          SELECT description, amount, expense_date, payee, reference_no, created_by, created_by_id,
                 created_at, updated_at, voided_at, voided_by, voided_by_id, void_reason, id
            FROM src
          RETURNING id, migrated_from_project_expense_id, amount
        )
        INSERT INTO expense_allocations (expense_id, project_id, amount)
        SELECT ins.id, src.project_id, ins.amount
          FROM ins JOIN src ON src.id = ins.migrated_from_project_expense_id
        RETURNING id
      `);
      if (mig.rowCount) console.log(`✅ migrated ${mig.rowCount} project_expenses row(s) into expenses + allocations`);
    } catch (err) { console.log('ℹ️ project_expenses migration skipped:', err.message); }

    // ============== EXPENSE VOUCHER SERIALS (EXP-YYYY-NNNN) ==============
    // Backfill every pre-existing expense in CREATION order, so the oldest receipt is EXP-2026-0001
    // and the numbers run in the order the vouchers were actually written. Voided rows are numbered
    // too: a voided voucher still exists physically, still has to be found during a reconciliation,
    // and skipping it would leave an unexplained gap in the sequence.
    //
    // Runs after the project_expenses migration so the rows it created are numbered as well.
    //
    // When reading what already exists the year comes from the SERIAL, not from created_at — the
    // serial is the authority on which year's sequence a number belongs to. Each year's partition is
    // offset by that year's current max, so a half-finished backfill resumes instead of colliding.
    try {
      const bf = await query(`
        WITH existing AS (
          SELECT split_part(serial_no, '-', 2)::int AS yr,
                 MAX(NULLIF(split_part(serial_no, '-', 3), '')::int) AS hi
            FROM expenses
           WHERE serial_no ~ '^EXP-[0-9]{4}-[0-9]+$'
           GROUP BY 1
        ), ordered AS (
          SELECT e.id,
                 EXTRACT(YEAR FROM e.created_at)::int AS yr,
                 ROW_NUMBER() OVER (PARTITION BY EXTRACT(YEAR FROM e.created_at)
                                        ORDER BY e.created_at ASC, e.id ASC) AS seq
            FROM expenses e
           WHERE e.serial_no IS NULL
        )
        UPDATE expenses e
           SET serial_no = 'EXP-' || o.yr || '-' || lpad((o.seq + COALESCE(x.hi, 0))::text, 4, '0')
          FROM ordered o
          LEFT JOIN existing x ON x.yr = o.yr
         WHERE e.id = o.id
        RETURNING e.id, e.serial_no
      `);
      if (bf.rowCount) {
        console.log(`✅ backfilled ${bf.rowCount} expense voucher serial(s): ` +
          bf.rows.map(r => `#${r.id}=${r.serial_no}`).join(', '));
      }

      // UNIQUE is the real guard on the read-then-increment recipe every serial in this system uses
      // (pr_number, po_number, delivery_number and request_number all have one): two concurrent
      // writers reading the same max collide here instead of both keeping the number.
      await query(`DO $do$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_serial_no_key') THEN
          ALTER TABLE expenses ADD CONSTRAINT expenses_serial_no_key UNIQUE (serial_no);
        END IF;
      END $do$`);

      // NOT NULL only once nothing is left unnumbered, so a surprise row can never wedge the boot.
      const nulls = await query(`SELECT COUNT(*)::int AS n FROM expenses WHERE serial_no IS NULL`);
      if (nulls.rows[0].n === 0) {
        await query(`DO $do$ BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_name = 'expenses' AND column_name = 'serial_no'
                        AND is_nullable = 'YES') THEN
            ALTER TABLE expenses ALTER COLUMN serial_no SET NOT NULL;
          END IF;
        END $do$`);
      } else {
        console.log(`ℹ️ ${nulls.rows[0].n} expense(s) still unnumbered — serial_no left nullable`);
      }

      // IMMUTABLE: a voucher number is the link to a piece of paper in a folder. Renumbering one
      // after the fact would silently point the record at a different physical document, so the DB
      // refuses it outright rather than trusting every present and future writer to behave.
      // NULL -> value is allowed, which is what lets the backfill above run at all.
      await query(`
        CREATE OR REPLACE FUNCTION expense_serial_immutable() RETURNS trigger AS $fn$
        BEGIN
          IF OLD.serial_no IS NOT NULL AND NEW.serial_no IS DISTINCT FROM OLD.serial_no THEN
            RAISE EXCEPTION 'expense voucher % cannot be renumbered (attempted %)',
                            OLD.serial_no, COALESCE(NEW.serial_no, 'NULL')
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END $fn$ LANGUAGE plpgsql
      `);
      await query(`DO $do$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_expense_serial_immutable') THEN
          CREATE TRIGGER trg_expense_serial_immutable
            BEFORE UPDATE OF serial_no ON expenses
            FOR EACH ROW EXECUTE FUNCTION expense_serial_immutable();
        END IF;
      END $do$`);
      console.log('✅ expense voucher serials ready (EXP-YYYY-NNNN, unique + immutable)');
    } catch (err) { console.log('ℹ️ expense voucher serials skipped:', err.message); }

    // Backfill the trading PRs that were invisible to every spend view: both FKs null and
    // project_label = 'Trading'. Each gets its own trading record named from its first line item so
    // the two are finally distinguishable, then the PR is attached to it. Placeholder names —
    // renameable in the Accounting portal. Runs only for PRs not already attached.
    try {
      const bf = await query(`
        WITH src AS (
          SELECT pr.id, pr.pr_number,
                 COALESCE(NULLIF(btrim(pr.items->0->>'description'), ''), 'unnamed') AS first_item
            FROM purchase_requests pr
           WHERE pr.trading_id IS NULL AND pr.project_id IS NULL AND pr.facility_id IS NULL
             AND pr.project_label = 'Trading'
        ), ins AS (
          INSERT INTO tradings (id, name)
          SELECT 'TRD-' || EXTRACT(EPOCH FROM NOW())::bigint || '-' || src.id,
                 'Trading — ' || left(src.first_item, 80) || ' (' || src.pr_number || ')'
            FROM src
          RETURNING id, name
        )
        UPDATE purchase_requests pr SET trading_id = ins.id, updated_at = NOW()
          FROM ins, src
         WHERE src.id = pr.id AND ins.name LIKE '%(' || src.pr_number || ')'
        RETURNING pr.pr_number, pr.trading_id
      `);
      if (bf.rowCount) console.log(`✅ attached ${bf.rowCount} Trading PR(s) to new trading records`);
    } catch (err) { console.log('ℹ️ trading PR backfill skipped:', err.message); }

    // Purchase requests (employee-filed via /production portal; line items stored as JSONB)
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS purchase_requests (
          id TEXT PRIMARY KEY,
          pr_number TEXT UNIQUE NOT NULL,
          employee_id INTEGER REFERENCES employee_accounts(id) ON DELETE SET NULL,
          employee_name TEXT,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          needed_by DATE,
          supplier TEXT,
          notes TEXT,
          items JSONB NOT NULL DEFAULT '[]',
          total NUMERIC(14,2) DEFAULT 0,
          status TEXT CHECK (status IN ('pending','approved','disapproved')) DEFAULT 'pending',
          withdrawn BOOLEAN DEFAULT false,
          reviewed_by TEXT,
          reviewed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      console.log('✅ purchase_requests table ready');
    } catch (err) { console.log('ℹ️ purchase_requests table skipped:', err.message); }

    // Review stage columns + status machine. Flow:
    //   pending → (accounting) reviewed → (admin) verified → (purchasing raises a PO) ordered
    //   → (admin approves that PO) approved; disapproved is reachable from the accounting,
    //   verification or PO-approval gate.
    // Naming note, three distinct actors on one row:
    //   checked_*  = Accounting's review (this was Purchasing before the flow change)
    //   verified_* = the ADMIN's verification of the request itself
    //   reviewed_* = the ADMIN's approval of the purchase order, which approves the request
    // CREATE TABLE IF NOT EXISTS won't alter an existing table, so migrate explicitly.
    try {
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS checked_by TEXT`);
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ`);
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS verified_by TEXT`);
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ`);
      // Expand the status CHECK for the intermediate 'reviewed', 'verified' and 'ordered' states.
      await query(`ALTER TABLE purchase_requests DROP CONSTRAINT IF EXISTS purchase_requests_status_check`);
      await query(`ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_status_check CHECK (status IN ('pending','reviewed','verified','ordered','approved','disapproved'))`);
      // Snapshot of the reviewer's e-signature taken at check time (data-URL).
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS checked_signature TEXT`);
      // verified_by holds a NAME, which cannot be joined back to an account for a signature.
      // Deliberately no FK: this is only ever used to LEFT JOIN a signature, and a FK here
      // would block deleting an admin who once verified something.
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS verified_by_id TEXT`);
      // The employee's `total` is an ESTIMATE. Purchasing sets the real price when they assign
      // a supplier; final_total is the sum of the priced lines (ex-VAT), so it compares
      // like-for-like against `total`. Per-line finals live in the items JSONB alongside the
      // estimate (finalUnitCost / finalAmount), so nothing is overwritten.
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS final_total NUMERIC(12,2)`);
      // A free-text project LABEL for requests that aren't tied to a real projects row (e.g.
      // "Trading" — the company is a trader, so those purchases have no project link). It stands in
      // where project_id is null; the list/print derive project_name as COALESCE(projects.name,
      // project_label), so a labelled request reads "Trading" while a truly blank one still falls
      // back to "Personal use" in the UI. Kept separate from project_id so it never touches the FK.
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS project_label TEXT`);
      // A PR can instead be charged to an internal FACILITY (mirrors project_id but points at the
      // facilities table). Exactly one of project_id / facility_id is set for a real charge; both NULL
      // means Trading (project_label='Trading') or Personal use (project_label NULL). The list/print
      // derive the display name as COALESCE(projects.name, facilities.name, project_label). Kept as a
      // separate nullable FK so existing project/Trading/Personal PRs are completely untouched.
      await query(`ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS facility_id TEXT REFERENCES facilities(id) ON DELETE SET NULL`);
      await query(`CREATE INDEX IF NOT EXISTS idx_pr_facility_id ON purchase_requests(facility_id)`);
      // One-time backfill for requests verified before the column existed. Idempotent via the
      // IS NULL guard; matches on name, which is the only link those rows have.
      const bf = await query(
        `UPDATE purchase_requests pr SET verified_by_id = u.id
           FROM users u
          WHERE pr.verified_by_id IS NULL AND pr.verified_by IS NOT NULL AND u.name = pr.verified_by`
      );
      if (bf.rowCount) console.log(`✅ purchase_requests verified_by_id backfilled (${bf.rowCount} row(s))`);
      console.log('✅ purchase_requests review columns/status ready');
    } catch (err) { console.log('ℹ️ purchase_requests review migration skipped:', err.message); }

    // Purchasing Management accounts — dedicated identities (admin-created) for the /purchasing
    // portal, independent of the admin-dashboard staff (users) table. Each stores its own
    // saved e-signature. Mirrors the employee_accounts pattern.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS purchasing_accounts (
          id SERIAL PRIMARY KEY,
          full_name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          status VARCHAR(50) DEFAULT 'approved',
          signature TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      console.log('✅ purchasing_accounts table ready');
    } catch (err) { console.log('ℹ️ purchasing_accounts table skipped:', err.message); }

    // Warehouse accounts — dedicated identities (admin-created) for the /warehouse portal,
    // independent of the admin-dashboard staff (users) table. Warehouse staff input and
    // update inventory items. Mirrors the purchasing_accounts pattern.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS warehouse_accounts (
          id SERIAL PRIMARY KEY,
          full_name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          status VARCHAR(50) DEFAULT 'approved',
          signature TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      // The table predates the signature column, and CREATE TABLE IF NOT EXISTS won't
      // retrofit an existing one — so ALTER explicitly.
      await query(`ALTER TABLE warehouse_accounts ADD COLUMN IF NOT EXISTS signature TEXT`);
      console.log('✅ warehouse_accounts table ready');
    } catch (err) { console.log('ℹ️ warehouse_accounts table skipped:', err.message); }

    // Sales accounts — dedicated identities for the /sales portal. Sales staff raise and
    // print sales orders. Mirrors purchasing_accounts (signature included: they sign SOs).
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS sales_accounts (
          id SERIAL PRIMARY KEY,
          full_name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          status VARCHAR(50) DEFAULT 'approved',
          signature TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      console.log('✅ sales_accounts table ready');
    } catch (err) { console.log('ℹ️ sales_accounts table skipped:', err.message); }

    // Logistics accounts — dedicated identities for the /logistics portal. They dispatch and
    // complete deliveries against approved sales orders.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS logistics_accounts (
          id SERIAL PRIMARY KEY,
          full_name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          status VARCHAR(50) DEFAULT 'approved',
          signature TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      console.log('✅ logistics_accounts table ready');
    } catch (err) { console.log('ℹ️ logistics_accounts table skipped:', err.message); }

    // Deliveries — one row per dispatched sales order, created by the /logistics portal.
    // Deliberately narrow: no drivers, no vehicles, no GPS. The previous fleet feature was
    // removed wholesale (see server/remove-fleet.js); this is a fresh, minimal record of
    // "this order went out, and this is who received it".
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS deliveries (
          id TEXT PRIMARY KEY,
          delivery_number TEXT NOT NULL UNIQUE,
          sales_order_id TEXT REFERENCES sales_orders(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatched','delivered','cancelled')),
          dispatched_by TEXT,
          dispatched_at TIMESTAMPTZ,
          delivered_at TIMESTAMPTZ,
          received_by TEXT,
          notes TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_deliveries_sales_order ON deliveries(sales_order_id)`);
      // Section D — #5/#15: a delivery can now originate from a logistics stock WITHDRAWAL rather
      // than a sales order. Such a row has no sales_order_id (already nullable) and instead carries
      // the withdrawal it came from, a free-typed destination, and a snapshot of the withdrawn line.
      await query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS withdrawal_id TEXT`);
      await query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS destination TEXT`);
      await query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS items JSONB`);
      await query(`CREATE INDEX IF NOT EXISTS idx_deliveries_withdrawal ON deliveries(withdrawal_id)`);
      // A delivery can also originate from a warehouse PO RECEIPT with DEFECTIVE units: those units
      // are shipped back to the supplier. Such a row has no sales_order_id/withdrawal_id and instead
      // carries the PO it returns for, the supplier as destination, and the defective lines snapshot.
      await query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS return_of_po_id TEXT`);
      await query(`CREATE INDEX IF NOT EXISTS idx_deliveries_return_po ON deliveries(return_of_po_id)`);
      console.log('✅ deliveries table ready');
    } catch (err) { console.log('ℹ️ deliveries table skipped:', err.message); }

    // Accounting accounts — dedicated identities (admin-created) for the /accounting portal.
    // Accounting is the FIRST gate on a purchase request: they review it (stamping their saved
    // e-signature onto the PR) before Purchasing raises a PO. Mirrors purchasing_accounts.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS accounting_accounts (
          id SERIAL PRIMARY KEY,
          full_name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          status VARCHAR(50) DEFAULT 'approved',
          signature TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      console.log('✅ accounting_accounts table ready');
    } catch (err) { console.log('ℹ️ accounting_accounts table skipped:', err.message); }

    // Link a purchase order back to the purchase request it fulfils, plus a real approval
    // record. purchase_orders is created by schema.sql (not here), so ALTER only. NOTE the
    // table is shared with Sales Orders — discriminated by order_type — so any PR-linked
    // query must filter order_type='purchase'.
    try {
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS purchase_request_id TEXT REFERENCES purchase_requests(id) ON DELETE SET NULL`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_by TEXT`);
      await query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
      console.log('✅ purchase_orders PR-link/approval columns ready');
    } catch (err) { console.log('ℹ️ purchase_orders PR-link migration skipped:', err.message); }

    // Employee saved e-signature (data-URL), used on their purchase-request printouts
    // in the "Prepared By" block. Mirrors purchasing_accounts.signature.
    try {
      await query('ALTER TABLE employee_accounts ADD COLUMN IF NOT EXISTS signature TEXT');
      console.log('✅ employee_accounts signature column ready');
    } catch (err) { console.log('ℹ️ employee_accounts signature column skipped:', err.message); }

    // Inventory withdrawal requests (employee ad-hoc withdrawals need admin approval
    // before any stock is deducted; approval performs the deduction in a transaction).
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS inventory_withdrawal_requests (
          id TEXT PRIMARY KEY,
          inventory_id TEXT REFERENCES inventory(id) ON DELETE CASCADE,
          item_name TEXT,
          quantity NUMERIC(10,2) NOT NULL,
          reason TEXT,
          requested_by_id INTEGER,
          requested_by_name TEXT,
          status TEXT CHECK (status IN ('pending','approved','rejected')) DEFAULT 'pending',
          reviewed_by TEXT,
          reviewed_at TIMESTAMPTZ,
          deducted_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      // CREATE TABLE IF NOT EXISTS won't retrofit an existing table, so migrate explicitly.
      // withdrawal_number gives the receipt something to cite; purchase_request_id groups the
      // lines of one PR withdrawal so `withdrawn` can flip only once every line is approved;
      // reviewed_by_id resolves the approving admin's signature (reviewed_by is a display name).
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS withdrawal_number TEXT`);
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS purchase_request_id TEXT`);
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS reviewed_by_id TEXT`);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawal_number ON inventory_withdrawal_requests(withdrawal_number)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_withdrawal_pr ON inventory_withdrawal_requests(purchase_request_id)`);

      // Two-stage approval: the warehouse confirms the stock is physically on the shelf, then
      // the admin authorises — and only that second step moves stock, so a rejection never has
      // to put anything back. warehouse_by_id is TEXT because an admin (users.id TEXT) may act
      // at this stage too, not only a warehouse account (SERIAL).
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS warehouse_by TEXT`);
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS warehouse_by_id TEXT`);
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS warehouse_at TIMESTAMPTZ`);
      // Section D — #5/#15: a logistics-origin withdrawal carries a delivery DESTINATION. Its
      // presence is what marks the withdrawal as one that should become a delivery on approval;
      // a production withdrawal (employee stock use) leaves it NULL and creates no delivery.
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS destination TEXT`);
      // Optional Job Order # the requester types manually (format JO-MM-DD-seq-YYYY). Free text,
      // nullable — most withdrawals have none; when present it's cited on the printed request/receipt.
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS job_order_no TEXT`);
      // BATCH withdrawals: a request can now cover MANY inventory items in one header + receipt.
      // `items` is a JSONB array of { inventoryId, itemName, quantity, unit } — mirrors
      // purchase_requests.items. The legacy single-item columns (inventory_id/item_name/quantity)
      // are kept and populated from items[0] for back-compat; existing single-item rows have
      // items='[]' and are read as a synthesized one-line array (see mapWithdrawalRequest). The
      // approval deduction loops over items when present, else falls back to the single columns.
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS items JSONB NOT NULL DEFAULT '[]'`);
      // A withdrawal can be requested from ANY portal (production/sales/accounting/purchasing/
      // logistics/warehouse/admin), and each portal's accounts live in a DIFFERENT table whose
      // SERIAL ids collide with the others'. So requested_by_id alone can't say which table holds
      // the requester's signature — record the requester's ROLE as the discriminator. And widen
      // requested_by_id to TEXT (mirrors warehouse_by_id/reviewed_by_id) so an admin id
      // (users.id, TEXT) fits without a 22P02 cast error. The widen is guarded so the one-time
      // table rewrite doesn't repeat on every boot.
      await query(`ALTER TABLE inventory_withdrawal_requests ADD COLUMN IF NOT EXISTS requested_by_role TEXT`);
      await query(`DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_name = 'inventory_withdrawal_requests'
                        AND column_name = 'requested_by_id' AND data_type = 'integer') THEN
            ALTER TABLE inventory_withdrawal_requests
              ALTER COLUMN requested_by_id TYPE TEXT USING requested_by_id::TEXT;
          END IF;
        END $$;`);
      // Legacy rows predate the discriminator. Every case that ever RESOLVED was a Production
      // (employee_accounts) request — the only table the old join read — so backfill them to
      // 'employee'. This keeps old Production receipts printing the requester's signature and
      // lets the owner still recognise their own historical rows. Runs once (then no NULLs remain).
      await query(`UPDATE inventory_withdrawal_requests SET requested_by_role = 'employee' WHERE requested_by_role IS NULL`);
      await query(`ALTER TABLE inventory_withdrawal_requests DROP CONSTRAINT IF EXISTS inventory_withdrawal_requests_status_check`);
      await query(`ALTER TABLE inventory_withdrawal_requests ADD CONSTRAINT inventory_withdrawal_requests_status_check
                     CHECK (status IN ('pending','warehouse-approved','approved','rejected'))`);
      // reviewed_by_id was written as NULL for every admin review (the token carried no `id`),
      // so the receipt's approver signature could never resolve. Recover it by name, the same
      // idempotent one-shot used for verified_by_id/approved_by_id. Now that requireAuth
      // normalises the id, new rows record it directly and this stops matching anything.
      const wbf = await query(
        `UPDATE inventory_withdrawal_requests w SET reviewed_by_id = u.id
           FROM users u
          WHERE w.reviewed_by_id IS NULL AND w.reviewed_by IS NOT NULL AND u.name = w.reviewed_by`
      );
      if (wbf.rowCount) console.log(`✅ inventory_withdrawal_requests reviewed_by_id backfilled (${wbf.rowCount} row(s))`);
      console.log('✅ inventory_withdrawal_requests table ready');
    } catch (err) { console.log('ℹ️ inventory_withdrawal_requests table skipped:', err.message); }

    // ── ERP list-endpoint performance indexes (M9) ─────────────────────────────────────────
    // The high-traffic lists all default to `ORDER BY created_at DESC` and their review screens
    // filter by status (and, for the "mine" lists, by the requester). Without an index those are
    // full table scans + a sort that grow linearly as the Pi accumulates months of data. These
    // back exactly those access paths. Idempotent (IF NOT EXISTS) and each guarded on its own so a
    // missing table/column (e.g. a legacy `transactions`) can't abort the rest. optimize-db.sql is
    // the stale source for these — it's never executed at boot and references dropped fleet tables,
    // so the useful ones are recreated here where they actually run. ERP tables ONLY — the
    // attendance/payroll indexes live in their own migration block and are deliberately untouched.
    try {
      const idx = async (sql) => { try { await query(sql); } catch (e) { console.log('ℹ️ index skipped:', e.message); } };
      await idx(`CREATE INDEX IF NOT EXISTS idx_po_created_at        ON purchase_orders(created_at)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_po_status            ON purchase_orders(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_po_created_date      ON purchase_orders(created_date)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_so_created_date      ON sales_orders(created_date)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_so_status            ON sales_orders(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_pr_created_at        ON purchase_requests(created_at)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_pr_status            ON purchase_requests(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_pr_employee_id       ON purchase_requests(employee_id)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_pr_project_id        ON purchase_requests(project_id)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_wd_created_at        ON inventory_withdrawal_requests(created_at)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_wd_status           ON inventory_withdrawal_requests(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_wd_requested_by      ON inventory_withdrawal_requests(requested_by_id)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_deliveries_created_at ON deliveries(created_at)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_deliveries_status    ON deliveries(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_mr_status            ON material_requests(status)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_mr_employee_id       ON material_requests(employee_id)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_mr_created_at        ON material_requests(created_at)`);
      await idx(`CREATE INDEX IF NOT EXISTS idx_transactions_date    ON transactions(date)`);
      console.log('✅ ERP list-endpoint indexes ready');
    } catch (err) { console.log('ℹ️ ERP index block skipped:', err.message); }

    // New-item requests. The purchase-request item picker is a strict closed list over
    // inventory, so production simply cannot request something the warehouse has never
    // stocked. This is the queue that closes that loop: production asks, the warehouse
    // creates the item (approval and creation happen in ONE transaction — see the review
    // route), and the item then becomes selectable like any other.
    //
    // Deliberately NOT built on `material_requests`, which looks adjacent but is the wrong
    // axis (employee→admin, links an EXISTING inventory_id rather than creating one) and has
    // no guard on 5 of its 6 routes. The shape here copies inventory_withdrawal_requests.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS inventory_item_requests (
          id TEXT PRIMARY KEY,
          request_number TEXT,
          item_name TEXT NOT NULL,
          description TEXT,
          unit TEXT DEFAULT 'pcs',
          reason TEXT,
          requested_by_id INTEGER,
          requested_by_name TEXT,
          status TEXT CHECK (status IN ('pending','approved','rejected')) DEFAULT 'pending',
          reviewed_by TEXT,
          reviewed_by_id INTEGER,
          reviewed_at TIMESTAMPTZ,
          -- The item the warehouse created on approval. SET NULL rather than CASCADE: if the
          -- item is later deleted, the record that it was once requested and approved stands.
          inventory_id TEXT REFERENCES inventory(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_item_request_number ON inventory_item_requests(request_number)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_item_request_status ON inventory_item_requests(status)`);
      // reviewed_by_id was declared INTEGER on the assumption the reviewer is always a
      // warehouse account (SERIAL). But this route also admits admins, whose users.id is TEXT
      // ('super-admin-owner'). That never blew up only because the admin's id was arriving as
      // undefined → NULL; the moment the token carries a real id, an admin acceptance would
      // 500 on invalid integer input. TEXT holds both, as the withdrawal table already does.
      await query(`ALTER TABLE inventory_item_requests ALTER COLUMN reviewed_by_id TYPE TEXT USING reviewed_by_id::TEXT`);
      console.log('✅ inventory_item_requests table ready');
    } catch (err) { console.log('ℹ️ inventory_item_requests table skipped:', err.message); }

    // material_requests.reviewed_by was declared INTEGER, but this route's reviewer is an
    // admin whose users.id is TEXT ('super-admin-owner'). Widen to TEXT so the authenticated
    // reviewer's id stores directly, matching the client type and the inventory_item_requests
    // fix above. Nothing JOINs or filters this column numerically.
    try {
      await query(`ALTER TABLE material_requests ALTER COLUMN reviewed_by TYPE TEXT USING reviewed_by::text`);
      console.log('✅ material_requests.reviewed_by widened to TEXT');
    } catch (err) { console.log('ℹ️ material_requests.reviewed_by migration skipped:', err.message); }

    // ===== Attendance module — Phase 0 (roster). Additive, new table only. =====
    // The workforce directory attendance/payroll hangs off. qr_token is a per-person
    // non-guessable UUID printed on their ID card; it is unique so a scan resolves to
    // exactly one person. Payroll fields (rates etc.) come in a later phase.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS persons (
          id SERIAL PRIMARY KEY,
          full_name TEXT NOT NULL,
          department TEXT,
          position TEXT,
          employment_type TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          hired_on DATE,
          last_day DATE,
          qr_token TEXT UNIQUE NOT NULL,
          biometric_id TEXT,
          pay_rate NUMERIC(12,2),
          photo_url TEXT,
          sss_ee NUMERIC(12,2),
          philhealth_ee NUMERIC(12,2),
          pagibig_ee NUMERIC(12,2),
          ot_eligible BOOLEAN DEFAULT false,
          withholding NUMERIC(12,2),
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_persons_status ON persons(status)`);
      // Admin-input pay. Its meaning is disambiguated by employment_type: for 'daily' it is the
      // daily rate, for 'monthly' the agreed monthly salary. Nullable. Added via ALTER for DBs
      // that created persons before this column. Payroll math is a later phase — this only stores
      // the number. NOTE: pay_rate is admin/roster-only and is deliberately never exposed on any
      // attendance/timesheet endpoint (Finance must not see salary on the attendance sheet).
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS pay_rate NUMERIC(12,2)`);
      // Optional employee photo for attendance verification (supervisor confirms the face matches
      // the scanned card). Stored as a small base64 image data URL — the same convention the app
      // already uses for signatures/cert scans — client-downscaled to a ~300px square thumbnail so
      // the row stays light. Nullable. Admin/roster-only; shown at the clock station on a scan.
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS photo_url TEXT`);
      // Standing per-employee government deduction amounts (employee share): SSS, PhilHealth,
      // Pag-IBIG. Sensitive, admin/roster-only — treated exactly like pay_rate and, like it, never
      // exposed on any attendance/timesheet endpoint. Nullable (may be filled in later). Stored
      // only — Phase 4 payroll reads them; no computation happens here.
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS sss_ee NUMERIC(12,2)`);
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS philhealth_ee NUMERIC(12,2)`);
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS pagibig_ee NUMERIC(12,2)`);
      // Phase 4a payroll fields. ot_eligible: who is allowed OT at all (not sensitive — the OT
      // toggle on the sheet reads it). withholding: admin-input withholding tax amount — SENSITIVE,
      // treated exactly like pay_rate/sss_ee and never exposed on any attendance/timesheet endpoint.
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS ot_eligible BOOLEAN DEFAULT false`);
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS withholding NUMERIC(12,2)`);
      // SSS enrollment: the auto-SSS (gross × 4.5%) is deducted ONLY for enrolled people. Defaults
      // TRUE so every existing person keeps the current auto-SSS unchanged; flip to FALSE for someone
      // with no SSS (then their SSS is ₱0 every period). PhilHealth/Pag-IBIG are unaffected by this
      // flag — those are controlled by their own roster values (blank = ₱0).
      await query(`ALTER TABLE persons ADD COLUMN IF NOT EXISTS sss_enrolled BOOLEAN NOT NULL DEFAULT true`);
      console.log('✅ persons table ready');
    } catch (err) { console.log('ℹ️ persons table skipped:', err.message); }

    // ===== Attendance module — Phase 1 (clock station). Additive, new tables only. =====
    // A time station is a shared PC by the door. It authenticates with its own station_token
    // (a non-guessable UUID, admin-issued) — NOT an employee login. Punches are append-only:
    // never UPDATE/DELETE a row here; corrections belong to a later adjustment table.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS attendance_stations (
          id SERIAL PRIMARY KEY,
          name TEXT,
          station_token TEXT UNIQUE NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS attendance_punches (
          id SERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          punched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          punch_type TEXT,
          station_id INTEGER REFERENCES attendance_stations(id) ON DELETE SET NULL,
          source TEXT NOT NULL DEFAULT 'station_scan',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      // Backs the per-person "latest punch today" lookup on every scan.
      await query(`CREATE INDEX IF NOT EXISTS idx_attendance_punches_person_time ON attendance_punches(person_id, punched_at DESC)`);
      console.log('✅ attendance_stations + attendance_punches tables ready');
    } catch (err) { console.log('ℹ️ attendance tables skipped:', err.message); }

    // ===== Attendance module — Phase 2 (daily sheet). Additive, new table only. =====
    // A per-person-per-day roll-up COMPUTED from the immutable attendance_punches. Raw punches
    // are never edited; this is a derived, rebuildable projection of them. worked_minutes is a
    // simple span (last_out − first_in) — NO payroll math (no OT/late/undertime/holiday/rates).
    // Rows are only built for days a person actually punched; absences are NOT fabricated here
    // (that needs a work calendar, a later phase). Rebuild is idempotent and skips locked rows.
    // pay_period_id / is_locked are populated in Phase 3 (review + lock); kept here so the table
    // shape is stable. pay_period_id has no FK yet — the pay_periods table arrives in Phase 3.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS attendance_days (
          id SERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          work_date DATE NOT NULL,
          first_in TIMESTAMPTZ,
          last_out TIMESTAMPTZ,
          worked_minutes INTEGER,
          status TEXT,
          flags JSONB DEFAULT '[]',
          pay_period_id INTEGER,
          is_locked BOOLEAN DEFAULT FALSE,
          is_adjusted BOOLEAN DEFAULT FALSE,
          ot_approved BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (person_id, work_date)
        )
      `);
      // is_adjusted guards a manually-corrected day from being silently reverted by a later
      // rebuild (rebuild skips locked AND adjusted rows). Added via ALTER for DBs that already
      // created attendance_days before Phase 3.
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS is_adjusted BOOLEAN DEFAULT FALSE`);
      // Phase 4a: per-day OT authorization (admin toggles it on the sheet). It is an approval flag
      // only — no OT pay is computed here; rebuild does NOT touch it (it's not punch-derived).
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS ot_approved BOOLEAN DEFAULT FALSE`);
      // Phase 4a: SEPARATE per-day EARLY OT authorization, alongside ot_approved (which is the
      // regular/late OT toggle). Un-clamps pre-shift-start time to paid early OT — but ONLY when set.
      // Also admin-only; also not punch-derived, so rebuild leaves it alone.
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS early_ot_approved BOOLEAN DEFAULT FALSE`);
      // Per-day "Excuse Late" authorization: an AUTHORIZED late start (e.g. a client meeting that
      // legitimately begins at 11:00). When set, the payroll compute waives that day's LATE penalty
      // entirely (deduction 0) while keeping the real IN/OUT on the record and paying the full daily
      // rate — it is a forgiveness, not a pro-rate. Admin-only, default off, not punch-derived, so
      // rebuild leaves it alone (survives rebuild exactly like ot_approved / early_ot_approved).
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS late_excused BOOLEAN DEFAULT FALSE`);
      // Work-from-home marker. Attendance rows are otherwise ONLY ever derived from station scans, so
      // a WFH day produces no row at all and the person silently reads as ABSENT -- which is exactly
      // how a whole team lost its regular-holiday pay (eligibility asks whether the prior scheduled
      // day has a first_in). This flag records "the admin vouched that this person worked, off-site".
      // Like late_excused / ot_approved it is admin-set, not punch-derived, and rebuild leaves it be.
      // It is a LABEL only: payroll never reads it, so a WFH day is paid by its times like any other.
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS is_wfh BOOLEAN NOT NULL DEFAULT false`);
      // Unpaid personal-business break minutes for the day — docked time between a middle OUT and the
      // next IN (shared :15/:30/:00 rounding on the return, free lunch carved out). Precomputed by
      // rebuildAttendanceDays from the punches; a normal 2-tap day is 0. Payroll folds it into the
      // deduction. Rebuild refreshes it only on non-frozen rows (like first_in/last_out).
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS break_minutes INTEGER NOT NULL DEFAULT 0`);
      // FIELD-LEVEL PINNING: which time fields an admin manually SET (a subset of
      // {'first_in','last_out','status'}). This replaces the all-or-nothing is_adjusted freeze so a
      // manual edit and live scans can coexist on one day: rebuild keeps the PINNED field's admin
      // value but still folds the punch-derived value into the UN-pinned fields. Rule (maintained by
      // the adjust endpoint): setting a field to a non-null value PINS it; CLEARING a field RELEASES
      // it (so a later real scan can refill it). is_adjusted is kept as a derived compat flag
      // (true ⇔ adjusted_fields is non-empty) so existing consumers keep working. Existing manually
      // corrected rows are backfilled (see runtime backfill below) so nothing reverts on first rebuild.
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS adjusted_fields TEXT[] NOT NULL DEFAULT '{}'`);
      // Last-touched stamp, so Payroll can tell whether a period's attendance changed AFTER it was
      // last computed (compute reads a snapshot into payroll_lines and never re-reads attendance_days
      // afterward -- see computed_at on payroll_lines). Deliberately added WITHOUT a default first: a
      // plain `DEFAULT NOW()` would backdate every EXISTING row to the moment this migration runs,
      // which would make every already-computed period look like its attendance had just changed the
      // instant this deploys -- including finalized periods, which can't even be recomputed. Instead,
      // existing rows are backfilled from the best honest signal available: their latest logged
      // attendance_adjustments.adjusted_at if they have one, else their own created_at. Guarded by
      // `updated_at IS NULL`, so this backfill runs exactly once and is a no-op on every later boot.
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);
      await query(`
        UPDATE attendance_days ad SET updated_at = GREATEST(ad.created_at, COALESCE(
          (SELECT MAX(aa.adjusted_at) FROM attendance_adjustments aa WHERE aa.day_id = ad.id), ad.created_at))
        WHERE ad.updated_at IS NULL`);
      await query(`ALTER TABLE attendance_days ALTER COLUMN updated_at SET DEFAULT NOW()`);
      await query(`ALTER TABLE attendance_days ALTER COLUMN updated_at SET NOT NULL`);
      // The two write paths that UPDATE an existing row (rebuild's upsert, and the admin /adjust /
      // OT / excuse-late endpoints) explicitly set updated_at = NOW() alongside their other SETs;
      // DEFAULT NOW() covers every future INSERT for free.
      await query(`CREATE INDEX IF NOT EXISTS idx_attendance_days_date ON attendance_days(work_date)`);
      console.log('✅ attendance_days table ready');
    } catch (err) { console.log('ℹ️ attendance_days table skipped:', err.message); }

    // ===== Missed-scan fixes. Additive columns only. =====
    // MANUAL PUNCHES live in attendance_punches beside the scanner's rows, marked source = 'manual'
    // with who/why (created_at is the "when"). A scanner row is never edited; a manual one is never
    // deleted either -- it is VOIDED (voided_at set), and every reader skips voided rows.
    // break_excused is the per-day twin of late_excused: admin-set, not punch-derived, so the rebuild
    // leaves it alone. It waives the personal-break DEDUCTION only; the punches and the recorded
    // break stay exactly as they were.
    try {
      await query(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS created_by TEXT`);
      await query(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS reason TEXT`);
      await query(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`);
      await query(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS voided_by TEXT`);
      await query(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS void_reason TEXT`);
      await query(`ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS break_excused BOOLEAN NOT NULL DEFAULT false`);
      console.log('✅ manual punch + break_excused columns ready');
    } catch (err) { console.log('ℹ️ manual punch columns skipped:', err.message); }

    // ===== Attendance module — Phase 3 (review + lock). Additive, new tables only. =====
    // pay_periods: semi-monthly windows (1–15, 16–end). Locking a period freezes its days.
    // attendance_adjustments: an append-only audit log of every manual correction to a day
    // (old→new value, reason, who). Raw attendance_punches are NEVER touched by a correction —
    // the punch stays the immutable source; the adjustment layers on top of the derived day.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS pay_periods (
          id SERIAL PRIMARY KEY,
          start_date DATE NOT NULL,
          end_date DATE NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          locked_by TEXT,
          locked_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (start_date, end_date)
        )
      `);
      // L5 — payroll finalize lock. Once a computed period is finalized, recompute is blocked so a
      // later settings change can't silently restate reviewed/approved payroll_lines. Admin must
      // explicitly un-finalize to recompute. Additive columns; existing rows default to not-final.
      await query(`ALTER TABLE pay_periods ADD COLUMN IF NOT EXISTS payroll_finalized BOOLEAN NOT NULL DEFAULT false`);
      await query(`ALTER TABLE pay_periods ADD COLUMN IF NOT EXISTS finalized_by TEXT`);
      await query(`ALTER TABLE pay_periods ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ`);
      // Unlock audit: who re-opened a locked (non-finalized) period, and when. Mirrors locked_by/at.
      await query(`ALTER TABLE pay_periods ADD COLUMN IF NOT EXISTS unlocked_by TEXT`);
      await query(`ALTER TABLE pay_periods ADD COLUMN IF NOT EXISTS unlocked_at TIMESTAMPTZ`);
      await query(`
        CREATE TABLE IF NOT EXISTS attendance_adjustments (
          id SERIAL PRIMARY KEY,
          day_id INTEGER NOT NULL REFERENCES attendance_days(id),
          field TEXT NOT NULL,
          old_value TEXT,
          new_value TEXT,
          reason TEXT,
          adjusted_by TEXT,
          adjusted_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_attendance_adjustments_day ON attendance_adjustments(day_id)`);
      console.log('✅ pay_periods + attendance_adjustments tables ready');
    } catch (err) { console.log('ℹ️ pay_periods/attendance_adjustments tables skipped:', err.message); }

    // Grace-allowance notices. An append-only log of what the STATION ANNOUNCED to someone whose
    // monthly grace allowance was already spent — accountability only, with NO pay effect anywhere:
    // the grace window still forgives the late in full and nothing is ever deducted for it.
    //
    // This is deliberately NOT the counter. The authoritative count is always DERIVED from
    // attendance_days.first_in (see isGraceUse / graceUsesInMonth), so it follows admin edits. The
    // announcement is judged at scan time on the RAW punch, which can later disagree with the
    // derived count — the RPi clock runs late, a day gets hand-corrected, one person taps everyone's
    // QR. Keeping the announcement separately is exactly what makes such a mismatch explainable
    // ("the station said 4th on the 8th, but that day now reads 08:00 after a correction") instead
    // of mysterious. Never read as a source of truth for how many uses someone has.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS attendance_grace_notices (
          id SERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          work_date DATE NOT NULL,
          punched_at TIMESTAMPTZ NOT NULL,
          uses_at_scan INTEGER NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_attendance_grace_notices_person_date
                     ON attendance_grace_notices(person_id, work_date)`);
      console.log('✅ attendance_grace_notices table ready');
    } catch (err) { console.log('ℹ️ attendance_grace_notices table skipped:', err.message); }

    // ONE-TIME BACKFILL of attendance_days.adjusted_fields for rows that were manually corrected
    // BEFORE field-level pinning existed (they carry is_adjusted = true but no per-field pins yet).
    // Runs only for such rows (guard: is_adjusted = true AND adjusted_fields = '{}'), so it is a no-op
    // on every boot after the first and never touches punch-derived rows.
    //
    // A field is PINNED (protected from rebuild) when EITHER: (a) the audit log shows the admin last
    // set it to a non-null value, OR (b) its stored value DIFFERS from what the raw punches would
    // rebuild to. This union can only OVER-protect — a released field provably equals its punch-derived
    // value, so the very first rebuild reproduces it byte-for-byte and nothing reverts. Then is_adjusted
    // is reconciled to its derived meaning (true ⇔ any field pinned).
    try {
      const bf = await query(`
        WITH punch_agg AS (
          SELECT person_id, (punched_at AT TIME ZONE 'Asia/Manila')::date AS work_date,
                 MIN(punched_at) FILTER (WHERE punch_type = 'in')  AS p_in,
                 MAX(punched_at) FILTER (WHERE punch_type = 'out') AS p_out
            FROM attendance_punches
           GROUP BY person_id, (punched_at AT TIME ZONE 'Asia/Manila')::date
        ),
        last_edit AS (
          SELECT DISTINCT ON (day_id, field) day_id, field, new_value
            FROM attendance_adjustments
           WHERE field IN ('first_in', 'last_out', 'status')
           ORDER BY day_id, field, adjusted_at DESC, id DESC
        )
        UPDATE attendance_days ad
           SET adjusted_fields = (
             SELECT COALESCE(array_agg(f ORDER BY f), '{}')
               FROM (
                 SELECT 'first_in' AS f
                  WHERE EXISTS (SELECT 1 FROM last_edit le WHERE le.day_id = ad.id AND le.field = 'first_in' AND le.new_value IS NOT NULL)
                     OR ad.first_in IS DISTINCT FROM pa.p_in
                 UNION
                 SELECT 'last_out'
                  WHERE EXISTS (SELECT 1 FROM last_edit le WHERE le.day_id = ad.id AND le.field = 'last_out' AND le.new_value IS NOT NULL)
                     OR ad.last_out IS DISTINCT FROM pa.p_out
                 UNION
                 SELECT 'status'
                  WHERE EXISTS (SELECT 1 FROM last_edit le WHERE le.day_id = ad.id AND le.field = 'status' AND le.new_value IS NOT NULL)
               ) picked
           )
          FROM (SELECT id, person_id, work_date FROM attendance_days WHERE is_adjusted = true AND adjusted_fields = '{}') target
          LEFT JOIN punch_agg pa ON pa.person_id = target.person_id AND pa.work_date = target.work_date
         WHERE ad.id = target.id`);
      // Reconcile is_adjusted to its derived meaning wherever it disagrees (one-time; no-op afterwards).
      await query(`UPDATE attendance_days SET is_adjusted = (cardinality(adjusted_fields) > 0)
                    WHERE is_adjusted <> (cardinality(adjusted_fields) > 0)`);
      if (bf.rowCount) console.log(`✅ attendance_days.adjusted_fields backfilled (${bf.rowCount} rows)`);
    } catch (err) { console.log('ℹ️ adjusted_fields backfill skipped:', err.message); }

    // ===== Payroll — Phase 4a (config + holidays + BALE). Additive, new tables only. =====
    // NO pay is computed anywhere in 4a — these just STORE company-policy values and inputs for
    // the Phase 4b payroll run to read. payroll_settings is a single editable row (id = 1) holding
    // every rate/rule so policy changes never need a code change.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_settings (
          id INTEGER PRIMARY KEY DEFAULT 1,
          work_start TEXT NOT NULL DEFAULT '08:00',
          work_end TEXT NOT NULL DEFAULT '17:00',
          -- Saturday is a shorter working day: same 08:00 start, ends earlier (default 16:00). Only
          -- the scheduled end differs — late is still from 08:00, and a present Saturday still pays a
          -- FULL day (not pro-rated).
          work_end_sat TEXT NOT NULL DEFAULT '16:00',
          paid_hours NUMERIC(5,2) NOT NULL DEFAULT 8,
          lunch_hours NUMERIC(5,2) NOT NULL DEFAULT 1,
          -- Free lunch window (start/end HH:MM). Used by the mid-day personal-business break dock:
          -- break time is never docked or rounded across this window (work resumes at lunch_end).
          lunch_start TEXT NOT NULL DEFAULT '12:00',
          lunch_end TEXT NOT NULL DEFAULT '13:00',
          monthly_divisor NUMERIC(6,2) NOT NULL DEFAULT 26,
          grace_minutes INTEGER NOT NULL DEFAULT 5,
          -- Tardiness ladder: 1..grace -> 0; (grace, tardy_max_start) -> tardy_mid_deduct_minutes;
          -- >= tardy_max_start -> tardy_max_deduct_minutes (cap). Defaults encode 1-5→0, 6-29→30, ≥30→60.
          tardy_mid_deduct_minutes INTEGER NOT NULL DEFAULT 30,
          tardy_max_start_minutes INTEGER NOT NULL DEFAULT 30,
          tardy_max_deduct_minutes INTEGER NOT NULL DEFAULT 60,
          -- Late rule v2 (REPLACES the tardy_* ladder above — those columns are retained only for
          -- back-compat and are NO LONGER read by the payroll compute). The scan-in is rounded UP to a
          -- boundary and the late deduction = (rounded IN − start) minutes: within late_grace → 0; up to
          -- the +tier1 mark → tier1; up to the +cutoff mark → cutoff; past the cutoff, fixed
          -- late_block-minute steps with NO cap. Landing exactly on a mark stays; ≥1 min past bumps to
          -- the next block. Deduction = counted late minutes × per-minute rate.
          late_grace_minutes INTEGER NOT NULL DEFAULT 10,
          late_tier1_minutes INTEGER NOT NULL DEFAULT 30,
          late_cutoff_minutes INTEGER NOT NULL DEFAULT 60,
          late_block_minutes INTEGER NOT NULL DEFAULT 15,
          -- Too-late-to-work cutoff: a clock-in later than (that day's shift end − this many minutes)
          -- makes the WHOLE day ABSENT (₱0) — no half day, no pay. Default 60 → weekday latest-in 16:00,
          -- Saturday 15:00 (derived per day from work_end / work_end_sat).
          late_absent_buffer_minutes INTEGER NOT NULL DEFAULT 60,
          ot_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.25,
          -- LATE-OT buffer: an employee must stay at least this many hours past shift end before any
          -- late OT is earned (default 1h). Once past the buffer, ALL time past shift end counts.
          -- Applies to the late/after-shift side only — early OT has NO buffer (real time from IN).
          ot_grace_hours NUMERIC(5,2) NOT NULL DEFAULT 1,
          sunday_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.30,
          regular_holiday_multiplier NUMERIC(5,2) NOT NULL DEFAULT 2.00,
          special_holiday_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.30,
          -- Whether a SPECIAL holiday that is NOT worked pays 1 day to eligible people. Default
          -- FALSE = DOLE "no work, no pay". Regular not-worked holidays always pay (per labor law).
          special_holiday_not_worked_paid BOOLEAN NOT NULL DEFAULT false,
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          CONSTRAINT payroll_settings_singleton CHECK (id = 1)
        )
      `);
      // Added via ALTER for DBs created before these columns existed.
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS special_holiday_not_worked_paid BOOLEAN NOT NULL DEFAULT false`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS work_end_sat TEXT NOT NULL DEFAULT '16:00'`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS ot_grace_hours NUMERIC(5,2) NOT NULL DEFAULT 1`);
      // Late rule v2 columns. ADD COLUMN ... NOT NULL DEFAULT backfills the existing singleton row with
      // the new-policy defaults on boot, so the live compute uses the correct values without a data edit.
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS late_grace_minutes INTEGER NOT NULL DEFAULT 10`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS late_tier1_minutes INTEGER NOT NULL DEFAULT 30`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS late_cutoff_minutes INTEGER NOT NULL DEFAULT 60`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS late_block_minutes INTEGER NOT NULL DEFAULT 15`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS late_absent_buffer_minutes INTEGER NOT NULL DEFAULT 60`);
      // Free lunch window for the mid-day personal-business break dock.
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS lunch_start TEXT NOT NULL DEFAULT '12:00'`);
      await query(`ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS lunch_end TEXT NOT NULL DEFAULT '13:00'`);
      // Seed the single policy row with the defaults above (no-op once it exists).
      await query(`INSERT INTO payroll_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);

      await query(`
        CREATE TABLE IF NOT EXISTS holidays (
          id SERIAL PRIMARY KEY,
          holiday_date DATE NOT NULL,
          name TEXT,
          type TEXT NOT NULL DEFAULT 'regular',
          created_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (holiday_date)
        )
      `);

      // Per-period cash advance (BALE) per person — admin-input, captured for 4b to deduct. One
      // amount per (period, person). No FKs beyond the logical link, matching pay_period_id usage.
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_bale (
          id SERIAL PRIMARY KEY,
          pay_period_id INTEGER NOT NULL,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          amount NUMERIC(12,2),
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (pay_period_id, person_id)
        )
      `);
      // Who last set the BALE. Additive — the eight rows that predate this keep NULL, which
      // honestly reads as "set before changes were recorded" rather than naming someone.
      await query(`ALTER TABLE payroll_bale ADD COLUMN IF NOT EXISTS updated_by TEXT`);
      // Append-only trail of every BALE change. A BALE is the one payroll input that REDUCES
      // take-home pay, so a wrong figure is money the employee does not receive — and until now the
      // only trace of a change was updated_at moving, with no who and no previous value. Mirrors
      // attendance_adjustments, but keyed on (period, person): a BALE has no attendance day to hang
      // off. Never updated or deleted, only inserted into.
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_bale_adjustments (
          id SERIAL PRIMARY KEY,
          pay_period_id INTEGER NOT NULL,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          old_amount NUMERIC(12,2),
          new_amount NUMERIC(12,2),
          reason TEXT,
          changed_by TEXT,
          changed_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_payroll_bale_adj ON payroll_bale_adjustments(pay_period_id, person_id)`);
      console.log('✅ payroll_settings + holidays + payroll_bale (+ change log) tables ready');
    } catch (err) { console.log('ℹ️ payroll 4a tables skipped:', err.message); }

    // ===== Payroll — Phase 4b (computed results). Additive, new table only. =====
    // One computed line per person per LOCKED period, with the full breakdown so the numbers can be
    // verified against a real payslip. `breakdown` (JSONB) holds the reference values and per-day
    // detail. Compute is idempotent — re-running upserts the same rows. All inputs are READ from
    // locked attendance + roster + payroll_settings; nothing here modifies those sources.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_lines (
          id SERIAL PRIMARY KEY,
          pay_period_id INTEGER NOT NULL,
          person_id INTEGER NOT NULL REFERENCES persons(id),
          employment_type TEXT,
          days_present INTEGER,
          absent_days INTEGER,
          base_pay NUMERIC(12,2),
          ot_hours NUMERIC(8,2),
          ot_pay NUMERIC(12,2),
          sunday_pay NUMERIC(12,2),
          holiday_pay NUMERIC(12,2),
          late_minutes INTEGER,
          undertime_minutes INTEGER,
          late_undertime_deduction NUMERIC(12,2),
          sss_ee NUMERIC(12,2),
          philhealth_ee NUMERIC(12,2),
          pagibig_ee NUMERIC(12,2),
          withholding NUMERIC(12,2),
          bale NUMERIC(12,2),
          gross NUMERIC(12,2),
          net NUMERIC(12,2),
          breakdown JSONB,
          computed_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (pay_period_id, person_id)
        )
      `);
      console.log('✅ payroll_lines table ready');
    } catch (err) { console.log('ℹ️ payroll_lines table skipped:', err.message); }

    // ===== Payroll adjustment lines (additive, new tables only). See the PAYROLL ADJUSTMENT LINES block. =====
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_adjustments (
          id BIGSERIAL PRIMARY KEY,
          period_id INTEGER NOT NULL REFERENCES pay_periods(id),
          person_id INTEGER NOT NULL REFERENCES persons(id),
          kind TEXT NOT NULL CHECK (kind IN ('earning', 'deduction')),
          label TEXT NOT NULL CHECK (btrim(label) <> ''),
          amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
          reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
          created_by TEXT,
          created_by_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          voided_at TIMESTAMPTZ,
          voided_by TEXT,
          voided_by_id TEXT,
          void_reason TEXT,
          CONSTRAINT payroll_adjustments_void_needs_reason
            CHECK (voided_at IS NULL OR btrim(COALESCE(void_reason, '')) <> '')
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_payroll_adjustments_period ON payroll_adjustments(period_id, person_id)`);
      // Append-only trail, written in the same transaction as each add / void. Never updated or deleted.
      await query(`
        CREATE TABLE IF NOT EXISTS payroll_adjustment_log (
          id BIGSERIAL PRIMARY KEY,
          adjustment_id BIGINT NOT NULL,
          period_id INTEGER NOT NULL,
          person_id INTEGER NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('add', 'void')),
          kind TEXT, label TEXT, amount NUMERIC(14,2), reason TEXT,
          changed_by TEXT,
          changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      console.log('✅ payroll_adjustments (+ log) tables ready');
      // 13th month: basic pay earned outside the system, per employee per year (editable, every change logged).
      await query(`
        CREATE TABLE IF NOT EXISTS thirteenth_month_prior (
          person_id INTEGER NOT NULL REFERENCES persons(id),
          year INTEGER NOT NULL,
          amount NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
          notes TEXT,
          updated_by TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (person_id, year)
        )
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS thirteenth_month_prior_log (
          id BIGSERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL,
          year INTEGER NOT NULL,
          old_amount NUMERIC(14,2),
          new_amount NUMERIC(14,2) NOT NULL,
          notes TEXT,
          changed_by TEXT,
          changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      console.log('✅ thirteenth_month_prior (+ log) tables ready');
    } catch (err) { console.log('ℹ️ payroll_adjustments tables skipped:', err.message); }

    console.log('✅ All migrations complete');
  } catch (err) {
    console.error('❌ Migration error:', err.message);
  }
}

// Test DB connection on startup
testConnection().then(async () => {
  // STEP 4: VERIFY RENDER DATABASE CONNECTION
  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    const maskedUrl = dbUrl.replace(/\/\/([^:]+):([^@]+)@/, '//***:***@');
    console.log('🔗 DATABASE CONNECTION VERIFIED:');
    console.log(`  - URL: ${maskedUrl}`);
    console.log(`  - Host: ${dbUrl.includes('@') ? dbUrl.split('@')[1].split('/')[0] : 'unknown'}`);
    console.log(`  - Database: ${dbUrl.split('/').pop() || 'unknown'}`);
  } else {
    console.log('❌ DATABASE_URL NOT SET');
  }

  // Run migrations to ensure all tables exist
  await runMigrations();
  
  // Ensure super admin exists after DB connection
  const { ensureSuperAdmin } = await import('./ensure-super-admin.js');
  await ensureSuperAdmin();
}).catch(() => {
  console.log('Database not ready. Start TimescaleDB/PostgreSQL and run: node server/init.js');
});

// ----- Auth (no auth required) -----
// POST /api/auth/register
app.post('/api/auth/register', registerRateLimit, async (req, res) => {
  try {
    const { email, password, name, role } = req.body;
    if (!email || !password || !name || !role) {
      return res.status(400).json({ error: 'Email, password, name, and role are required' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email).trim())) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    // Self-service signup may only request a non-privileged 'employee' account or an
    // 'admin' account (which goes through the super-admin approval queue below).
    // Reject any other role so a caller can't self-provision purchasing/office_admin/owner.
    const SELF_SIGNUP_ROLES = ['employee', 'admin'];
    if (!SELF_SIGNUP_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }

    // Check if user already exists
    const existing = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Email already registered' });
    }
    
    if (role === 'admin') {
      // Admin: create approval request
      const pendingReq = await query(
        'SELECT id FROM admin_approval_requests WHERE LOWER(email) = LOWER($1) AND status = $2',
        [email, 'pending']
      );
      if (pendingReq.rows.length > 0) {
        return res.status(400).json({
          error: 'You already have a pending admin request. A super admin will review it.',
          code: 'PENDING_ADMIN_REQUEST',
        });
      }
      const reqId = 'req-' + Date.now();
      const hashedPassword = await hashPassword(password);
      await query(
        'INSERT INTO admin_approval_requests (id, email, name, password_hash, status) VALUES ($1, $2, $3, $4, $5)',
        [reqId, email.toLowerCase(), name, hashedPassword, 'pending']
      );
      sendEmailToAdminsNewRequest(email.toLowerCase(), name).catch((err) => {
        console.error('[Email] Failed to notify admins of new request:', err.message);
        if (err.response) console.error('[Email] Response:', err.response);
      });
      return res.status(202).json({
        message: 'Admin request submitted. A super admin (Developer/Owner) will review and approve your account.',
        code: 'ADMIN_REQUEST_SUBMITTED',
      });
    }

    // Employee: create account immediately
    const id = 'u-' + Date.now();
    const hashedPassword = await hashPassword(password);
    await query(
      'INSERT INTO users (id, email, password_hash, name, role, is_super_admin) VALUES ($1, $2, $3, $4, $5, false)',
      [id, email.toLowerCase(), hashedPassword, name, role]
    );
    const token = signToken({ id, userId: id, role, email: email.toLowerCase(), name, isSuperAdmin: false });
    res.status(201).json({
      user: { id, email: email.toLowerCase(), name, role, isSuperAdmin: false },
      token,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  try {
    // Minimal request log — no email/content-type (PII + noise).
    console.log('🔑 Login attempt');

    const { email, password } = req.body;

    if (!email || !password) {
      console.log('❌ MISSING_FIELDS');
      return res.status(400).json({ 
        error: 'Email and password are required',
        reason: 'MISSING_FIELDS'
      });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email).trim())) {
      console.log('❌ INVALID_EMAIL_FORMAT');
      return res.status(401).json({ 
        error: 'Invalid email format',
        reason: 'INVALID_EMAIL_FORMAT'
      });
    }
    
    // STEP 2: FINAL LOGIN SQL WITH CASE-INSENSITIVE LOOKUP
    const result = await query(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email]
    );
    
    const user = result.rows[0];

    // Generic response for both unknown-email and wrong-password to prevent
    // account enumeration. Unknown email must be a 401, not a thrown 500.
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password', reason: 'INVALID_CREDENTIALS' });
    }

    const passwordMatch = await comparePassword(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Invalid email or password', reason: 'INVALID_CREDENTIALS' });
    }

    // Block deactivated staff accounts (is_active added by CRM migration; null/undefined = active)
    if (user.is_active === false) {
      console.log(`❌ ACCOUNT_DEACTIVATED: ${email.toLowerCase()}`);
      return res.status(403).json({ error: 'This account has been deactivated', reason: 'ACCOUNT_DEACTIVATED' });
    }

    console.log(`✅ Login successful (role: ${user.role})`);
    const isSuperAdmin = !!user.is_super_admin;
    // `id` alongside `userId`: every portal login signs `id` and all shared code reads it, so
    // omitting it here is what made `req.user.id` undefined for admins. requireAuth normalises
    // either shape (so existing sessions still work) — this makes new tokens honest.
    // `userId` stays: four routes still read it.
    const token = signToken({
      id: user.id,
      userId: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
      isSuperAdmin,
    });
    res.json({
      user: { id: user.id, email: user.email, name: user.name, role: user.role, isSuperAdmin },
      token,
    });
  } catch (err) {
    console.error('[Login Error]', err);
    res.status(500).json({ error: err.message });
  }
});
// [removed] Phone/Mobile GPS endpoints (/api/phone-location*, /api/mobile*) — GPS feature removed.

// ----- Public read-only data endpoints (no auth required for Overview dashboard) -----

// Counts for the admin sidebar's attention badges — only what the admin must action NEXT:
//   purchase_requests reviewed (awaiting the admin's verify),
//   purchase_orders   pending  (awaiting the admin's approval),
//   withdrawals       warehouse-approved (warehouse released, awaiting the admin).
// Live COUNTs, not notification rows: these are STATES of records, so the count is always
// correct no matter where a record was actioned — no event plumbing to drift out of sync.
// One round-trip; the sidebar polls it.
// requireAuth is explicit because this route is registered BEFORE the global
// app.use('/api', requireAuth) further down — without it, req.user would be undefined and
// requireRole would 403 every caller (including a valid admin).
// Scheduled working days (Mon-Sat, not a holiday) whose punches look incomplete: exactly one punch, an
// odd number of them, or a first punch after 12:00. Read straight from attendance_punches (VOIDED rows
// ignored) because day rows only exist once someone clicks Rebuild -- an alert that waited for the
// roll-up would not exist on the day it is meant to catch. Left out: days in a LOCKED period, and days
// already dealt with by hand (any pinned IN/OUT/status, or a WFH day). A day fixed with "Add missed scan"
// simply stops matching, so nothing needs clearing. TODAY is special: an odd count is normal while
// someone is still working, so it only counts once it is past 20:00 Manila; a first punch after noon
// counts straight away (that is the "scanned once on the way out" case). Looks back 31 days.
const MISSED_SCAN_TODAY_AFTER = '20:00';
async function missedScanAlerts() {
  const r = await query(
    `SELECT g.person_id, pe.full_name, to_char(g.d,'YYYY-MM-DD') AS work_date, g.n,
            to_char(g.first_local,'HH24:MI') AS first_time, g.first_type,
            (g.first_local::time > TIME '12:00') AS late_first,
            COUNT(*) OVER()::int AS total
       FROM (
         SELECT person_id, (punched_at AT TIME ZONE 'Asia/Manila')::date AS d, COUNT(*)::int AS n,
                MIN(punched_at AT TIME ZONE 'Asia/Manila') AS first_local,
                (ARRAY_AGG(punch_type ORDER BY punched_at, id))[1] AS first_type
           FROM attendance_punches
          WHERE voided_at IS NULL
            AND (punched_at AT TIME ZONE 'Asia/Manila')::date >= (NOW() AT TIME ZONE 'Asia/Manila')::date - 31
          GROUP BY person_id, (punched_at AT TIME ZONE 'Asia/Manila')::date
       ) g
       JOIN persons pe ON pe.id = g.person_id
      WHERE EXTRACT(DOW FROM g.d) <> 0
        AND NOT EXISTS (SELECT 1 FROM holidays h WHERE h.holiday_date = g.d)
        AND (pe.hired_on IS NULL OR g.d >= pe.hired_on)
        AND (pe.last_day IS NULL OR g.d <= pe.last_day)
        AND NOT EXISTS (SELECT 1 FROM attendance_days ad
                         WHERE ad.person_id = g.person_id AND ad.work_date = g.d
                           AND (ad.is_locked OR cardinality(ad.adjusted_fields) > 0 OR ad.is_wfh))
        AND NOT EXISTS (SELECT 1 FROM pay_periods pp
                         WHERE pp.status = 'locked' AND g.d BETWEEN pp.start_date AND pp.end_date)
        AND ( g.first_local::time > TIME '12:00'
              OR ( g.n % 2 = 1
                   AND ( g.d < (NOW() AT TIME ZONE 'Asia/Manila')::date
                         OR (NOW() AT TIME ZONE 'Asia/Manila')::time >= TIME '${MISSED_SCAN_TODAY_AFTER}' ) ) )
      ORDER BY g.d DESC, pe.full_name
      LIMIT 50`);
  const items = r.rows.map(x => {
    const why = [];
    if (x.n === 1) why.push(`only one punch (${x.first_time}, logged as ${String(x.first_type || '').toUpperCase()})`);
    else if (x.n % 2 === 1) why.push(`${x.n} punches — an IN or OUT is missing`);
    if (x.late_first && x.n !== 1) why.push(`first punch after 12:00 (${x.first_time})`);
    else if (x.late_first) why.push('after 12:00');
    return { person_id: x.person_id, name: x.full_name, work_date: x.work_date, punches: x.n, why: why.join('; ') };
  });
  return { count: r.rows.length ? r.rows[0].total : 0, items };
}

app.get('/api/admin/queue-counts', requireAuth, requireRole(['admin']), async (req, res) => {
  try {
    const r = await query(
      `SELECT
         (SELECT COUNT(*) FROM purchase_requests WHERE status = 'reviewed')::int AS purchase_requests,
         -- Section C — #12: the admin's PO queue is now the SECOND gate, so it counts orders
         -- Accounting has passed ('accounting-approved'), not raw 'pending' ones.
         (SELECT COUNT(*) FROM purchase_orders WHERE status = 'accounting-approved')::int AS purchase_orders,
         (SELECT COUNT(*) FROM inventory_withdrawal_requests WHERE status = 'warehouse-approved')::int AS withdrawals`
    );
    const row = r.rows[0];
    // Grace-allowance notices announced at the station THIS calendar month. NAMED, because "3
    // employees" tells whoever has to have the conversation nothing. Read from the announcement log
    // rather than recomputed, because the question this card answers is "who was already told", which
    // is what the admin follows up on. No money in this payload — accountability only.
    // Isolated in its own try: a failure here must never blank the queue badges beside it.
    let graceNotices = { count: 0, people: [] };
    try {
      const g = await query(
        `SELECT p.full_name, to_char(gn.work_date,'YYYY-MM-DD') AS work_date, gn.uses_at_scan
           FROM attendance_grace_notices gn
           JOIN persons p ON p.id = gn.person_id
          WHERE to_char(gn.work_date,'YYYY-MM')
                = to_char((NOW() AT TIME ZONE 'Asia/Manila')::date,'YYYY-MM')
          ORDER BY gn.work_date DESC, p.full_name
          LIMIT 20`
      );
      graceNotices = {
        count: g.rows.length,
        people: g.rows.map(x => ({ name: x.full_name, work_date: x.work_date, uses: x.uses_at_scan })),
      };
    } catch { /* leave it empty — the badges matter more than this card */ }
    // Overdue receivables: an invoice with an outstanding balance where the amount that should
    // have been collected BY TODAY has not been. For split terms only the down payment is due at
    // the first date, so a client who paid their DP on time is not counted while the balance still
    // has time to run. Derived from the payment rows — there is no stored status to go stale.
    // Isolated like graceNotices above: the queue badges matter more than this card.
    let overdueInvoices = 0;
    try {
      const o = await query(
        `SELECT COUNT(*)::int AS n
             FROM billing_invoices bi
             LEFT JOIN (SELECT billing_invoice_id, SUM(amount) AS paid
                          FROM invoice_payments WHERE voided_at IS NULL
                         GROUP BY billing_invoice_id) p ON p.billing_invoice_id = bi.id
            WHERE bi.voided_at IS NULL
              AND bi.due_date IS NOT NULL
              AND COALESCE(p.paid, 0) < bi.total_amount_due
              AND COALESCE(p.paid, 0) < CASE
                    WHEN bi.due_date_2 IS NOT NULL
                         AND bi.due_date_2 <= (NOW() AT TIME ZONE 'Asia/Manila')::date THEN bi.total_amount_due
                    WHEN bi.due_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date
                         AND bi.dp_percent IS NOT NULL AND bi.due_date_2 IS NOT NULL
                         THEN ROUND(bi.total_amount_due * bi.dp_percent / 100, 2)
                    WHEN bi.due_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date THEN bi.total_amount_due
                    ELSE 0 END`);
      overdueInvoices = o.rows[0].n;
    } catch { /* leave it at 0 — the badges matter more than this card */ }
    // Days that look like a scan was missed -- derived from the raw punches on every read, nothing
    // stored. Isolated like the cards above.
    let missedScans = { count: 0, items: [] };
    try { missedScans = await missedScanAlerts(); } catch (e) { console.error('[missed-scans] skipped:', e.message); }
    res.json({
      purchaseRequests: row.purchase_requests,
      purchaseOrders: row.purchase_orders,
      withdrawals: row.withdrawals,
      overdueInvoices,
      graceNotices,
      missedScans,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/purchase-orders', requireAuth, async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;
    // Columns are table-qualified: this now joins purchase_requests, so bare `status` /
    // `created_date` would be ambiguous.
    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;
    if (startDate && endDate) {
      whereClause += ` AND po.created_date >= $${paramIndex++} AND po.created_date <= $${paramIndex++}`;
      params.push(startDate, endDate);
    }
    if (status) {
      whereClause += ` AND po.status = $${paramIndex++}`;
      params.push(status);
    }
    // Section D — #10: inbound receiving moved from Logistics to the WAREHOUSE. An order only
    // reaches the warehouse once an admin has approved it, so a pending/in-review one is not
    // theirs to see. Enforced here rather than in the portal: filtering client-side would still
    // ship the data. (Logistics no longer reads purchase_orders at all — its inbound tab is gone;
    // its withdrawal-origin deliveries live on the deliveries table instead.)
    if (effectiveRole(req.user) === 'warehouse') {
      whereClause += ` AND po.status IN ('approved','in-progress','RECEIVED','cancelled')`;
    }
    const pg = pageClause(req, params.length + 1);
    const result = await query(
      `SELECT po.id, po.po_number, po.client, po.description, po.amount, po.status, po.created_date, po.delivery_date,
              po.assigned_assets, po.order_type, po.doc_date, po.prepared_by, po.reviewed_by, po.supplier_address,
              po.supplier_contact, po.payment_terms, po.terms_and_conditions, po.supplier_id, po.po_type, po.payment_mode, po.vat_type,
              po.purchase_request_id, po.approved_by, po.approved_at, pr.pr_number, pr.status AS pr_status,
              po.in_transit_at, po.in_transit_by, po.received_at, po.received_by,
              po.cancelled_at, po.cancelled_by, po.delivery_notes, po.received_lines,
              po.processed_by, po.processed_at,
              po.po_reviewed_by, po.po_reviewed_at,
              -- The printed order names the people who actually acted on the REQUEST: the
              -- employee who filed it, the accounting staffer who reviewed it, and the admin
              -- who approved it. All live on purchase_requests, which this query already joins.
              pr.employee_name AS pr_employee_name, pr.created_at AS pr_created_at,
              pr.checked_by AS pr_checked_by, pr.checked_at AS pr_checked_at,
              pr.verified_by AS pr_verified_by, pr.verified_at AS pr_verified_at,
              s.tin AS supplier_tin,
              ${PO_ALLOC_COLS}
       FROM purchase_orders po
       LEFT JOIN purchase_requests pr ON pr.id = po.purchase_request_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       ${PO_ALLOC_JOINS}
       -- created_at (the real insert TIMESTAMPTZ), not created_date: created_date is a DATE, so
       -- every order raised on the same day tied and Postgres returned them in arbitrary order —
       -- the newest was NOT reliably on top. po_number is the deterministic final tiebreaker.
       -- created_date stays the user-facing "PO Date" (it can be back-dated via doc_date).
       ${whereClause} ORDER BY po.created_at DESC, po.po_number DESC${pg.sql}`,
      [...params, ...pg.params]
    );
    res.json(result.rows.map(row => ({
      id: row.id,
      poNumber: row.po_number,
      client: row.client,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
      orderType: row.order_type,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      supplierAddress: row.supplier_address,
      supplierContact: row.supplier_contact,
      paymentTerms: row.payment_terms,
      poType: row.po_type ?? null,
      paymentMode: row.payment_mode ?? null,
      vatType: row.vat_type ?? null,
      termsAndConditions: row.terms_and_conditions,
      supplierId: row.supplier_id ?? null,
      // From the linked supplier record. Null on orders raised before supplier_id was
      // populated — the printout omits the TIN line rather than showing a blank.
      supplierTin: row.supplier_tin ?? null,
      purchaseRequestId: row.purchase_request_id,
      prNumber: row.pr_number ?? null,
      // A rejected PO stays 'pending' (its CHECK has no 'disapproved') — the rejection lives on
      // the request. Without prStatus a consumer cannot tell "awaiting admin" from "rejected".
      prStatus: row.pr_status ?? null,
      ...mapPoAllocation(row),
      // Section C — #12: the printed order now has THREE signees, in the order they act:
      //   Prepared By — purchasing (processedBy/processedAt)
      //   Reviewed By — accounting (poReviewedBy/poReviewedAt)
      //   Approved By — admin      (approvedBy/approvedAt), stamped only on approval
      approvedBy: row.approved_by ?? null,
      approvedAt: row.approved_at ?? null,
      processedBy: row.processed_by ?? null,
      processedAt: row.processed_at ?? null,
      poReviewedBy: row.po_reviewed_by ?? null,
      poReviewedAt: row.po_reviewed_at ?? null,
      // Still surfaced for the request-side history (PR review report, next-dept hints), but no
      // longer signatories on the ORDER document:
      requestedBy: row.pr_employee_name ?? null,
      requestedAt: row.pr_created_at ?? null,
      checkedBy: row.pr_checked_by ?? null,
      checkedAt: row.pr_checked_at ?? null,
      verifiedBy: row.pr_verified_by ?? null,
      verifiedAt: row.pr_verified_at ?? null,
      // Logistics' confirmation trail (PUT /api/purchase-orders/:id/delivery).
      inTransitAt: row.in_transit_at ?? null,
      inTransitBy: row.in_transit_by ?? null,
      receivedAt: row.received_at ?? null,
      receivedBy: row.received_by ?? null,
      cancelledAt: row.cancelled_at ?? null,
      cancelledBy: row.cancelled_by ?? null,
      deliveryNotes: row.delivery_notes ?? null,
      // What went onto the shelf when this was received, so the delivery receipt can be
      // reprinted from the list rather than only from the one PUT response. NULL means the
      // receipt predates this record — NOT that nothing was added; the document distinguishes
      // the two, because these orders did add stock.
      receivedLines: row.received_lines ?? null,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sales-orders', requireAuth, async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;
    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;
    if (startDate && endDate) {
      whereClause += ` AND created_date >= $${paramIndex++} AND created_date <= $${paramIndex++}`;
      params.push(startDate, endDate);
    }
    if (status) {
      whereClause += ` AND status = $${paramIndex++}`;
      params.push(status);
    }
    const pg = pageClause(req, params.length + 1);
    const result = await query(
      `SELECT id, so_number, client, customer_id, description, amount, cost_amount, line, source, inquiry_id, status, created_date, delivery_date, assigned_assets,
              doc_date, prepared_by, reviewed_by, customer_address, customer_contact, payment_terms, terms_and_conditions
       FROM sales_orders ${whereClause} ORDER BY created_date DESC${pg.sql}`,
      [...params, ...pg.params]
    );
    res.json(result.rows.map(row => ({
      id: row.id,
      soNumber: row.so_number,
      client: row.client,
      customerId: row.customer_id,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      customerAddress: row.customer_address,
      customerContact: row.customer_contact,
      paymentTerms: row.payment_terms,
      termsAndConditions: row.terms_and_conditions,
      description: row.description,
      amount: parseFloat(row.amount),
      costAmount: row.cost_amount === null ? null : parseFloat(row.cost_amount),
      line: row.line,
      source: row.source,
      inquiryId: row.inquiry_id,
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory', requireAuth, async (req, res) => {
  try {
    const result = await query(
      `SELECT id, item_code, item_name, description, quantity, unit, reorder_level, unit_cost, location, supplier, supplier_id
       FROM inventory ORDER BY item_name ASC`
    );
    res.json(result.rows.map(row => ({
      id: row.id,
      itemCode: row.item_code,
      itemName: row.item_name,
      description: row.description,
      quantity: parseFloat(row.quantity),
      unit: row.unit,
      reorderLevel: parseFloat(row.reorder_level),
      unitCost: parseFloat(row.unit_cost),
      totalCost: parseFloat(row.quantity) * parseFloat(row.unit_cost),
      location: row.location,
      supplier: row.supplier,
      supplierId: row.supplier_id,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/miscellaneous', requireAuth, async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;
    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;
    if (startDate && endDate) {
      whereClause += ` AND transaction_date >= $${paramIndex++} AND transaction_date <= $${paramIndex++}`;
      params.push(startDate, endDate);
    }
    if (status) {
      whereClause += ` AND status = $${paramIndex++}`;
      params.push(status);
    }
    const result = await query(
      `SELECT id, description, amount, status, transaction_date, category, notes
       FROM miscellaneous ${whereClause} ORDER BY transaction_date DESC`,
      params
    );
    res.json(result.rows.map(row => ({
      id: row.id,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      transactionDate: row.transaction_date,
      category: row.category,
      notes: row.notes,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [removed] /api/delivery-metrics and /api/test-delivery — Delivery feature removed.

// ----- PUBLIC AUTH ENDPOINTS (no token required) -----

// Employee self-registration is disabled — admins now create employee accounts
// (see POST /api/admin/employees). Kept as a 403 so old clients get a clear message.
app.post('/api/employee/register', (req, res) => {
  res.status(403).json({ error: 'Self-registration is disabled — ask your admin to create your account.' });
});

// Employee Login
app.post('/api/employee/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query(
      'SELECT * FROM employee_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email]
    );
    
    if (result.rows.length === 0) {
      return res.status(401).json({ 
        error: 'Invalid credentials' 
      });
    }
    
    const employee = result.rows[0];
    
    if (employee.status === 'pending') {
      return res.status(403).json({ 
        error: 'Account pending admin approval' 
      });
    }
    
    if (employee.status === 'rejected') {
      return res.status(403).json({
        error: 'Account has been rejected'
      });
    }

    if (employee.status === 'deactivated') {
      return res.status(403).json({ error: 'This account has been deactivated' });
    }

        const valid = await bcrypt.compare(
      password, employee.password_hash
    );
    if (!valid) {
      return res.status(401).json({ 
        error: 'Invalid credentials' 
      });
    }
    
    const token = signToken({
      id: employee.id,
      email: employee.email,
      role: 'employee',
      name: employee.full_name,
    });
    
    res.json({ 
      token, 
      employee: {
        id: employee.id,
        full_name: employee.full_name,
        email: employee.email,
        department: employee.department,
        position: employee.position
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Purchasing Management portal login — its OWN independent auth (separate from the admin
// dashboard's staff auth). Accounts live in purchasing_accounts, created by an admin.
// Issues a JWT with role 'purchasing' so it passes the purchasing-only route guards.
app.post('/api/purchasing/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query('SELECT * FROM purchasing_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const acct = result.rows[0];
    if (acct.status === 'deactivated') return res.status(403).json({ error: 'This account has been deactivated' });
    const valid = await bcrypt.compare(password, acct.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken({ id: acct.id, email: acct.email, role: 'purchasing', name: acct.full_name });
    res.json({ token, purchasing: { id: acct.id, full_name: acct.full_name, email: acct.email, phone: acct.phone } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Warehouse portal login — its OWN independent auth (separate from the admin dashboard's
// staff auth). Accounts live in warehouse_accounts, created by an admin. Issues a JWT with
// role 'warehouse' so it passes the warehouse-scoped route guards (inventory create/update).
app.post('/api/warehouse/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query('SELECT * FROM warehouse_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const acct = result.rows[0];
    if (acct.status === 'deactivated') return res.status(403).json({ error: 'This account has been deactivated' });
    const valid = await bcrypt.compare(password, acct.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken({ id: acct.id, email: acct.email, role: 'warehouse', name: acct.full_name });
    res.json({ token, warehouse: { id: acct.id, full_name: acct.full_name, email: acct.email, phone: acct.phone } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Accounting portal login — its OWN independent auth (separate from the admin dashboard's
// staff auth). Accounts live in accounting_accounts, created by an admin. Issues a JWT with
// role 'accounting' so it passes the accounting-scoped guards (PR review, projects).
app.post('/api/accounting/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query('SELECT * FROM accounting_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const acct = result.rows[0];
    if (acct.status === 'deactivated') return res.status(403).json({ error: 'This account has been deactivated' });
    const valid = await bcrypt.compare(password, acct.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken({ id: acct.id, email: acct.email, role: 'accounting', name: acct.full_name });
    res.json({ token, accounting: { id: acct.id, full_name: acct.full_name, email: acct.email, phone: acct.phone } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sales portal login — its OWN independent auth. Accounts live in sales_accounts, created by
// an admin. Issues a JWT with role 'sales' so it passes the sales-order write guards.
app.post('/api/sales/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query('SELECT * FROM sales_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const acct = result.rows[0];
    if (acct.status === 'deactivated') return res.status(403).json({ error: 'This account has been deactivated' });
    const valid = await bcrypt.compare(password, acct.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken({ id: acct.id, email: acct.email, role: 'sales', name: acct.full_name });
    res.json({ token, sales: { id: acct.id, full_name: acct.full_name, email: acct.email, phone: acct.phone } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Logistics portal login — its OWN independent auth. Accounts live in logistics_accounts,
// created by an admin. Issues a JWT with role 'logistics' for the delivery routes.
app.post('/api/logistics/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await query('SELECT * FROM logistics_accounts WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const acct = result.rows[0];
    if (acct.status === 'deactivated') return res.status(403).json({ error: 'This account has been deactivated' });
    const valid = await bcrypt.compare(password, acct.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken({ id: acct.id, email: acct.email, role: 'logistics', name: acct.full_name });
    res.json({ token, logistics: { id: acct.id, full_name: acct.full_name, email: acct.email, phone: acct.phone } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// [removed] Driver registration + login (/api/driver/register, /api/driver/login)
// — Driver Portal feature removed.

// ----- MANUAL MIGRATION ENDPOINT (for production) -----

// Manual database migration endpoint (public access for production fixes)
app.post('/api/admin/migrate-approval-columns', requireAdmin, async (req, res) => {
  try {
    console.log('🔄 Running manual migration for approval columns...');
    
    // Add missing approval columns to existing tables
    await query('ALTER TABLE employee_accounts ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP');
    await query('ALTER TABLE employee_accounts ADD COLUMN IF NOT EXISTS approved_by INTEGER');

    console.log('✅ Approval columns migration completed successfully');
    res.json({
      success: true,
      message: 'Database migration completed successfully',
      columns_added: [
        'employee_accounts.approved_at',
        'employee_accounts.approved_by'
      ]
    });
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    res.status(500).json({ 
      error: 'Migration failed', 
      details: err.message 
    });
  }
});

// GET endpoint for testing migration (public access)
app.get('/api/admin/migrate-approval-columns', requireAdmin, async (req, res) => {
  try {
    console.log('🔄 Running manual migration for approval columns...');
    
    // Add missing approval columns to existing tables
    await query('ALTER TABLE employee_accounts ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP');
    await query('ALTER TABLE employee_accounts ADD COLUMN IF NOT EXISTS approved_by INTEGER');

    console.log('✅ Approval columns migration completed successfully');
    res.json({
      success: true,
      message: 'Database migration completed successfully',
      columns_added: [
        'employee_accounts.approved_at',
        'employee_accounts.approved_by'
      ]
    });
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    res.status(500).json({ 
      error: 'Migration failed', 
      details: err.message 
    });
  }
});

// [removed] Driver GPS location + vehicle-assignment endpoints (/api/driver/location,
// /api/driver/locations/live, /api/admin/drivers/:id/assign-vehicle, /api/driver/:id/vehicle,
// /api/admin/drivers/accounts) — Driver Portal / GPS feature removed.

// Time station login — a station's OWN auth, mirroring the per-portal login pattern but
// keyed on a station_token secret (not email/password). Public (registered before the global
// requireAuth) so a kiosk can obtain a session; the station_token is admin-issued. Returns a
// JWT with role 'station' + stationId, which the scan/today routes below verify.
app.post('/api/clock/station-login', async (req, res) => {
  try {
    const { station_token } = req.body;
    if (!station_token) return res.status(400).json({ error: 'station_token is required' });
    const result = await query('SELECT id, name FROM attendance_stations WHERE station_token = $1', [station_token]);
    const station = result.rows[0];
    if (!station) return res.status(401).json({ error: 'Invalid station token' });
    const token = signToken({ stationId: station.id, stationName: station.name, role: 'station' });
    res.json({ token, station: { id: station.id, name: station.name } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- All routes below require auth -----
app.use('/api', requireAuth);

// ========================================
// INTEGRATED BUSINESS LOGIC API FIXES
// ========================================

/**
 * FIX #1: Approve Sales Order with proper workflow
 */
app.post('/api/sales-orders/:id/approve', requireRole(['admin']), async (req, res) => {
  const { approver_id, approver_name, notes } = req.body;
  const sales_order_id = req.params.id;
  const client = await getClient();

  try {
    await client.query('BEGIN');

    // Lock the order row so two approvals can't both pass the status check and
    // double-book revenue.
    const order = await client.query(
      'SELECT * FROM sales_orders WHERE id = $1 FOR UPDATE',
      [sales_order_id]
    );

    if (!order.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sales order not found' });
    }

    if (order.rows[0].status !== 'pending' && order.rows[0].status !== 'in-progress') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Cannot approve order in ${order.rows[0].status} status`
      });
    }

    await client.query(
      `INSERT INTO sales_order_approvals
       (sales_order_id, approver_id, approver_name, approval_status, approval_date, approval_level)
       VALUES ($1, $2, $3, $4, NOW(), $5)`,
      [sales_order_id, approver_id, approver_name, 'APPROVED', 1]
    );

    await client.query(
      `UPDATE sales_orders
       SET status = $1, approved_date = NOW()
       WHERE id = $2`,
      ['PAID', sales_order_id]
    );

    const orderData = order.rows[0];

    // Create revenue recognition record
    await client.query(
      `INSERT INTO revenue_recognition
       (sales_order_id, order_date, approval_date, revenue_amount, recognition_status)
       VALUES ($1, $2, NOW(), $3, $4)`,
      [sales_order_id, orderData.created_date, orderData.amount, 'RECOGNIZED']
    );

    // Create financial transaction for revenue
    await client.query(
      `INSERT INTO financial_transactions
       (transaction_type, related_order_id, amount, transaction_date, description, status)
       VALUES ($1, $2, $3, NOW(), $4, $5)`,
      ['REVENUE', sales_order_id, orderData.amount, `Revenue from sales order #${orderData.so_number}`, 'CONFIRMED']
    );

    await client.query(
      `INSERT INTO business_logic_audit_log
       (entity_type, entity_id, action, field_name, old_value, new_value, changed_by, changed_by_name, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      // The UPDATE above sets 'PAID' (the status revenue recognition + the charts key off). The
      // audit log and the response must state the SAME value, not 'approved' — the old mismatch
      // is what made callers believe the order was 'approved' while the row was 'PAID'.
      ['SALES_ORDER', sales_order_id, 'APPROVE', 'status', order.rows[0].status, 'PAID', approver_id, approver_name, notes]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Sales order approved successfully',
      data: {
        sales_order_id,
        status: 'PAID',
        approval_date: new Date(),
        next_step: 'Order ready for fulfillment. Revenue will be recognized upon delivery.'
      }
    });

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error approving sales order:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});


// [removed] POST /api/sales-orders/:id/confirm-delivery and POST /api/sales-orders/:id/deduct-inventory
// — both were dead: confirm-delivery was built on removed fleet tables (delivery_confirmations,
// driver GPS), and deduct-inventory operated on sales_order_items, a table no route ever populates
// (so it flipped is_inventory_deducted while moving nothing). No frontend called either. Removed so
// they can't be invoked and mislead; a sales order's status/revenue is handled by the approve route.

/**
 * FIX #4: Approve Material Request with Inventory Update
 */
app.post('/api/material-requests/:id/approve', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  const { approver_id, approver_name, cogs_per_unit, inventory_id } = req.body;
  const material_request_id = req.params.id;
  const client = await getClient();

  try {
    await client.query('BEGIN');

    // Lock the request row and guard against re-approval: if inventory was already
    // updated for this request, re-running would add the stock a second time.
    const request = await client.query(
      'SELECT * FROM material_requests WHERE id = $1 FOR UPDATE',
      [material_request_id]
    );

    if (!request.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Material request not found' });
    }

    if (request.rows[0].inventory_updated === true) {
      await client.query('ROLLBACK');
      return res.json({
        success: true,
        message: 'Material request already approved',
        data: { material_request_id, status: 'approved', alreadyApproved: true }
      });
    }

    await client.query(
      `INSERT INTO material_request_approvals
       (material_request_id, approver_id, approver_name, approval_status, approval_date, approval_level)
       VALUES ($1, $2, $3, $4, NOW(), $5)`,
      [material_request_id, approver_id, approver_name, 'APPROVED', 1]
    );

    if (inventory_id) {
      const quantity = parseFloat(request.rows[0].quantity_requested);

      const inv = await client.query(
        'SELECT quantity FROM inventory WHERE id = $1 FOR UPDATE',
        [inventory_id]
      );

      if (inv.rows[0]) {
        const current_stock = parseFloat(inv.rows[0].quantity);

        await client.query(
          'UPDATE inventory SET quantity = quantity + $1, cogs_per_unit = $2, last_cogs_update = NOW() WHERE id = $3',
          [quantity, cogs_per_unit || 0, inventory_id]
        );

        await client.query(
          `INSERT INTO inventory_transactions
           (inventory_id, transaction_type, quantity_change, reference_type, reference_id,
            previous_quantity, new_quantity, created_by, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [inventory_id, 'PURCHASE', quantity, 'MATERIAL_REQUEST', material_request_id, current_stock, current_stock + quantity, approver_id, `Material request ${material_request_id}`]
        );
      }
    }

    await client.query(
      `UPDATE material_requests
       SET status = $1, inventory_updated = TRUE, final_approved_date = NOW(), inventory_id = $2
       WHERE id = $3`,
      ['approved', inventory_id, material_request_id]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Material request approved and inventory updated',
      data: {
        material_request_id,
        status: 'approved',
        inventory_updated: true
      }
    });

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error approving material request:', error);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

/**
 * FIX #5: Get Accurate Dashboard Metrics
 */
app.get('/api/dashboard/financial-summary', requireRole(['admin','accounting','owner']), async (req, res) => {
  try {
    // Revenue is recognized directly from sales orders past 'pending' (approved / PAID /
    // completed). The financial_transactions REVENUE rows are only written by the unused
    // /approve + /confirm-delivery endpoints, so reading them here always yielded ₱0.
    const revenue = await query(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM sales_orders
      WHERE status IN ('approved', 'PAID', 'completed')
      AND DATE_TRUNC('month', created_date) = DATE_TRUNC('month', CURRENT_DATE)
    `);

    const cogs = await query(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM financial_transactions
      WHERE transaction_type = 'COGS' AND status = 'CONFIRMED'
      AND DATE_TRUNC('month', transaction_date) = DATE_TRUNC('month', CURRENT_DATE)
    `);

    // Fleet operating-cost lines (fuel / maintenance / salaries) were sourced from
    // operational_costs + maintenance_records, which were removed with the Fleet feature.
    const totalRevenue = parseFloat(revenue.rows[0].total);
    const totalCogs = parseFloat(cogs.rows[0].total);
    const totalFuel = 0;
    const totalMaintenance = 0;
    const totalSalaries = 0;

    const grossProfit = totalRevenue - totalCogs;
    const totalOperatingCosts = totalFuel + totalMaintenance + totalSalaries;
    const netProfit = grossProfit - totalOperatingCosts;

    res.json({
      success: true,
      data: {
        period: new Date().toISOString().split('T')[0],
        revenue: { total: totalRevenue },
        costs: {
          cogs: totalCogs,
          fuel: totalFuel,
          maintenance: totalMaintenance,
          salaries: totalSalaries,
          total: totalCogs + totalOperatingCosts
        },
        profitability: {
          gross_profit: grossProfit,
          gross_margin: totalRevenue > 0 ? ((grossProfit / totalRevenue) * 100).toFixed(2) + '%' : '0%',
          operating_costs: totalOperatingCosts,
          net_profit: netProfit,
          net_margin: totalRevenue > 0 ? ((netProfit / totalRevenue) * 100).toFixed(2) + '%' : '0%'
        }
      }
    });

  } catch (error) {
    console.error('Error getting financial summary:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// [removed] POST /api/operational-costs — fleet operational-cost tracking removed.

/**
 * FIX #7: Comprehensive Business Logic Validation
 */
app.get('/api/validate/business-logic', requireRole(['admin','accounting','owner']), async (req, res) => {
  try {
    const validations = [];

    const undeliveredRevenue = await query(`
      SELECT COUNT(*) as count
      FROM revenue_recognition
      WHERE is_recognized = TRUE AND delivery_date IS NULL
    `);

    if (parseInt(undeliveredRevenue.rows[0].count) > 0) {
      validations.push({
        severity: 'HIGH',
        issue: 'Revenue recognized without delivery',
        count: parseInt(undeliveredRevenue.rows[0].count),
        action: 'Review and correct revenue recognition dates'
      });
    }

    const inventoryIssues = await query(`
      SELECT id, item_name, quantity
      FROM inventory
      WHERE quantity < 0
    `);

    if (inventoryIssues.rows.length > 0) {
      validations.push({
        severity: 'HIGH',
        issue: 'Negative inventory levels detected',
        count: inventoryIssues.rows.length,
        affected_items: inventoryIssues.rows,
        action: 'Adjust inventory to non-negative values'
      });
    }

    res.json({
      success: true,
      system_health: validations.length === 0 ? 'HEALTHY' : 'ISSUES_DETECTED',
      validations,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error validating business logic:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

console.log('🔧 Business logic API fixes loaded successfully');

// [removed] Fleet Management, Driver Management, and Delivery Management routes
// — Fleet/GPS/Delivery feature removed.

// ----- Inventory Reservation API -----

// PUT /api/inventory/:id/reserve
app.put('/api/inventory/:id/reserve', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    // A positive number is required: a negative or non-numeric quantity must never reach the
    // UPDATE, where `- $1` on a negative would ADD stock (or reservation) instead of removing it.
    const qty = Number(req.body.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'A positive quantity is required' });
    const item = await query('SELECT quantity, reserved_quantity, in_transit_quantity FROM inventory WHERE id=$1', [req.params.id]);
    if (!item.rows[0]) return res.status(404).json({ error: 'Item not found' });
    const available = parseFloat(item.rows[0].quantity) - parseFloat(item.rows[0].reserved_quantity || 0) - parseFloat(item.rows[0].in_transit_quantity || 0);
    if (qty > available) return res.status(400).json({ error: `Only ${available} units available` });
    await query('UPDATE inventory SET reserved_quantity = COALESCE(reserved_quantity,0) + $1, updated_at=NOW() WHERE id=$2', [qty, req.params.id]);
    res.json({ ok: true, reserved: qty });
  } catch (err) {
    sendDbError(res, err, 'inventory reserve');
  }
});

// PUT /api/inventory/:id/unreserve
app.put('/api/inventory/:id/unreserve', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    const qty = Number(req.body.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'A positive quantity is required' });
    const item = await query('SELECT id FROM inventory WHERE id=$1', [req.params.id]);
    if (!item.rows[0]) return res.status(404).json({ error: 'Item not found' });
    await query('UPDATE inventory SET reserved_quantity = GREATEST(0, COALESCE(reserved_quantity,0) - $1), updated_at=NOW() WHERE id=$2', [qty, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    sendDbError(res, err, 'inventory unreserve');
  }
});

// PUT /api/inventory/:id/deduct
app.put('/api/inventory/:id/deduct', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    // Guard BOTH the value and the item. A negative qty turned `quantity - $1` into an addition
    // (silent stock inflation); a missing id updated 0 rows yet still returned a false 200 {ok}.
    const qty = Number(req.body.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'A positive quantity is required' });
    const item = await query('SELECT id FROM inventory WHERE id=$1', [req.params.id]);
    if (!item.rows[0]) return res.status(404).json({ error: 'Item not found' });
    await query(
      `UPDATE inventory SET
        quantity = GREATEST(0, quantity - $1),
        in_transit_quantity = GREATEST(0, COALESCE(in_transit_quantity,0) - $1),
        updated_at=NOW()
       WHERE id=$2`,
      [qty, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    sendDbError(res, err, 'inventory deduct');
  }
});

// [removed] Fleet bulk-clear routes (vehicles/maintenance/odometer-logs), /api/fleet/seed,
// and /api/fleet/admin/clear — Fleet feature removed.

// ----- Super admin only: admin approval requests -----
// GET /api/admin-requests
app.get('/api/admin-requests', requireSuperAdmin, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, email, name, requested_at FROM admin_approval_requests WHERE status = $1 ORDER BY requested_at DESC',
      ['pending']
    );
    res.json(
      result.rows.map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name,
        requestedAt: r.requested_at,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin-requests/:id/approve
app.post('/api/admin-requests/:id/approve', requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(
      'SELECT id, email, name, password_hash FROM admin_approval_requests WHERE id = $1 AND status = $2',
      [id, 'pending']
    );
    const row = result.rows[0];
    if (!row) {
      return res.status(404).json({ error: 'Request not found or already processed' });
    }
    const existingUser = await query('SELECT id FROM users WHERE email = $1', [row.email]);
    if (existingUser.rows.length > 0) {
      await query(
        'UPDATE admin_approval_requests SET status = $1, decided_by = $2, decided_at = NOW() WHERE id = $3',
        ['rejected', req.user.userId, id]
      );
      return res.status(400).json({ error: 'Account with this email already exists', code: 'ACCOUNT_ALREADY_EXISTS' });
    }
    const userId = 'u-' + Date.now();
    await query(
      'INSERT INTO users (id, email, password_hash, name, role, is_super_admin) VALUES ($1, $2, $3, $4, $5, false)',
      [userId, row.email, row.password_hash, row.name, 'admin']
    );
    await query(
      'UPDATE admin_approval_requests SET status = $1, decided_by = $2, decided_at = NOW() WHERE id = $3',
      ['approved', req.user.userId, id]
    );
    sendEmailToApplicant(row.email, row.name, 'approved').catch((err) =>
      console.error('[Email] Failed to send approval email to applicant:', err.message)
    );
    res.json({ message: 'Admin account approved', userId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin-requests/:id/reject
app.post('/api/admin-requests/:id/reject', requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const getRow = await query(
      'SELECT id, email, name FROM admin_approval_requests WHERE id = $1 AND status = $2',
      [id, 'pending']
    );
    const row = getRow.rows[0];
    if (!row) {
      return res.status(404).json({ error: 'Request not found or already processed' });
    }
    await query(
      'UPDATE admin_approval_requests SET status = $1, decided_by = $2, decided_at = NOW() WHERE id = $3 AND status = $4',
      ['rejected', req.user.userId, id, 'pending']
    );
    sendEmailToApplicant(row.email, row.name, 'rejected').catch((err) =>
      console.error('[Email] Failed to send rejection email to applicant:', err.message)
    );
    res.json({ message: 'Admin request rejected' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/assets
app.get('/api/assets', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, name, type, status, location, lat, lng, engine_hours, idle_time, fuel_level, battery_voltage, speed, in_geofence, last_update, driver, efficiency_score
       FROM assets ORDER BY id`
    );
    const assets = result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      status: row.status,
      location: row.location,
      coordinates: { lat: parseFloat(row.lat), lng: parseFloat(row.lng) },
      engineHours: row.engine_hours,
      idleTime: row.idle_time,
      fuelLevel: parseFloat(row.fuel_level),
      batteryVoltage: parseFloat(row.battery_voltage),
      speed: parseFloat(row.speed),
      inGeofence: row.in_geofence,
      lastUpdate: row.last_update,
      driver: row.driver || undefined,
      efficiencyScore: row.efficiency_score,
    }));
    res.json(assets);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/assets/:id
app.get('/api/assets/:id', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, name, type, status, location, lat, lng, engine_hours, idle_time, fuel_level, battery_voltage, speed, in_geofence, last_update, driver, efficiency_score
       FROM assets WHERE id = $1`,
      [req.params.id]
    );
    const row = result.rows[0];
    if (!row) {
      return res.status(404).json({ error: 'Asset not found' });
    }
    res.json({
      id: row.id,
      name: row.name,
      type: row.type,
      status: row.status,
      location: row.location,
      coordinates: { lat: parseFloat(row.lat), lng: parseFloat(row.lng) },
      engineHours: row.engine_hours,
      idleTime: row.idle_time,
      fuelLevel: parseFloat(row.fuel_level),
      batteryVoltage: parseFloat(row.battery_voltage),
      speed: parseFloat(row.speed),
      inGeofence: row.in_geofence,
      lastUpdate: row.last_update,
      driver: row.driver || undefined,
      efficiencyScore: row.efficiency_score,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/assets (admin only - clear all assets)
app.delete('/api/assets', requireAdmin, async (req, res) => {
  try {
    await query('DELETE FROM assets');
    res.json({ message: 'All assets cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/assets/:id (admin only - edit tracking/monitoring details)
app.patch('/api/assets/:id', requireAdmin, async (req, res) => {
  try {
    const {
      name,
      type,
      status,
      location,
      lat,
      lng,
      engineHours,
      idleTime,
      fuelLevel,
      batteryVoltage,
      speed,
      inGeofence,
      lastUpdate,
      driver,
      efficiencyScore,
    } = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (name !== undefined) {
      updates.push(`name = $${i++}`);
      values.push(name);
    }
    if (type !== undefined) {
      updates.push(`type = $${i++}`);
      values.push(type);
    }
    if (status !== undefined) {
      updates.push(`status = $${i++}`);
      values.push(status);
    }
    if (location !== undefined) {
      updates.push(`location = $${i++}`);
      values.push(location);
    }
    if (lat !== undefined) {
      updates.push(`lat = $${i++}`);
      values.push(lat);
    }
    if (lng !== undefined) {
      updates.push(`lng = $${i++}`);
      values.push(lng);
    }
    if (engineHours !== undefined) {
      updates.push(`engine_hours = $${i++}`);
      values.push(engineHours);
    }
    if (idleTime !== undefined) {
      updates.push(`idle_time = $${i++}`);
      values.push(idleTime);
    }
    if (fuelLevel !== undefined) {
      updates.push(`fuel_level = $${i++}`);
      values.push(fuelLevel);
    }
    if (batteryVoltage !== undefined) {
      updates.push(`battery_voltage = $${i++}`);
      values.push(batteryVoltage);
    }
    if (speed !== undefined) {
      updates.push(`speed = $${i++}`);
      values.push(speed);
    }
    if (inGeofence !== undefined) {
      updates.push(`in_geofence = $${i++}`);
      values.push(inGeofence);
    }
    if (lastUpdate !== undefined) {
      updates.push(`last_update = $${i++}`);
      values.push(lastUpdate);
    }
    if (driver !== undefined) {
      updates.push(`driver = $${i++}`);
      values.push(driver);
    }
    if (efficiencyScore !== undefined) {
      updates.push(`efficiency_score = $${i++}`);
      values.push(efficiencyScore);
    }
    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    updates.push('updated_at = NOW()');
    values.push(req.params.id);
    await query(`UPDATE assets SET ${updates.join(', ')} WHERE id = $${i}`, values);
    const result = await query(
      `SELECT id, name, type, status, location, lat, lng, engine_hours, idle_time, fuel_level, battery_voltage, speed, in_geofence, last_update, driver, efficiency_score FROM assets WHERE id = $1`,
      [req.params.id]
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Asset not found' });
    res.json({
      id: row.id,
      name: row.name,
      type: row.type,
      status: row.status,
      location: row.location,
      coordinates: { lat: parseFloat(row.lat), lng: parseFloat(row.lng) },
      engineHours: row.engine_hours,
      idleTime: row.idle_time,
      fuelLevel: parseFloat(row.fuel_level),
      batteryVoltage: parseFloat(row.battery_voltage),
      speed: parseFloat(row.speed),
      inGeofence: row.in_geofence,
      lastUpdate: row.last_update,
      driver: row.driver || undefined,
      efficiencyScore: row.efficiency_score,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// (Removed a dead duplicate GET /api/purchase-orders — Express serves the earlier
// registration (~line 968), so this second one was unreachable.)

// POST /api/purchase-orders (admin only)
app.post('/api/purchase-orders', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    let { 
      client, 
      description, 
      amount, 
      deliveryDate, 
      assignedAssets = [], 
      createdDate,
      // New fields from restructured form
      poDate,
      poType,
      paymentMode,
      vatType,
      paymentTerms,
      termsAndConditions,
      preparedBy,
      reviewedBy,
      customerName,
      customerAddress,
      customerContact,
      lineItems,
      subTotal,
      otherCharges,
      vatAmount,
      totalAmount,
      orderType,
      purchaseRequestId,
      supplierId
    } = req.body;
    const id = `PO-${Date.now()}`;

    // Cubic (cu.m.) lines must agree with themselves, and carry only consistent breakdown keys.
    if (Array.isArray(lineItems)) {
      const cubicErr = lineItems.map((it) => cubicLineError(it)).find(Boolean);
      if (cubicErr) return res.status(400).json({ error: cubicErr });
      lineItems = lineItems.map((it) => (it && typeof it === 'object' ? withCubicKeys(it) : it));
    }

    // A PO raised against a purchase request may only follow Accounting's review, and a
    // request may only have one PO. Enforced here so the flow can't be skipped or doubled.
    let prItems = null;
    if (purchaseRequestId) {
      const pr = await query('SELECT status, items FROM purchase_requests WHERE id = $1', [purchaseRequestId]);
      if (!pr.rows[0]) return res.status(404).json({ error: 'Purchase request not found' });
      if (pr.rows[0].status !== 'verified') {
        return res.status(400).json({ error: 'This request must be reviewed by Accounting and verified by an admin before a purchase order can be raised' });
      }
      const dupe = await query(
        `SELECT id FROM purchase_orders WHERE purchase_request_id = $1 AND COALESCE(order_type,'purchase') <> 'sales' LIMIT 1`,
        [purchaseRequestId]
      );
      if (dupe.rows[0]) return res.status(400).json({ error: 'A purchase order already exists for this request' });

      // Purchasing prices the request as they raise the order, so the order's lines ARE the
      // final pricing. They are mirrored back onto the request (beside the estimate) rather
      // than replacing it. Position-matched, so a mismatched count is rejected outright — a
      // silent skip would leave the request looking unpriced with no explanation.
      prItems = Array.isArray(pr.rows[0].items) ? pr.rows[0].items : [];
      const lines = Array.isArray(lineItems) ? lineItems : [];
      if (lines.length !== prItems.length) {
        return res.status(400).json({ error: `Priced lines (${lines.length}) do not match the request's items (${prItems.length})` });
      }
      prItems = prItems.map((it, i) => ({
        ...it,
        finalUnitCost: Number(lines[i]?.unitCost) || 0,
        finalAmount: Number(lines[i]?.amount) || 0,
        // The price Purchasing agreed per load, kept beside the estimate (per-load cubic lines only).
        ...(isPerLoad(lines[i]) ? { finalPricePerLoad: Number(lines[i].price_per_load) } : {}),
      }));
    }

    // Generate automatic PO number: KTCI-YYYY-NNNN
    const currentYear = new Date().getFullYear();
    const lastPO = await query(
      `SELECT po_number FROM purchase_orders WHERE po_number LIKE 'KTCI-${currentYear}-%' ORDER BY po_number DESC LIMIT 1`
    );
    
    let counter = 1;
    if (lastPO.rows.length > 0) {
      const lastNumber = lastPO.rows[0].po_number.split('-')[2];
      counter = parseInt(lastNumber) + 1;
    }
    
    const poNumber = `KTCI-${currentYear}-${counter.toString().padStart(4, '0')}`;
    
    // Use provided createdDate or current date if not provided
    const finalCreatedDate = createdDate || new Date().toISOString().split('T')[0];
    
    // Payment terms are independent of the Cash/Credit mode: a Cash order can be "COD" and a
    // deferred one "50% down", so the entered terms are stored for either mode. Mode stays a
    // separate one-word label. Blank terms are kept NULL rather than backfilled with a fixed
    // "30 days" default, so nothing is silently asserted that the preparer didn't choose.
    const normMode = paymentMode === 'Credit' ? 'Credit' : 'Cash';
    const storedTerms = (paymentTerms && String(paymentTerms).trim()) ? String(paymentTerms).trim() : null;
    const normVat = vatType === 'non-vatable' ? 'non-vatable' : 'vatable';

    // Create extended description with all the new data
    const extendedDescription = `${description || ''}

Address: ${customerAddress || '[Customer Address]'}
Contact: ${customerContact || '[Customer Contact]'}
Prepared By: ${preparedBy || '[Prepared By]'}
Reviewed By: ${reviewedBy || '[Reviewed By]'}
PO Type: ${poType || 'domestic'}
Mode of Payment: ${normMode}
Payment Terms: ${storedTerms || 'N/A'}
VAT Type: ${normVat}
Line Items: ${JSON.stringify(lineItems || [])}
Sub Total: ${subTotal || amount}
Other Charges: ${otherCharges || 0}
VAT Amount: ${vatAmount || 0}
Total Amount: ${totalAmount || amount}
Terms & Conditions: ${termsAndConditions || 'Standard terms apply'}`;
    
    // A PR-linked order is always a purchase (the table is shared with Sales Orders).
    const finalOrderType = purchaseRequestId ? 'purchase' : (orderType || null);

    // The order insert and the request's advance to 'ordered' must succeed or fail together.
    // Previously two loose queries: if the second failed, the order existed while the request
    // stayed 'verified' — and the duplicate guard above then blocked ever retrying it.
    const client_ = await getClient();
    try {
      await client_.query('BEGIN');
      // processed_* is whoever raised this order — taken from the TOKEN, never the body. On a
      // PR-linked order the printed document uses it for "Processed By" and takes "Prepared By"
      // from the request's employee instead; prepared_by stays for hand-raised orders, which
      // have no request behind them.
      const processedById = effectiveRole(req.user) === 'purchasing' ? (req.user?.id ?? null) : null;
      await client_.query(
        `INSERT INTO purchase_orders (id, po_number, client, description, amount, status, created_date, delivery_date, assigned_assets, order_type,
          doc_date, prepared_by, reviewed_by, supplier_address, supplier_contact, payment_terms, terms_and_conditions, purchase_request_id, supplier_id,
          processed_by, processed_by_id, po_type, payment_mode, vat_type, processed_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, NOW())`,
        // reviewed_by is left NULL at creation (Section C — #12): "Reviewed By" now names the
        // accounting reviewer and is stamped only by the accounting-review route, never the form.
        [id, poNumber, client || customerName, extendedDescription, amount || totalAmount, finalCreatedDate, deliveryDate, assignedAssets, finalOrderType,
         poDate || finalCreatedDate, preparedBy || null, null, customerAddress || null, customerContact || null,
         storedTerms, termsAndConditions || null, purchaseRequestId || null, supplierId || null,
         req.user?.name || null, processedById, poType || 'domestic', normMode, normVat]
      );

      // Advance the request to 'ordered' so Purchasing can see it's handled and the employee
      // sees real progress. The PR reaches 'approved' only when an admin approves this PO.
      // final_total is the priced subtotal (ex-VAT) so it compares like-for-like with `total`.
      if (purchaseRequestId) {
        await client_.query(
          `UPDATE purchase_requests SET status='ordered', items=$1::jsonb, final_total=$2, updated_at=NOW() WHERE id=$3`,
          [JSON.stringify(prItems), Number(subTotal) || 0, purchaseRequestId]
        );
      }
      await client_.query('COMMIT');
    } catch (e) {
      await client_.query('ROLLBACK');
      throw e;
    } finally {
      client_.release();
    }

    const result = await query(
      `SELECT id, po_number, client, description, amount, status, created_date, delivery_date, assigned_assets, order_type,
              doc_date, prepared_by, reviewed_by, supplier_address, supplier_contact, payment_terms, terms_and_conditions, po_type, payment_mode, vat_type, purchase_request_id
       FROM purchase_orders WHERE id = $1`,
      [id]
    );
    const row = result.rows[0];
    res.status(201).json({
      id: row.id,
      poNumber: row.po_number,
      client: row.client,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
      orderType: row.order_type,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      supplierAddress: row.supplier_address,
      supplierContact: row.supplier_contact,
      paymentTerms: row.payment_terms,
      poType: row.po_type ?? null,
      paymentMode: row.payment_mode ?? null,
      vatType: row.vat_type ?? null,
      termsAndConditions: row.terms_and_conditions,
      purchaseRequestId: row.purchase_request_id,
    });
  } catch (err) {
    sendDbError(res, err, 'purchase order create');
  }
});

// Admin approval of a purchase order — the FINAL gate of the request flow. Approving the PO
// is what flips its linked purchase request to 'approved' (which is what unlocks the
// employee's stock withdrawal), so both writes happen in ONE transaction: a PO marked
// approved while its PR stayed behind would silently strand the request.
app.put('/api/purchase-orders/:id/approve', requireRole(['admin']), async (req, res) => {
  const client = await getClient();
  try {
    const { status } = req.body;
    if (!['approved', 'disapproved'].includes(status)) {
      return res.status(400).json({ error: "status must be 'approved' or 'disapproved'" });
    }
    await client.query('BEGIN');
    const cur = await client.query('SELECT purchase_request_id, status FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Purchase order not found' }); }

    // Section C — #12: the admin gate is the SECOND gate. The order must have cleared Accounting
    // first, so it can only be approved from 'accounting-approved'. This stops an admin
    // approving a raw 'pending' order that Accounting has not yet reviewed.
    if (cur.rows[0].status !== 'accounting-approved') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `This order is '${cur.rows[0].status}', not awaiting admin approval (it must be reviewed by Accounting first)` });
    }

    let po;
    const prId = cur.rows[0].purchase_request_id;
    if (status === 'approved') {
      // approved_by_id is what resolves this admin's signature on the printed order —
      // approved_by alone is a display name and cannot be joined on.
      po = await client.query(
        `UPDATE purchase_orders SET status='approved', approved_by=$1, approved_by_id=$2, approved_at=NOW(), updated_at=NOW() WHERE id=$3 RETURNING *`,
        [req.user?.name || 'Admin', req.user?.id ?? null, req.params.id]
      );
      // Approving the ORDER is what flips the linked request to 'approved' (which unlocks the
      // employee's stock withdrawal) — one transaction, so the PR can never lag behind the PO.
      if (prId) {
        await client.query(
          `UPDATE purchase_requests SET status='approved', reviewed_by=$1, reviewed_at=NOW(), updated_at=NOW() WHERE id=$2`,
          [req.user?.name || 'Admin', prId]
        );
      }
    } else {
      // Rejection at the admin gate sends the order BACK to Purchasing to revise & resubmit
      // (decision: rejection returns it, not terminal). No approver is stamped — the order was
      // NOT approved — and the linked request is left intact: the request was fine, the order
      // needs fixing.
      po = await client.query(
        `UPDATE purchase_orders SET status='rejected', updated_at=NOW() WHERE id=$1 RETURNING *`,
        [req.params.id]
      );
    }
    await client.query('COMMIT');
    const row = po.rows[0];
    res.json({
      id: row.id,
      poNumber: row.po_number,
      status: row.status,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      purchaseRequestId: row.purchase_request_id,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Section C — #12: the Accounting gate, the FIRST gate a raised order clears. An accounting
// account reviews a 'pending' order and either passes it to the admin ('accounting-approved',
// stamping po_reviewed_*) or sends it back to Purchasing ('rejected'). Plain admins may act
// here too (emergency override); 'owner' is admitted by requireRole.
app.put('/api/purchase-orders/:id/accounting-review', requireRole(['accounting', 'admin']), async (req, res) => {
  const client = await getClient();
  try {
    const { status } = req.body; // 'approved' (passes to admin) | 'rejected' (back to purchasing)
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: "status must be 'approved' or 'rejected'" });
    }
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Purchase order not found' }); }
    if (cur.rows[0].status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `This order is '${cur.rows[0].status}', not awaiting accounting review` });
    }
    let po;
    if (status === 'approved') {
      // po_reviewed_by_id resolves the accounting reviewer's signature on the printed order
      // (Reviewed By). Distinct from the free-text reviewed_by the create form once carried.
      po = await client.query(
        `UPDATE purchase_orders SET status='accounting-approved', po_reviewed_by=$1, po_reviewed_by_id=$2, po_reviewed_at=NOW(), updated_at=NOW() WHERE id=$3 RETURNING *`,
        [req.user?.name || 'Accounting', req.user?.id ?? null, req.params.id]
      );
    } else {
      po = await client.query(
        `UPDATE purchase_orders SET status='rejected', updated_at=NOW() WHERE id=$1 RETURNING *`,
        [req.params.id]
      );
    }
    await client.query('COMMIT');
    const row = po.rows[0];
    res.json({ id: row.id, poNumber: row.po_number, status: row.status, poReviewedBy: row.po_reviewed_by, poReviewedAt: row.po_reviewed_at });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Section C — #12: after a rejection at either gate, Purchasing revises the order and resubmits
// it. This clears the prior accounting review so the order goes through both gates afresh.
app.put('/api/purchase-orders/:id/resubmit', requireRole(['purchasing', 'admin']), async (req, res) => {
  try {
    const cur = await query('SELECT status FROM purchase_orders WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Purchase order not found' });
    if (cur.rows[0].status !== 'rejected') {
      return res.status(409).json({ error: `Only a rejected order can be resubmitted (this one is '${cur.rows[0].status}')` });
    }
    const po = await query(
      `UPDATE purchase_orders SET status='pending', po_reviewed_by=NULL, po_reviewed_by_id=NULL, po_reviewed_at=NULL, approved_by=NULL, approved_by_id=NULL, approved_at=NULL, updated_at=NOW() WHERE id=$1 RETURNING *`,
      [req.params.id]
    );
    const row = po.rows[0];
    res.json({ id: row.id, poNumber: row.po_number, status: row.status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// A purchase order's line items live as a one-line JSON blob inside its `description`
// ("Line Items: [...]"), not in a table. Parsed line-wise rather than by regex so a bracket
// inside an item description can't truncate the match. Mirrors parseLineItems in
// src/app/lib/orderPrint.ts — the print template reads the same blob.
function parsePOLineItems(description) {
  const hit = String(description || '').split('\n').find((l) => l.trimStart().startsWith('Line Items:'));
  if (!hit) return [];
  try {
    const parsed = JSON.parse(hit.trimStart().slice('Line Items:'.length).trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// Rebuild a PO's description blob to hold only the OUTSTANDING quantities after a short receipt
// (#partial-receipt). Per line, outstanding = ordered − received (what the supplier still owes);
// lines fully received are dropped regardless of their remarks disposition. The Line Items / Sub
// Total / Total Amount blob lines and the returned amount are recomputed; VAT and Other Charges
// are zeroed on the remainder (a deliberate simplification — the reduced PO tracks what the
// supplier still owes, not a fresh tax computation). All other blob lines (Address, Contact, PO
// Type, Payment Terms, Terms & Conditions) are preserved untouched.
const withCubicKeysIfWhole = (li, outstanding) => (Math.abs((Number(li.quantity) || 0) - outstanding) < 0.005 ? li : withCubicKeys({ ...li, loads: null }));
function rewritePOOutstanding(description, parsedLines, receivedLines) {
  const outLines = [];
  let subTotal = 0;
  parsedLines.forEach((li, i) => {
    const ordered = Number(li.quantity) || 0;
    const rl = receivedLines[i];
    const arrived = rl?.received != null ? Number(rl.received) : (Number(rl?.added) || 0);
    const outstanding = Math.max(0, ordered - arrived);
    if (outstanding <= 0) return;
    // A per-load cubic line's amount is authoritative: untouched when the whole quantity is still outstanding,
    // otherwise the remainder is priced at the exact per-cu.m. cost (amount / ordered) and rounded to the centavo.
    const perLoad = isPerLoad(li);
    const unitCost = perLoad ? (Number(li.amount) || 0) / (ordered || 1) : (Number(li.unitCost ?? li.unitPrice) || 0);
    const whole = Math.abs(ordered - outstanding) < 0.005;
    const lineAmt = perLoad ? (whole ? Number(li.amount) : Math.round(outstanding * unitCost * 100) / 100) : outstanding * unitCost;
    subTotal += lineAmt;
    // A short receipt leaves a remainder that is no longer loads x cubic-per-load, so the remainder line drops the breakdown.
    outLines.push({ ...withCubicKeysIfWhole(li, outstanding), quantity: outstanding, amount: lineAmt, ...(perLoad && !whole ? { unitCost: Math.round(unitCost * 1e6) / 1e6 } : {}) });
  });
  const money = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
  const setLine = (text, label, value) => text.split('\n')
    .map((l) => l.trimStart().startsWith(label) ? `${label} ${value}` : l).join('\n');
  let d = String(description || '');
  d = setLine(d, 'Line Items:', JSON.stringify(outLines));
  d = setLine(d, 'Sub Total:', money(subTotal));
  d = setLine(d, 'Other Charges:', money(0));
  d = setLine(d, 'VAT Amount:', money(0));
  d = setLine(d, 'Total Amount:', money(subTotal));
  return { description: d, amount: subTotal };
}

// Receive an order's lines into stock, inside the caller's transaction (Section E — #14).
//
// The warehouse enters, per line, how many actually ARRIVED and a REMARKS disposition (Approve /
// Incomplete / Cancelled). ONLY Approve shelves the received quantity; Incomplete (defective/short)
// and Cancelled shelve nothing but stay on the record for follow-up. `clientLines` carries that,
// matched to the ordered lines BY INDEX (the receiving grid is built from the same parsed order,
// in order). With no clientLines — a legacy/blind receipt — a line defaults to fully received,
// Approve, preserving the old behaviour.
//
// Resolution is by inventoryId — carried from the employee's picker through the request onto the
// order — falling back to a case-insensitive name match for older lines. An unresolvable line
// throws: the goods physically arrived, but we cannot say what they are, and silently skipping
// would understate stock with no trace.
//
// Returns { receivedLines, applied }: receivedLines records EVERY line (ordered/received/
// defective/added/newQuantity) for the receipt and the "short N" label — even a fully-defective
// one that added nothing; `applied` is the subset that actually moved stock, for the toast.
//
// Cost is a weighted average: (onHandQty*onHandCost + usable*recvCost) / totalQty. Overwriting
// with the latest price would revalue stock we already owned at a price we never paid for it.
async function receiveLinesIntoInventory(client, lines, clientLines) {
  const receivedLines = [];
  const applied = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const name = String(line?.description || '').trim();
    const ordered = Number(line?.quantity) || 0;
    // A per-load cubic line is costed from its authoritative amount (amount / total cubic), so inventory value = the line amount.
    const cost = isPerLoad(line) ? (Number(line.amount) || 0) / (ordered || 1) : (Number(line?.unitCost ?? line?.unitPrice) || 0);
    if (!name) continue;

    const cl = Array.isArray(clientLines) ? clientLines[i] : null;
    const received = cl && cl.received != null ? Math.max(0, Number(cl.received) || 0) : ordered;
    // Remarks disposition decides what is shelved: ONLY Approve adds the received qty. Incomplete
    // (defective/short, pending return/replacement) and Cancelled add nothing but stay on the
    // record for follow-up. Legacy/blind receipts (no remarks) default to Approve.
    const remarks = cl && cl.remarks ? String(cl.remarks) : 'Approve';
    const usable = remarks === 'Approve' ? received : 0;

    // FOR UPDATE: two receipts touching the same item must not interleave their read-modify-write.
    let row;
    if (line?.inventoryId) {
      row = (await client.query('SELECT id, item_name, quantity, unit_cost FROM inventory WHERE id = $1 FOR UPDATE', [line.inventoryId])).rows[0];
    }
    if (!row) {
      row = (await client.query('SELECT id, item_name, quantity, unit_cost FROM inventory WHERE LOWER(item_name) = LOWER($1) FOR UPDATE', [name])).rows[0];
    }
    if (!row) {
      const e = new Error(`"${name}" is no longer in inventory — it may have been renamed. Nothing was added; fix the item and try again.`);
      e.statusCode = 400;
      throw e;
    }

    let newQty = parseFloat(row.quantity) || 0;
    // Only add the good units. A line where nothing usable arrived still gets recorded (added 0)
    // so the receipt shows the shortfall — there is deliberately NO automatic re-order.
    if (usable > 0) {
      const onHandQty = parseFloat(row.quantity) || 0;
      const onHandCost = parseFloat(row.unit_cost) || 0;
      newQty = onHandQty + usable;
      const newCost = newQty > 0 ? (onHandQty * onHandCost + usable * cost) / newQty : cost;
      await client.query('UPDATE inventory SET quantity = $1, unit_cost = $2, updated_at = NOW() WHERE id = $3', [newQty, newCost, row.id]);
    }
    const entry = { inventoryId: row.id, itemName: row.item_name, ordered, received, remarks, added: usable, newQuantity: newQty };
    receivedLines.push(entry);
    if (usable > 0) applied.push(entry);
  }
  return { receivedLines, applied };
}

// A hand-raised order's lines are free-text (services, one-offs) — not inventory, so nothing is
// shelved. But the warehouse can still record ordered/received/remarks against them, so this
// captures the discrepancy breakdown (#6) without touching stock. Matched by index, like above.
function buildReceiptLinesNoInventory(lines, clientLines) {
  const receivedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const name = String(lines[i]?.description || '').trim();
    if (!name) continue;
    const ordered = Number(lines[i]?.quantity) || 0;
    const cl = Array.isArray(clientLines) ? clientLines[i] : null;
    const received = cl && cl.received != null ? Math.max(0, Number(cl.received) || 0) : ordered;
    const remarks = cl && cl.remarks ? String(cl.remarks) : 'Approve';
    receivedLines.push({ inventoryId: null, itemName: name, ordered, received, remarks, added: 0, newQuantity: null });
  }
  return receivedLines;
}

// Logistics' confirmation of an inbound delivery — the tail of the purchase-order lifecycle,
// which previously stopped dead at 'approved'.
//
//   approved --> in-progress --> RECEIVED    (terminal)
//           \-------------------> cancelled  (terminal)
//
// RECEIVED is not cosmetic: /purchase-orders?status=RECEIVED is what the Business Overview
// counts as an expense (src/app/api/overview.ts). Before this route the only way to reach it
// was an admin hand-picking it in the edit modal, so expenses depended on manual data entry.
//
// Deliberately does NOT touch the linked purchase request, unlike the approve route above:
// cancelling records that THIS order fell through, not that the request was wrong — the
// employee's withdrawal unlock survives.
app.put('/api/purchase-orders/:id/delivery', requireRole(['admin', 'warehouse']), async (req, res) => {
  const client = await getClient();
  try {
    const { status, receivedBy, notes } = req.body;
    if (!['in-progress', 'RECEIVED', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: "status must be 'in-progress', 'RECEIVED' or 'cancelled'" });
    }
    // Receiving moves stock, so the status change and the inventory writes must be one unit:
    // a receipt recorded without its stock (or vice versa) is unrecoverable — RECEIVED is
    // terminal, so there is no retry. FOR UPDATE also serialises two concurrent receipts.
    await client.query('BEGIN');
    const cur = await client.query('SELECT status, description, purchase_request_id, po_number, client, supplier_id, supplier_address FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Purchase order not found' }); }
    const from = cur.rows[0].status;

    const reject = async (msg) => { await client.query('ROLLBACK'); return res.status(400).json({ error: msg }); };
    if (from === 'RECEIVED' || from === 'cancelled') {
      return reject(`This order is already ${from === 'RECEIVED' ? 'received' : 'cancelled'}`);
    }
    // Only an approved order reaches Logistics at all — a pending one hasn't been authorised.
    if (status === 'in-progress' && !['approved', 'partially-received'].includes(from)) {
      return reject('Only an approved purchase order can be marked as an ongoing delivery');
    }
    // Goods sometimes just turn up without anyone flagging them in transit first, so RECEIVED
    // is reachable straight from 'approved' as well as from 'in-progress'. A 'partially-received'
    // order is receivable again (the supplier is fulfilling the outstanding balance).
    if ((status === 'RECEIVED' || status === 'cancelled') && !['approved', 'in-progress', 'partially-received'].includes(from)) {
      return reject('Only an approved or in-transit purchase order can be updated');
    }
    if (status === 'RECEIVED' && !String(receivedBy || '').trim()) {
      // Who signed for it is the whole point of the record — mirrors PUT /api/deliveries/:id.
      return reject('Who received the delivery is required');
    }

    const actor = req.user?.name || 'Warehouse';
    let applied = [];
    let receivedLines = [];
    let r;
    if (status === 'in-progress') {
      r = await client.query(
        `UPDATE purchase_orders SET status='in-progress', in_transit_by=$1, in_transit_at=NOW(),
           delivery_notes=COALESCE($2, delivery_notes), updated_at=NOW() WHERE id=$3 RETURNING *`,
        [actor, orNull(notes), req.params.id]
      );
    } else if (status === 'RECEIVED') {
      // Stock only moves for an order raised against a purchase request: those lines came from
      // the employee's inventory picker, so each one IS an inventory item. An order created by
      // hand (Purchase Orders ▸ New) has free-text lines — services, one-offs, "1 Lot" — which
      // are not inventory and must not be invented as items, nor block the receipt.
      //
      // Section E — #14: the warehouse may pass `lines` = per-line { received, remarks } so only
      // the shelved quantity (ONLY Approve adds received; Incomplete/Cancelled add nothing) moves;
      // received_lines records the full ordered/received/remarks/added breakdown for the receipt
      // and the "short N" label.
      const parsedLines = parsePOLineItems(cur.rows[0].description);
      if (cur.rows[0].purchase_request_id) {
        const result = await receiveLinesIntoInventory(client, parsedLines, req.body.lines);
        receivedLines = result.receivedLines;
        applied = result.applied;
      } else if (Array.isArray(req.body.lines) && req.body.lines.length) {
        // Hand-raised order: nothing is inventory, so nothing is shelved, but still record the
        // ordered/received/remarks breakdown so discrepancies show on the receipt + report (#6).
        receivedLines = buildReceiptLinesNoInventory(parsedLines, req.body.lines);
      }

      // #partial — per line, outstanding = ordered − received (the balance the supplier still
      // owes), independent of the remarks disposition. If anything is still owed, the PO STAYS
      // OPEN reduced to just the outstanding quantities ('partially-received') instead of closing;
      // the supplier fulfils the balance and it is received again until zero.
      const totalOutstanding = receivedLines.reduce((t, l) => t + Math.max(0, (Number(l.ordered) || 0) - (Number(l.received) || 0)), 0);

      if (receivedLines.length && totalOutstanding > 0) {
        const rewritten = rewritePOOutstanding(cur.rows[0].description, parsedLines, receivedLines);
        r = await client.query(
          `UPDATE purchase_orders SET status='partially-received', received_by=$1, received_at=NOW(),
             delivery_notes=COALESCE($2, delivery_notes), received_lines=$3::jsonb,
             description=$4, amount=$5, updated_at=NOW()
           WHERE id=$6 RETURNING *`,
          [String(receivedBy).trim(), orNull(notes), JSON.stringify(receivedLines), rewritten.description, rewritten.amount, req.params.id]
        );
      } else {
        // Fully received (or a blind receipt with no line data) — the terminal close, unchanged.
        // Stored, not just returned: the delivery receipt has to be printable again later, and
        // `new_quantity` is a snapshot of stock at receipt that cannot be recomputed once
        // production starts withdrawing. '[]' for a hand-raised order is a real answer.
        r = await client.query(
          `UPDATE purchase_orders SET status='RECEIVED', received_by=$1, received_at=NOW(),
             delivery_notes=COALESCE($2, delivery_notes), received_lines=$3::jsonb, updated_at=NOW()
           WHERE id=$4 RETURNING *`,
          [String(receivedBy).trim(), orNull(notes), JSON.stringify(receivedLines), req.params.id]
        );
      }

      // Section D — #H5: any line the warehouse marked 'Incomplete' (defective/short) goes back to
      // the supplier. Create ONE return delivery listing those lines, tagged to this PO via
      // return_of_po_id, so it surfaces in Logistics' "Returns to supplier" queue (pending →
      // dispatched → delivered). No stock moved for these lines — Incomplete shelves nothing — so
      // this is purely the return record. Created in THIS transaction with the receipt, and only
      // when there is at least one defective line, so a clean receipt raises no return.
      const defectiveLines = receivedLines.filter(l => l.remarks === 'Incomplete');
      if (defectiveLines.length) {
        const ry = new Date().getFullYear();
        const rlast = await client.query(`SELECT delivery_number FROM deliveries WHERE delivery_number LIKE $1 ORDER BY delivery_number DESC LIMIT 1 FOR UPDATE`, [`DR-${ry}-%`]);
        let rc = 1;
        if (rlast.rows[0]) { const n = parseInt(rlast.rows[0].delivery_number.split('-')[2], 10); if (!isNaN(n)) rc = n + 1; }
        const returnNumber = `DR-${ry}-${String(rc).padStart(4, '0')}`;
        const returnItems = JSON.stringify(defectiveLines.map(l => ({
          itemName: l.itemName, quantity: Number(l.received) || 0, ordered: Number(l.ordered) || 0, unit: null,
        })));
        await client.query(
          `INSERT INTO deliveries (id, delivery_number, sales_order_id, withdrawal_id, return_of_po_id, destination, items, status, notes)
           VALUES ($1,$2,NULL,NULL,$3,$4,$5::jsonb,'pending',$6)`,
          [`DEL-RET-${req.params.id}-${Date.now()}`, returnNumber, req.params.id,
           cur.rows[0].client || 'Supplier', returnItems,
           `Defective/short units returned for ${cur.rows[0].po_number}`]
        );
      }
    } else {
      r = await client.query(
        `UPDATE purchase_orders SET status='cancelled', cancelled_by=$1, cancelled_at=NOW(),
           delivery_notes=COALESCE($2, delivery_notes), updated_at=NOW() WHERE id=$3 RETURNING *`,
        [actor, orNull(notes), req.params.id]
      );
    }
    await client.query('COMMIT');
    const row = r.rows[0];
    res.json({
      id: row.id,
      poNumber: row.po_number,
      status: row.status,
      inTransitAt: row.in_transit_at ?? null,
      inTransitBy: row.in_transit_by ?? null,
      receivedAt: row.received_at ?? null,
      receivedBy: row.received_by ?? null,
      cancelledAt: row.cancelled_at ?? null,
      cancelledBy: row.cancelled_by ?? null,
      deliveryNotes: row.delivery_notes ?? null,
      // What this receipt did to stock, so the portal can say so rather than leave the user
      // wondering whether inventory moved. `receivedLines` is the FULL per-line breakdown
      // (including short/defective lines that added nothing) for the printed receipt.
      inventoryApplied: applied,
      receivedLines,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // An unresolvable line is the caller's problem to fix, not a server fault.
    if (err.statusCode === 400) return res.status(400).json({ error: err.message });
    console.error('purchase-order delivery error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// DELETE /api/purchase-orders (admin only - clear all purchase orders)
app.delete('/api/purchase-orders', requireAdmin, async (req, res) => {
  try {
    await query('DELETE FROM purchase_orders');
    res.json({ message: 'All purchase orders cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/purchase-orders/:id (admin only)
app.delete('/api/purchase-orders/:id', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  const start = Date.now();
  try {
    console.log(`🗑️  Deleting purchase order ${req.params.id}`);
    
    // voucher_po_payments is ON DELETE RESTRICT, so the database would refuse this anyway; say why
    // in words rather than returning a foreign-key error. Voided vouchers count too: their payment
    // lines remain on the record.
    const paidAgainst = await query('SELECT COUNT(*)::int AS n FROM voucher_po_payments WHERE purchase_order_id = $1', [req.params.id]);
    if (paidAgainst.rows[0].n > 0) {
      return res.status(409).json({ error: `This purchase order has ${paidAgainst.rows[0].n} payment line(s) on disbursement vouchers, so it can no longer be deleted` });
    }
    const result = await query('DELETE FROM purchase_orders WHERE id = $1', [req.params.id]);
    
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Purchase order not found' });
    }
    
    const duration = Date.now() - start;
    console.log(`✅ Purchase order deleted in ${duration}ms`);
    
    res.json({ 
      message: 'Purchase order deleted',
      id: req.params.id,
      duration: `${duration}ms`
    });
  } catch (err) {
    const duration = Date.now() - start;
    console.error(`❌ Failed to delete purchase order after ${duration}ms:`, err.message);
    res.status(500).json({ 
      error: err.message,
      duration: `${duration}ms`
    });
  }
});

// PATCH /api/purchase-orders/:id — general edit for admin/purchasing/office_admin.
// Approval is NOT done here: `status` is admin-only, because this route is open to
// purchasing and they must not be able to approve their own purchase orders. Everyone
// (including admins) should use PUT /:id/approve, which records the approver and flips
// the linked purchase request in the same transaction.
app.patch('/api/purchase-orders/:id', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    const isAdmin = effectiveRole(req.user) === 'admin' || effectiveRole(req.user) === 'owner';
    if (req.body.status !== undefined && !isAdmin) {
      return res.status(403).json({ error: 'Only an admin can change a purchase order status' });
    }
    // #3 — a purchase order is only editable after it has been rejected (by the admin or by
    // accounting). An in-flight, approved, or received order is locked. The dedicated
    // approve/reject/delivery routes carry their own status transitions and are unaffected.
    const cur = (await query('SELECT status FROM purchase_orders WHERE id = $1', [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Purchase order not found' });
    if (cur.status !== 'rejected') {
      return res.status(409).json({ error: 'A purchase order can only be edited after it has been rejected.' });
    }
    const cols = {
      status: req.body.status,
      description: req.body.description,
      client: req.body.client,
      amount: req.body.amount,
      delivery_date: req.body.deliveryDate,
      // editable PDF header fields
      doc_date: req.body.docDate,
      prepared_by: req.body.preparedBy,
      reviewed_by: req.body.reviewedBy,
      supplier_address: req.body.supplierAddress,
      supplier_contact: req.body.supplierContact,
      payment_terms: req.body.paymentTerms,
      po_type: req.body.poType,
      payment_mode: req.body.paymentMode,
      vat_type: req.body.vatType,
      terms_and_conditions: req.body.termsAndConditions,
    };
    const updates = [];
    const values = [];
    let i = 1;
    for (const [k, v] of Object.entries(cols)) {
      if (v !== undefined) {
        updates.push(`${k} = $${i++}`);
        values.push(v === '' ? null : v);
      }
    }
    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    updates.push('updated_at = NOW()');
    values.push(req.params.id);
    await query(
      `UPDATE purchase_orders SET ${updates.join(', ')} WHERE id = $${values.length}`,
      values
    );
    const result = await query(
      `SELECT id, po_number, client, description, amount, status, created_date, delivery_date, assigned_assets, order_type,
              doc_date, prepared_by, reviewed_by, supplier_address, supplier_contact, payment_terms, terms_and_conditions, po_type, payment_mode, vat_type
       FROM purchase_orders WHERE id = $1`,
      [req.params.id]
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Purchase order not found' });
    res.json({
      id: row.id,
      poNumber: row.po_number,
      client: row.client,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
      orderType: row.order_type,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      supplierAddress: row.supplier_address,
      supplierContact: row.supplier_contact,
      paymentTerms: row.payment_terms,
      poType: row.po_type ?? null,
      paymentMode: row.payment_mode ?? null,
      vatType: row.vat_type ?? null,
      termsAndConditions: row.terms_and_conditions,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/transactions
app.get('/api/transactions', async (req, res) => {
  try {
    const pg = pageClause(req, 1);
    const result = await query(
      `SELECT id, po_number, type, description, amount, asset_id, date, receipt
       FROM transactions ORDER BY date DESC, id${pg.sql}`,
      pg.params
    );
    const transactions = result.rows.map((row) => ({
      id: row.id,
      poNumber: row.po_number,
      type: row.type,
      description: row.description,
      amount: parseFloat(row.amount),
      assetId: row.asset_id,
      date: row.date,
      receipt: row.receipt,
    }));
    res.json(transactions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/transactions (admin only - clear all transactions)
app.delete('/api/transactions', requireAdmin, async (req, res) => {
  try {
    await query('DELETE FROM transactions');
    res.json({ message: 'All transactions cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin-only orders clear
app.post('/api/orders/admin/clear', requireAdmin, async (req, res) => {
  try {
    await query('TRUNCATE TABLE purchase_orders RESTART IDENTITY CASCADE');
    res.json({ message: 'All orders cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin-only purchase-orders clear
app.post('/api/purchase-orders/admin/clear', requireAdmin, async (req, res) => {
  try {
    await query('TRUNCATE TABLE purchase_orders RESTART IDENTITY CASCADE');
    res.json({ message: 'All purchase orders cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin-only transactions clear
app.post('/api/transactions/admin/clear', requireAdmin, async (req, res) => {
  try {
    await query('TRUNCATE TABLE transactions RESTART IDENTITY CASCADE');
    res.json({ message: 'All transactions cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

console.log('Orders admin clear route registered: POST /api/orders/admin/clear');
console.log('Purchase Orders admin clear route registered: POST /api/purchase-orders/admin/clear');
console.log('Transactions admin clear route registered: POST /api/transactions/admin/clear');

// POST /api/transactions (admin only)
app.post('/api/transactions', requireAdmin, async (req, res) => {
  try {
    const { poNumber, type, description, amount, assetId, date, receipt } = req.body;
    const id = `TXN-${Date.now()}`;
    const txnDate = date || new Date().toISOString().split('T')[0];
    await query(
      `INSERT INTO transactions (id, po_number, type, description, amount, asset_id, date, receipt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, poNumber, type, description, amount, assetId, txnDate, receipt || null]
    );
    const result = await query(
      `SELECT id, po_number, type, description, amount, asset_id, date, receipt
       FROM transactions WHERE id = $1`,
      [id]
    );
    const row = result.rows[0];
    res.status(201).json({
      id: row.id,
      poNumber: row.po_number,
      type: row.type,
      description: row.description,
      amount: parseFloat(row.amount),
      assetId: row.asset_id,
      date: row.date,
      receipt: row.receipt,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Sales Orders API ───────────────────────────────────────

// (Removed a dead duplicate GET /api/sales-orders — Express serves the earlier
// registration (~line 1012), so this second one (with driver/vehicle/delivery
// joins) was unreachable. If those enriched fields are needed later, merge the
// join into the live handler rather than re-adding a shadow route.)
// requireRole, not requireAdmin: the /sales portal raises these. Note requireAdmin also
// excludes the owner (it tests role === 'admin' literally), so this widens access to the
// super-admin too.
app.post('/api/sales-orders', requireRole(['admin', 'sales']), async (req, res) => {
  try {
    const {
      soNumber,
      client,
      description,
      amount,
      deliveryDate,
      assignedAssets = [],
      createdDate = new Date().toISOString().split('T')[0],
      // CRM / trading additions (all optional, nullable)
      customerId,
      line,
      source,
      costAmount,
      inquiryId,
      // editable PDF header fields
      docDate,
      preparedBy,
      reviewedBy,
      customerAddress,
      customerContact,
      paymentTerms,
      termsAndConditions,
    } = req.body;

    const row = await createSalesOrder({
      soNumber, client, customerId: customerId || null, description,
      amount, deliveryDate, createdDate, assignedAssets,
      line: line || null, source: source || null,
      inquiryId: inquiryId || null, costAmount: (costAmount === undefined || costAmount === '') ? null : costAmount,
      docDate: docDate || null, preparedBy: preparedBy || undefined, reviewedBy: reviewedBy || null,
      customerAddress: customerAddress || null, customerContact: customerContact || null,
      paymentTerms: paymentTerms || undefined, termsAndConditions: termsAndConditions || null,
      status: 'pending',
    });

    res.status(201).json({
      id: row.id,
      soNumber: row.so_number,
      client: row.client,
      customerId: row.customer_id,
      description: row.description,
      amount: parseFloat(row.amount),
      costAmount: row.cost_amount === null ? null : parseFloat(row.cost_amount),
      line: row.line,
      source: row.source,
      inquiryId: row.inquiry_id,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      customerAddress: row.customer_address,
      customerContact: row.customer_contact,
      paymentTerms: row.payment_terms,
      termsAndConditions: row.terms_and_conditions,
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
    });
  } catch (err) {
    sendDbError(res, err, 'sales order create');
  }
});

// GET /api/miscellaneous-expenses (admin only)
app.get('/api/miscellaneous-expenses', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    let whereClause = '';
    const params = [];
    
    if (startDate || endDate) {
      whereClause = 'WHERE 1=1';
      if (startDate) {
        whereClause += ` AND expense_date >= $${params.length + 1}`;
        params.push(startDate);
      }
      if (endDate) {
        whereClause += ` AND expense_date <= $${params.length + 1}`;
        params.push(endDate);
      }
    }
    
    const result = await query(
      `SELECT id, description, amount, category, expense_date, created_by, created_at, updated_at
       FROM miscellaneous_expenses 
       ${whereClause}
       ORDER BY created_at DESC`,
      params
    );
    
    // Ensure expense_date is properly formatted and returned
    const expenses = result.rows.map(row => ({
      ...row,
      expenseDate: row.expense_date || new Date().toISOString().split('T')[0] // Fallback to today if missing
    }));
    
    res.json(expenses);
  } catch (err) {
    console.error('Error fetching miscellaneous expenses:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/miscellaneous-expenses (admin only)
app.post('/api/miscellaneous-expenses', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    const { description, amount, category, expense_date, created_by } = req.body;
    
    const id = `MISC-${Date.now()}`;
    
    await query(
      `INSERT INTO miscellaneous_expenses (id, description, amount, category, expense_date, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, description, amount, category, expense_date, created_by]
    );
    
    const result = await query(
      `SELECT id, description, amount, category, expense_date, created_by, created_at, updated_at
       FROM miscellaneous_expenses WHERE id = $1`,
      [id]
    );
    
    const row = result.rows[0];
    res.status(201).json({
      id: row.id,
      description: row.description,
      amount: parseFloat(row.amount),
      category: row.category,
      expenseDate: row.expense_date,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    });
  } catch (err) {
    console.error('Error creating miscellaneous expense:', err);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/miscellaneous-expenses/:id (admin only)
app.patch('/api/miscellaneous-expenses/:id', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    const { description, amount, category, expense_date } = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    
    if (description !== undefined) {
      updates.push(`description = $${i++}`);
      values.push(description);
    }
    if (amount !== undefined) {
      updates.push(`amount = $${i++}`);
      values.push(amount);
    }
    if (category !== undefined) {
      updates.push(`category = $${i++}`);
      values.push(category);
    }
    if (expense_date !== undefined) {
      updates.push(`expense_date = $${i++}`);
      values.push(expense_date);
    }
    
    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    
    updates.push('updated_at = NOW()');
    values.push(req.params.id);
    
    await query(
      `UPDATE miscellaneous_expenses SET ${updates.join(', ')} WHERE id = $${i}`,
      values
    );
    
    const result = await query(
      `SELECT id, description, amount, category, expense_date, created_by, created_at, updated_at
       FROM miscellaneous_expenses WHERE id = $1`,
      [req.params.id]
    );
    
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Miscellaneous expense not found' });
    
    res.json({
      id: row.id,
      description: row.description,
      amount: parseFloat(row.amount),
      category: row.category,
      expenseDate: row.expense_date,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    });
  } catch (err) {
    console.error('Error updating miscellaneous expense:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/miscellaneous-expenses/:id (admin only)
app.delete('/api/miscellaneous-expenses/:id', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    await query('DELETE FROM miscellaneous_expenses WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (err) {
    console.error('Error deleting miscellaneous expense:', err);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/sales-orders/:id (admin only)
app.patch('/api/sales-orders/:id', requireRole(['admin', 'sales']), async (req, res) => {
  try {
    const { status, description } = req.body;
    // #3 — an admin may only edit a sales order's CONTENT once it has been rejected; a pure
    // status transition (approve / PAID / complete / the reject itself) is always allowed, and
    // sales editing/pricing their own order is unaffected (the gate is admin-scoped).
    const isAdminEditor = ['admin', 'owner'].includes(effectiveRole(req.user));
    const contentKeys = ['description','client','customerName','amount','costAmount','customerId','line','source','deliveryDate','docDate','preparedBy','reviewedBy','customerAddress','customerContact','paymentTerms','termsAndConditions'];
    if (isAdminEditor && contentKeys.some(k => req.body[k] !== undefined)) {
      const cur = (await query('SELECT status FROM sales_orders WHERE id = $1', [req.params.id])).rows[0];
      if (!cur) return res.status(404).json({ error: 'Sales order not found' });
      if (cur.status !== 'rejected') {
        return res.status(409).json({ error: 'A sales order can only be edited after it has been rejected.' });
      }
    }
    // Editable pricing/CRM fields (Phase 7e): owner sets the client price on the SO itself.
    const cols = {
      status, description,
      amount: req.body.amount,
      cost_amount: req.body.costAmount,
      customer_id: req.body.customerId,
      line: req.body.line,
      source: req.body.source,
      delivery_date: req.body.deliveryDate,
      // editable PDF header fields
      doc_date: req.body.docDate,
      prepared_by: req.body.preparedBy,
      reviewed_by: req.body.reviewedBy,
      customer_address: req.body.customerAddress,
      customer_contact: req.body.customerContact,
      payment_terms: req.body.paymentTerms,
      terms_and_conditions: req.body.termsAndConditions,
    };
    const updates = [];
    const values = [];
    let i = 1;

    for (const [k, v] of Object.entries(cols)) {
      if (v !== undefined) {
        updates.push(`${k} = $${i++}`);
        values.push(v === '' ? null : v);
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push('updated_at = NOW()');
    values.push(req.params.id);

    await query(
      `UPDATE sales_orders SET ${updates.join(', ')} WHERE id = $${values.length}`,
      values
    );

    const result = await query(
      `SELECT id, so_number, client, customer_id, description, amount, cost_amount, line, source, status, created_date, delivery_date, assigned_assets,
              doc_date, prepared_by, reviewed_by, customer_address, customer_contact, payment_terms, terms_and_conditions
       FROM sales_orders WHERE id = $1`,
      [req.params.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Sales order not found' });
    }

    const row = result.rows[0];
    res.json({
      id: row.id,
      soNumber: row.so_number,
      client: row.client,
      customerId: row.customer_id,
      description: row.description,
      amount: parseFloat(row.amount),
      costAmount: row.cost_amount === null ? null : parseFloat(row.cost_amount),
      line: row.line,
      source: row.source,
      docDate: row.doc_date,
      preparedBy: row.prepared_by,
      reviewedBy: row.reviewed_by,
      customerAddress: row.customer_address,
      customerContact: row.customer_contact,
      paymentTerms: row.payment_terms,
      termsAndConditions: row.terms_and_conditions,
      status: row.status,
      createdDate: row.created_date,
      deliveryDate: row.delivery_date,
      assignedAssets: row.assigned_assets || [],
    });
  } catch (err) {
    console.error('Sales order update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/sales-orders/:id (admin only)
app.delete('/api/sales-orders/:id', requireRole(['admin', 'sales']), async (req, res) => {
  const start = Date.now();
  try {
    console.log(`🗑️  Deleting sales order ${req.params.id}`);
    
    const result = await query('DELETE FROM sales_orders WHERE id = $1', [req.params.id]);
    
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Sales order not found' });
    }
    
    const duration = Date.now() - start;
    console.log(`✅ Sales order deleted in ${duration}ms`);
    
    res.json({ 
      message: 'Sales order deleted',
      id: req.params.id,
      duration: `${duration}ms`
    });
  } catch (err) {
    const duration = Date.now() - start;
    console.error(`❌ Failed to delete sales order after ${duration}ms:`, err.message);
    res.status(500).json({
      error: err.message,
      duration: `${duration}ms`
    });
  }
});

// ─── Deliveries API (the /logistics portal) ────────────────────────────────
// One delivery row per dispatched sales order. Deliberately narrow — no drivers, vehicles
// or GPS; that fleet feature was removed wholesale (server/remove-fleet.js) and is not
// being rebuilt here. An approved sales order with no row is implicitly "pending".
function mapDelivery(r) {
  return r && {
    id: r.id,
    deliveryNumber: r.delivery_number,
    salesOrderId: r.sales_order_id,
    status: r.status,
    dispatchedBy: r.dispatched_by ?? null,
    dispatchedAt: r.dispatched_at ?? null,
    deliveredAt: r.delivered_at ?? null,
    receivedBy: r.received_by ?? null,
    notes: r.notes ?? null,
    createdAt: r.created_at,
    // Joined from sales_orders so the portal can render a job without a second fetch.
    soNumber: r.so_number ?? null,
    client: r.client ?? null,
    customerAddress: r.customer_address ?? null,
    customerContact: r.customer_contact ?? null,
    amount: r.amount === null || r.amount === undefined ? null : parseFloat(r.amount),
    soStatus: r.so_status ?? null,
    deliveryDate: r.delivery_date ?? null,
    // Section D — #5/#15: withdrawal-origin deliveries carry no sales order; these describe them.
    withdrawalId: r.withdrawal_id ?? null,
    destination: r.destination ?? null,
    items: r.items ?? null,
    // Supplier-return deliveries (defective units going back): the PO they return for.
    returnOfPoId: r.return_of_po_id ?? null,
    returnPoNumber: r.return_po_number ?? null,
  };
}

app.get('/api/deliveries', requireRole(['admin', 'logistics']), async (req, res) => {
  try {
    const pg = pageClause(req, 1);
    const r = await query(
      `SELECT d.*, so.so_number, so.client, so.customer_address, so.customer_contact,
              so.amount, so.status AS so_status, so.delivery_date, po.po_number AS return_po_number
       FROM deliveries d
       LEFT JOIN sales_orders so ON so.id = d.sales_order_id
       LEFT JOIN purchase_orders po ON po.id = d.return_of_po_id
       ORDER BY d.created_at DESC${pg.sql}`,
      pg.params
    );
    res.json(r.rows.map(mapDelivery));
  } catch (err) { sendDbError(res, err, 'deliveries list'); }
});

// Dispatch — creates the delivery record for a sales order.
app.post('/api/deliveries', requireRole(['admin', 'logistics']), async (req, res) => {
  try {
    const { salesOrderId, notes } = req.body;
    if (!salesOrderId) return res.status(400).json({ error: 'A sales order is required' });

    const so = await query('SELECT id, status FROM sales_orders WHERE id = $1', [salesOrderId]);
    if (!so.rows[0]) return res.status(404).json({ error: 'Sales order not found' });
    // Approval stamps the order 'PAID' (the status revenue recognition keys off); 'approved' can
    // also appear on legacy/interim rows. Both are dispatchable — the old check accepted only
    // 'approved', so a normally-approved (PAID) order could never be dispatched.
    if (!['approved', 'PAID'].includes(so.rows[0].status)) {
      return res.status(400).json({ error: 'Only an approved sales order can be dispatched' });
    }
    const dupe = await query(`SELECT id FROM deliveries WHERE sales_order_id = $1 AND status <> 'cancelled' LIMIT 1`, [salesOrderId]);
    if (dupe.rows[0]) return res.status(400).json({ error: 'This sales order already has a delivery' });

    // DR-YYYY-NNNN, same recipe as pr_number.
    const year = new Date().getFullYear();
    const last = await query(`SELECT delivery_number FROM deliveries WHERE delivery_number LIKE $1 ORDER BY delivery_number DESC LIMIT 1`, [`DR-${year}-%`]);
    let counter = 1;
    if (last.rows[0]) { const n = parseInt(last.rows[0].delivery_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
    const deliveryNumber = `DR-${year}-${String(counter).padStart(4, '0')}`;
    const id = `DEL-${Date.now()}`;

    try {
      await query(
        `INSERT INTO deliveries (id, delivery_number, sales_order_id, status, dispatched_by, dispatched_at, notes)
         VALUES ($1, $2, $3, 'dispatched', $4, NOW(), $5)`,
        [id, deliveryNumber, salesOrderId, req.user?.name || 'Logistics', orNull(notes)]
      );
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'That delivery number was just taken — try again' });
      throw e;
    }
    const r = await query('SELECT * FROM deliveries WHERE id = $1', [id]);
    res.status(201).json(mapDelivery(r.rows[0]));
  } catch (err) { sendDbError(res, err, 'delivery create'); }
});

// Dispatch, complete or cancel a delivery.
app.put('/api/deliveries/:id', requireRole(['admin', 'logistics']), async (req, res) => {
  try {
    const { status, receivedBy, notes } = req.body;
    // Section D — #15: 'dispatched' handles the withdrawal-origin delivery, which is auto-created
    // 'pending' (a sales-order dispatch skips straight to 'dispatched' via POST /deliveries).
    if (!['dispatched', 'delivered', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: "status must be 'dispatched', 'delivered' or 'cancelled'" });
    }
    const cur = await query('SELECT status FROM deliveries WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Delivery not found' });
    if (cur.rows[0].status === 'delivered') return res.status(400).json({ error: 'This delivery is already completed' });

    if (status === 'dispatched') {
      if (cur.rows[0].status !== 'pending') return res.status(400).json({ error: 'Only a pending delivery can be dispatched' });
      const r = await query(
        `UPDATE deliveries SET status='dispatched', dispatched_by=$1, dispatched_at=NOW(), notes=COALESCE($2, notes), updated_at=NOW()
         WHERE id=$3 RETURNING *`,
        [req.user?.name || 'Logistics', orNull(notes), req.params.id]
      );
      return res.json(mapDelivery(r.rows[0]));
    }

    if (status === 'delivered') {
      if (!String(receivedBy || '').trim()) return res.status(400).json({ error: 'Who received the delivery is required' });
      const r = await query(
        `UPDATE deliveries SET status='delivered', received_by=$1, delivered_at=NOW(), notes=COALESCE($2, notes), updated_at=NOW()
         WHERE id=$3 RETURNING *`,
        [String(receivedBy).trim(), orNull(notes), req.params.id]
      );
      return res.json(mapDelivery(r.rows[0]));
    }
    const r = await query(
      `UPDATE deliveries SET status='cancelled', notes=COALESCE($1, notes), updated_at=NOW() WHERE id=$2 RETURNING *`,
      [orNull(notes), req.params.id]
    );
    res.json(mapDelivery(r.rows[0]));
  } catch (err) { sendDbError(res, err, 'delivery update'); }
});

// ─── Inventory API ─────────────────────────────────────────

// (Removed a dead duplicate GET /api/inventory — Express serves the earlier
// registration (~line 1060), so this second one was unreachable.)

// ITM-###### — six digits, no year (Section H — #11). Shared by POST /api/inventory and the
// item-request review route, which also creates inventory rows — one generator so the two
// cannot drift apart.
//
// Only new-format codes are considered for the max, via the regex `^ITM-[0-9]{6}$`. Existing
// ITM-YYYY-NNNN codes are left untouched and cannot collide — a different pattern and length.
//
// Takes a `db` (the pool's `query`, or a transaction client) so the review route can read the
// last code inside its own transaction. Reads-then-inserts without a lock, so two concurrent
// adds can still collide: both callers catch 23505 and report a conflict rather than a 500.
async function nextItemCode(db) {
  const last = await db(
    `SELECT item_code FROM inventory WHERE item_code ~ '^ITM-[0-9]{6}$' ORDER BY item_code DESC LIMIT 1`
  );
  let counter = 1;
  if (last.rows[0]) { const n = parseInt(last.rows[0].item_code.split('-')[1], 10); if (!isNaN(n)) counter = n + 1; }
  return `ITM-${String(counter).padStart(6, '0')}`;
}

// POST /api/inventory (admin/purchasing/office_admin/warehouse)
app.post('/api/inventory', requireRole(['admin','purchasing','office_admin','warehouse']), async (req, res) => {
  try {
    const {
      itemCode,
      itemName,
      description,
      quantity = 0,
      unit = 'pieces',
      unitCost = 0,
      location,
      supplier
    } = req.body;
    
    if (!String(itemName || '').trim()) return res.status(400).json({ error: 'Item name is required' });

    // The warehouse portal no longer asks staff to invent a code, so generate ITM-YYYY-NNNN
    // when none is supplied. Only when absent: the admin's own item modal sends its own code.
    // item_code is NOT NULL UNIQUE, so a blank one used to surface as a raw 500.
    let finalItemCode = String(itemCode || '').trim();
    if (!finalItemCode) finalItemCode = await nextItemCode(query);

    const id = `INV-${Date.now()}`;
    const defaultReorderLevel = 10; // Set default reorder level internally

    try {
      await query(
        `INSERT INTO inventory (id, item_code, item_name, description, quantity, unit, reorder_level, unit_cost, location, supplier)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, finalItemCode, itemName, description, quantity, unit, defaultReorderLevel, unitCost, location, supplier]
      );
    } catch (e) {
      // 23505 = unique_violation. The generator reads-then-inserts without a lock, so two
      // concurrent adds can land on the same number; report it as a conflict, not a 500.
      if (e.code === '23505') return res.status(409).json({ error: `Item code ${finalItemCode} is already taken — try again` });
      throw e;
    }
    
    const result = await query(
      `SELECT id, item_code, item_name, description, quantity, unit, unit_cost, location, supplier
       FROM inventory WHERE id = $1`,
      [id]
    );
    
    const row = result.rows[0];
    res.status(201).json({
      id: row.id,
      itemCode: row.item_code,
      itemName: row.item_name,
      description: row.description,
      quantity: parseFloat(row.quantity),
      unit: row.unit,
      unitCost: parseFloat(row.unit_cost),
      totalCost: parseFloat(row.quantity) * parseFloat(row.unit_cost),
      location: row.location,
      supplier: row.supplier,
    });
  } catch (err) {
    sendDbError(res, err, 'inventory create');
  }
});

// PATCH /api/inventory/:id (admin/purchasing/office_admin/warehouse)
app.patch('/api/inventory/:id', requireRole(['admin','purchasing','office_admin','warehouse']), async (req, res) => {
  try {
    const { itemName, description, quantity, unit, reorderLevel, unitCost, location, supplier } = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    
    if (itemName !== undefined) {
      updates.push(`item_name = $${i++}`);
      values.push(itemName);
    }
    if (description !== undefined) {
      updates.push(`description = $${i++}`);
      values.push(description);
    }
    if (quantity !== undefined) {
      updates.push(`quantity = $${i++}`);
      values.push(quantity);
    }
    if (unit !== undefined) {
      updates.push(`unit = $${i++}`);
      values.push(unit);
    }
    if (reorderLevel !== undefined) {
      updates.push(`reorder_level = $${i++}`);
      values.push(reorderLevel);
    }
    if (unitCost !== undefined) {
      updates.push(`unit_cost = $${i++}`);
      values.push(unitCost);
    }
    if (location !== undefined) {
      updates.push(`location = $${i++}`);
      values.push(location);
    }
    if (supplier !== undefined) {
      updates.push(`supplier = $${i++}`);
      values.push(supplier);
    }
    
    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    
    updates.push('updated_at = NOW()');
    values.push(req.params.id);
    
    await query(
      `UPDATE inventory SET ${updates.join(', ')} WHERE id = $${values.length}`,
      values
    );
    
    const result = await query(
      `SELECT id, item_code, item_name, description, quantity, unit, reorder_level, unit_cost, location, supplier
       FROM inventory WHERE id = $1`,
      [req.params.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Inventory item not found' });
    }
    
    const row = result.rows[0];
    res.json({
      id: row.id,
      itemCode: row.item_code,
      itemName: row.item_name,
      description: row.description,
      quantity: parseFloat(row.quantity),
      unit: row.unit,
      reorderLevel: parseFloat(row.reorder_level),
      unitCost: parseFloat(row.unit_cost),
      totalCost: parseFloat(row.quantity) * parseFloat(row.unit_cost),
      location: row.location,
      supplier: row.supplier,
    });
  } catch (err) {
    sendDbError(res, err, 'inventory update');
  }
});

// DELETE /api/inventory/:id (admin only)
app.delete('/api/inventory/:id', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    console.log('Deleting inventory item:', req.params.id);
    await query('DELETE FROM inventory WHERE id = $1', [req.params.id]);
    console.log('Inventory item deleted successfully');
    res.json({ message: 'Inventory item deleted' });
  } catch (err) {
    sendDbError(res, err, 'inventory delete');
  }
});

// ─── Miscellaneous API ───────────────────────────────────────

// (Removed a dead duplicate GET /api/miscellaneous — Express serves the earlier
// registration (~line 1085), so this second one was unreachable.)

// POST /api/miscellaneous (admin only)
app.post('/api/miscellaneous', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    const { 
      description, 
      amount, 
      transactionDate, 
      category = 'other', 
      notes,
      status = 'pending'
    } = req.body;
    
    const id = `MISC-${Date.now()}`;
    const txnDate = transactionDate || new Date().toISOString().split('T')[0];
    
    await query(
      `INSERT INTO miscellaneous (id, description, amount, status, transaction_date, category, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, description, amount, status, txnDate, category, notes]
    );
    
    const result = await query(
      `SELECT id, description, amount, status, transaction_date, category, notes
       FROM miscellaneous WHERE id = $1`,
      [id]
    );
    
    const row = result.rows[0];
    res.status(201).json({
      id: row.id,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      transactionDate: row.transaction_date,
      category: row.category,
      notes: row.notes,
    });
  } catch (err) {
    console.error('Miscellaneous creation error:', err);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/miscellaneous/:id (admin only)
app.patch('/api/miscellaneous/:id', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    const { description, amount, status, transactionDate, category, notes } = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    
    if (description !== undefined) {
      updates.push(`description = $${i++}`);
      values.push(description);
    }
    if (amount !== undefined) {
      updates.push(`amount = $${i++}`);
      values.push(amount);
    }
    if (status !== undefined) {
      updates.push(`status = $${i++}`);
      values.push(status);
    }
    if (transactionDate !== undefined) {
      updates.push(`transaction_date = $${i++}`);
      values.push(transactionDate);
    }
    if (category !== undefined) {
      updates.push(`category = $${i++}`);
      values.push(category);
    }
    if (notes !== undefined) {
      updates.push(`notes = $${i++}`);
      values.push(notes);
    }
    
    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    
    updates.push('updated_at = NOW()');
    values.push(req.params.id);
    
    await query(
      `UPDATE miscellaneous SET ${updates.join(', ')} WHERE id = $${values.length}`,
      values
    );
    
    const result = await query(
      `SELECT id, description, amount, status, transaction_date, category, notes
       FROM miscellaneous WHERE id = $1`,
      [req.params.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Miscellaneous entry not found' });
    }
    
    const row = result.rows[0];
    res.json({
      id: row.id,
      description: row.description,
      amount: parseFloat(row.amount),
      status: row.status,
      transactionDate: row.transaction_date,
      category: row.category,
      notes: row.notes,
    });
  } catch (err) {
    console.error('Miscellaneous update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/miscellaneous/:id (admin only)
app.delete('/api/miscellaneous/:id', requireRole(['admin','bookkeeper','office_admin']), async (req, res) => {
  try {
    await query('DELETE FROM miscellaneous WHERE id = $1', [req.params.id]);
    res.json({ message: 'Miscellaneous entry deleted' });
  } catch (err) {
    console.error('Miscellaneous deletion error:', err);
    res.status(500).json({ error: err.message });
  }
});

// [removed] Traccar GPS Tracking routes — GPS/fleet feature removed.

// POST /api/init - create tables and seed (convenience endpoint)
app.post('/api/init', requireRole(['admin']), async (req, res) => {
  try {
    await seed();
    res.json({ message: 'Database initialized and seeded' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ====================================================
// EMPLOYEE & DRIVER PORTAL API ENDPOINTS
// ====================================================


// Get employee notifications
app.get('/api/employee/:id/notifications', async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM notifications 
       WHERE recipient_type = 'employee' 
       AND recipient_id = $1
       ORDER BY created_at DESC LIMIT 20`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mark notification as read
app.put('/api/notifications/:id/read', async (req, res) => {
  try {
    await query(
      'UPDATE notifications SET is_read=true WHERE id=$1',
      [req.params.id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- MATERIAL REQUEST ENDPOINTS ---

// Submit material request
app.post('/api/material-requests', requireAuth, async (req, res) => {
  try {
    const { item_name, item_code, quantity_requested, unit, purpose, urgency } = req.body;
    // Identity comes from the TOKEN, never the body. The old route trusted body
    // employee_id/employee_name, so any authenticated caller could file a request as anyone.
    const employee_id = req.user?.id ?? null;
    const employee_name = req.user?.name || 'Unknown';

    const reqNum = 'REQ-' + Date.now();
    const result = await query(
      `INSERT INTO material_requests
       (request_number, employee_id, employee_name,
        item_name, item_code, quantity_requested,
        unit, purpose, urgency, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')
       RETURNING *`,
      [reqNum, employee_id, employee_name, item_name,
       item_code, quantity_requested, unit,
       purpose, urgency || 'normal']
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    sendDbError(res, err, 'material request create');
  }
});

// Get material requests for one employee — a user may only read their OWN; admin/purchasing/
// office_admin may read anyone's. Without this any authenticated user could read another
// employee's request history by id.
app.get('/api/material-requests/employee/:id', requireAuth, async (req, res) => {
  try {
    const role = effectiveRole(req.user);
    const privileged = ['admin', 'owner', 'purchasing', 'office_admin'].includes(role);
    if (!privileged && String(req.params.id) !== String(req.user?.id ?? '')) {
      return res.status(403).json({ error: 'You can only view your own material requests' });
    }
    const result = await query(
      `SELECT * FROM material_requests
       WHERE employee_id = $1
       ORDER BY created_at DESC`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    sendDbError(res, err, 'material requests by employee');
  }
});

// Get ALL material requests — a review surface, so restricted to the roles that act on them
// (matches the approve route's guard). Previously any authenticated user could read everyone's.
app.get('/api/material-requests', requireRole(['admin','purchasing','office_admin']), async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM material_requests
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    sendDbError(res, err, 'material requests list');
  }
});

// Admin approve/reject material request. requireRole(['admin']) — the guard the #2
// hardening pass missed while it was fixing the sibling DELETE route below.
app.put('/api/material-requests/:id/review', requireRole(['admin']), async (req, res) => {
  try {
    const { status, admin_notes } = req.body;
    // Approve/reject only — mirror the status allow-list on /inventory-withdrawals/:id/review.
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: "status must be 'approved' or 'rejected'" });
    }
    // reviewed_by is derived from the authenticated reviewer, never the request body.
    // (reviewed_by is TEXT — see the runMigrations widening — so the admin's users.id fits.)
    const result = await query(
      `UPDATE material_requests
       SET status=$1, admin_notes=$2,
           reviewed_by=$3, reviewed_at=NOW(),
           updated_at=NOW()
       WHERE id=$4 RETURNING *`,
      [status, admin_notes, req.user.id, req.params.id]
    );
    
    const request = result.rows[0];
    if (!request) return res.status(404).json({ error: 'Material request not found' });

    // Send notification to employee
    if (request.employee_id) {
      await query(
        `INSERT INTO notifications
         (recipient_type, recipient_id, title, 
          message, type)
         VALUES ('employee', $1, $2, $3, $4)`,
        [
          request.employee_id,
          `Request ${status === 'approved' 
            ? 'Approved' : 'Rejected'}`,
          `Your request for ${request.item_name} 
           has been ${status}. 
           ${admin_notes ? 'Note: ' + admin_notes : ''}`,
          status === 'approved' ? 'success' : 'error'
        ]
      );
    }
    
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete material request (admin-only — this route was previously unguarded, #2)
app.delete('/api/material-requests/:id', requireRole(['admin']), async (req, res) => {
  try {
    const material_request_id = req.params.id;
    
    // Check if request exists
    const existingRequest = await query(
      'SELECT * FROM material_requests WHERE id = $1',
      [material_request_id]
    );
    
    if (existingRequest.rows.length === 0) {
      return res.status(404).json({ error: 'Material request not found' });
    }
    
    // Delete the request
    await query('DELETE FROM material_requests WHERE id = $1', [material_request_id]);
    
    res.json({ message: 'Material request deleted successfully' });
  } catch (err) {
    console.error('Error deleting material request:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Attendance module — Phase 0: persons roster. Admin-only (server is the real gate,
// like every other write route). qr_token is generated server-side (crypto.randomUUID)
// so it is authoritative and non-guessable; reissue mints a new one, invalidating the
// old card. Additive — touches only the new `persons` table.
// ============================================================================

// pay_rate normalizer shared by create/update. Blank/undefined/null -> null (no value / keep on
// update via COALESCE); a non-negative number -> that number; anything else -> INVALID_PAY so the
// route can 400. Admin-input only; no computation happens on it here.
const INVALID_PAY = Symbol('invalid_pay');
function normalizePayRate(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return INVALID_PAY;
  return n;
}

// photo_url normalizer. Blank/undefined/null -> null (no photo / keep on update via COALESCE); a
// string image data URL under the cap -> stored as-is; anything else -> INVALID_PHOTO so the route
// can 400. The client downscales to a ~300px JPEG (~20-50KB); the cap is generous headroom so a
// stray large payload can't bloat the row (express.json already limits the body to 5mb).
const INVALID_PHOTO = Symbol('invalid_photo');
const MAX_PHOTO_CHARS = 3_000_000;
function normalizePhoto(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > MAX_PHOTO_CHARS) return INVALID_PHOTO;
  return v;
}

// List all persons (roster)
app.get('/api/persons', requireRole(['admin']), async (req, res) => {
  try {
    const result = await query(
      `SELECT id, full_name, department, position, employment_type, status,
              hired_on, last_day, qr_token, pay_rate, photo_url,
              sss_ee, philhealth_ee, pagibig_ee, ot_eligible, withholding, sss_enrolled, created_at
         FROM persons
        ORDER BY (status = 'active') DESC, full_name ASC`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a person. qr_token is minted server-side, never accepted from the client.
app.post('/api/persons', requireRole(['admin']), async (req, res) => {
  try {
    const { full_name, department, position, employment_type, status, hired_on, last_day, pay_rate, photo_url,
            sss_ee, philhealth_ee, pagibig_ee, ot_eligible, withholding, sss_enrolled } = req.body;
    if (!full_name || !String(full_name).trim()) {
      return res.status(400).json({ error: 'full_name is required' });
    }
    const et = employment_type === 'daily' || employment_type === 'monthly' ? employment_type : null;
    const st = status === 'resigned' ? 'resigned' : 'active';
    const pr = normalizePayRate(pay_rate);
    if (pr === INVALID_PAY) return res.status(400).json({ error: 'pay_rate must be a non-negative number or blank' });
    const ph = normalizePhoto(photo_url);
    if (ph === INVALID_PHOTO) return res.status(400).json({ error: 'photo_url must be an image under ~2MB, or blank' });
    // Government deduction amounts (employee share) + withholding — same validation as pay_rate.
    const sss = normalizePayRate(sss_ee), phic = normalizePayRate(philhealth_ee), pgib = normalizePayRate(pagibig_ee);
    if (sss === INVALID_PAY) return res.status(400).json({ error: 'sss_ee must be a non-negative number or blank' });
    if (phic === INVALID_PAY) return res.status(400).json({ error: 'philhealth_ee must be a non-negative number or blank' });
    if (pgib === INVALID_PAY) return res.status(400).json({ error: 'pagibig_ee must be a non-negative number or blank' });
    const wtax = normalizePayRate(withholding);
    if (wtax === INVALID_PAY) return res.status(400).json({ error: 'withholding must be a non-negative number or blank' });
    const otEl = !!ot_eligible;
    // Default TRUE when the client doesn't send it, so a new person is enrolled unless explicitly off.
    const sssEnr = (sss_enrolled === undefined || sss_enrolled === null) ? true : !!sss_enrolled;
    const result = await query(
      `INSERT INTO persons (full_name, department, position, employment_type, status, hired_on, last_day, qr_token, pay_rate, photo_url, sss_ee, philhealth_ee, pagibig_ee, ot_eligible, withholding, sss_enrolled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id, full_name, department, position, employment_type, status, hired_on, last_day, qr_token, pay_rate, photo_url, sss_ee, philhealth_ee, pagibig_ee, ot_eligible, withholding, sss_enrolled, created_at`,
      [String(full_name).trim(), department || null, position || null, et, st,
       hired_on || null, last_day || null, randomUUID(), pr, ph, sss, phic, pgib, otEl, wtax, sssEnr]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a person. qr_token is intentionally NOT updatable here — use the reissue route.
//
// Key-presence semantics (NOT COALESCE): a field is written only when its key is present in the
// request body — and when present, its value is applied verbatim, INCLUDING null to clear a field
// back to blank. A field whose key is absent is left untouched. This is what lets the roster form
// change a money field to a different number AND clear it to blank, and lets the resign/reactivate
// toggle set last_day = NULL. (The old COALESCE approach treated null as "keep", so blanks could
// never be cleared and reactivation silently failed to clear last_day.)
app.patch('/api/persons/:id', requireRole(['admin']), async (req, res) => {
  try {
    const b = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if (has('full_name')) {
      if (!String(b.full_name).trim()) return res.status(400).json({ error: 'full_name cannot be empty' });
      push('full_name', String(b.full_name).trim());
    }
    if (has('department')) push('department', b.department || null);
    if (has('position')) push('position', b.position || null);
    if (has('employment_type')) push('employment_type', (b.employment_type === 'daily' || b.employment_type === 'monthly') ? b.employment_type : null);
    if (has('status')) push('status', b.status === 'resigned' ? 'resigned' : 'active');
    if (has('hired_on')) push('hired_on', b.hired_on || null);
    if (has('last_day')) push('last_day', b.last_day || null);

    // Money fields (pay_rate + sensitive government deductions + withholding): same non-negative-
    // number-or-blank validation. When present, the parsed value (a number, or null to clear) is
    // written directly.
    for (const col of ['pay_rate', 'sss_ee', 'philhealth_ee', 'pagibig_ee', 'withholding']) {
      if (has(col)) {
        const n = normalizePayRate(b[col]);
        if (n === INVALID_PAY) return res.status(400).json({ error: `${col} must be a non-negative number or blank` });
        push(col, n);
      }
    }
    if (has('photo_url')) {
      const ph = normalizePhoto(b.photo_url);
      if (ph === INVALID_PHOTO) return res.status(400).json({ error: 'photo_url must be an image under ~2MB, or blank' });
      push('photo_url', ph);
    }
    if (has('ot_eligible')) push('ot_eligible', !!b.ot_eligible);
    if (has('sss_enrolled')) push('sss_enrolled', !!b.sss_enrolled);

    if (sets.length === 0) return res.status(400).json({ error: 'no fields to update' });

    vals.push(req.params.id);
    const result = await query(
      `UPDATE persons SET ${sets.join(', ')}
        WHERE id = $${vals.length}
        RETURNING id, full_name, department, position, employment_type, status, hired_on, last_day, qr_token, pay_rate, photo_url, sss_ee, philhealth_ee, pagibig_ee, ot_eligible, withholding, sss_enrolled, created_at`,
      vals
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Person not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reissue the QR token (e.g. a lost/reprinted card). Invalidates the previous token.
app.post('/api/persons/:id/reissue-qr', requireRole(['admin']), async (req, res) => {
  try {
    const result = await query(
      `UPDATE persons SET qr_token = $1 WHERE id = $2
       RETURNING id, full_name, qr_token`,
      [randomUUID(), req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Person not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Payroll — Phase 4a: editable policy settings + holidays. Admin-only. No pay is computed here;
// these just store the company-policy values and the holiday calendar for Phase 4b to read.
// ============================================================================
const isDateStr = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

// The single settings row (id = 1). Every rate/rule payroll will use lives here so policy can be
// changed without a code change.
app.get('/api/payroll/settings', requireRole(['admin']), async (req, res) => {
  try {
    const r = await query('SELECT * FROM payroll_settings WHERE id = 1');
    res.json(r.rows[0] || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/payroll/settings', requireRole(['admin']), async (req, res) => {
  const b = req.body || {};
  // Numeric policy fields — each validated as a non-negative number (blank/omitted keeps current).
  const numFields = ['paid_hours', 'lunch_hours', 'monthly_divisor', 'grace_minutes',
    'tardy_mid_deduct_minutes', 'tardy_max_start_minutes', 'tardy_max_deduct_minutes',
    'late_grace_minutes', 'late_tier1_minutes', 'late_cutoff_minutes', 'late_block_minutes', 'late_absent_buffer_minutes',
    'ot_multiplier', 'ot_grace_hours', 'sunday_multiplier', 'regular_holiday_multiplier', 'special_holiday_multiplier'];
  const v = {};
  for (const f of numFields) {
    const n = normalizePayRate(b[f]);
    if (n === INVALID_PAY) return res.status(400).json({ error: `${f} must be a non-negative number` });
    v[f] = n;
  }
  const asTime = (x) => (x === undefined || x === null || x === '') ? null : (/^\d{1,2}:\d{2}$/.test(String(x)) ? String(x) : INVALID_PAY);
  const ws = asTime(b.work_start), we = asTime(b.work_end), wesat = asTime(b.work_end_sat);
  const ls = asTime(b.lunch_start), le = asTime(b.lunch_end);
  if (ws === INVALID_PAY) return res.status(400).json({ error: 'work_start must be HH:MM' });
  if (we === INVALID_PAY) return res.status(400).json({ error: 'work_end must be HH:MM' });
  if (wesat === INVALID_PAY) return res.status(400).json({ error: 'work_end_sat must be HH:MM' });
  if (ls === INVALID_PAY) return res.status(400).json({ error: 'lunch_start must be HH:MM' });
  if (le === INVALID_PAY) return res.status(400).json({ error: 'lunch_end must be HH:MM' });
  // Boolean policy: undefined -> keep (COALESCE null), else coerce.
  const snwp = b.special_holiday_not_worked_paid === undefined ? null : (b.special_holiday_not_worked_paid === true || b.special_holiday_not_worked_paid === 'true');
  try {
    const r = await query(
      `UPDATE payroll_settings SET
         work_start = COALESCE($1, work_start),
         work_end = COALESCE($2, work_end),
         paid_hours = COALESCE($3, paid_hours),
         lunch_hours = COALESCE($4, lunch_hours),
         monthly_divisor = COALESCE($5, monthly_divisor),
         grace_minutes = COALESCE($6, grace_minutes),
         tardy_mid_deduct_minutes = COALESCE($7, tardy_mid_deduct_minutes),
         tardy_max_start_minutes = COALESCE($8, tardy_max_start_minutes),
         tardy_max_deduct_minutes = COALESCE($9, tardy_max_deduct_minutes),
         ot_multiplier = COALESCE($10, ot_multiplier),
         sunday_multiplier = COALESCE($11, sunday_multiplier),
         regular_holiday_multiplier = COALESCE($12, regular_holiday_multiplier),
         special_holiday_multiplier = COALESCE($13, special_holiday_multiplier),
         special_holiday_not_worked_paid = COALESCE($14, special_holiday_not_worked_paid),
         work_end_sat = COALESCE($15, work_end_sat),
         ot_grace_hours = COALESCE($16, ot_grace_hours),
         late_grace_minutes = COALESCE($17, late_grace_minutes),
         late_tier1_minutes = COALESCE($18, late_tier1_minutes),
         late_cutoff_minutes = COALESCE($19, late_cutoff_minutes),
         late_block_minutes = COALESCE($20, late_block_minutes),
         late_absent_buffer_minutes = COALESCE($21, late_absent_buffer_minutes),
         lunch_start = COALESCE($22, lunch_start),
         lunch_end = COALESCE($23, lunch_end),
         updated_at = NOW()
       WHERE id = 1 RETURNING *`,
      [ws, we, v.paid_hours, v.lunch_hours, v.monthly_divisor, v.grace_minutes,
       v.tardy_mid_deduct_minutes, v.tardy_max_start_minutes, v.tardy_max_deduct_minutes,
       v.ot_multiplier, v.sunday_multiplier, v.regular_holiday_multiplier, v.special_holiday_multiplier, snwp, wesat, v.ot_grace_hours,
       v.late_grace_minutes, v.late_tier1_minutes, v.late_cutoff_minutes, v.late_block_minutes, v.late_absent_buffer_minutes, ls, le]
    );
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Holidays calendar — add/edit/delete regular or special dates (including off-calendar ones).
app.get('/api/holidays', requireRole(['admin']), async (req, res) => {
  try {
    const r = await query(
      `SELECT id, to_char(holiday_date,'YYYY-MM-DD') AS holiday_date, name, type, created_at
         FROM holidays ORDER BY holiday_date DESC`);
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/holidays', requireRole(['admin']), async (req, res) => {
  const { holiday_date, name, type } = req.body || {};
  if (!isDateStr(holiday_date)) return res.status(400).json({ error: 'holiday_date must be YYYY-MM-DD' });
  const t = type === 'special' ? 'special' : 'regular';
  try {
    const r = await query(
      `INSERT INTO holidays (holiday_date, name, type) VALUES ($1,$2,$3)
       ON CONFLICT (holiday_date) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type
       RETURNING id, to_char(holiday_date,'YYYY-MM-DD') AS holiday_date, name, type, created_at`,
      [holiday_date, name || null, t]);
    res.status(201).json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/holidays/:id', requireRole(['admin']), async (req, res) => {
  const { holiday_date, name, type } = req.body || {};
  if (holiday_date !== undefined && !isDateStr(holiday_date)) return res.status(400).json({ error: 'holiday_date must be YYYY-MM-DD' });
  const t = type === undefined ? null : (type === 'special' ? 'special' : 'regular');
  try {
    const r = await query(
      `UPDATE holidays SET
         holiday_date = COALESCE($1, holiday_date),
         name = COALESCE($2, name),
         type = COALESCE($3, type)
       WHERE id = $4
       RETURNING id, to_char(holiday_date,'YYYY-MM-DD') AS holiday_date, name, type, created_at`,
      [holiday_date ?? null, name ?? null, t, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Holiday not found' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/holidays/:id', requireRole(['admin']), async (req, res) => {
  try {
    const r = await query('DELETE FROM holidays WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ============================================================================
// Payroll — Phase 4b: computation engine. Computes ONE line per active person for a LOCKED pay
// period, reading every rate/rule from payroll_settings + the roster (nothing hardcoded), and the
// hours from the (locked) attendance_days. It never modifies punches, attendance, roster, or
// settings — it only READS them and writes payroll_lines. Idempotent (upsert). NO payslip
// printing here (4c). The full per-day breakdown is stored so the numbers can be verified.
//
// Model (documented so it can be checked against a real payslip):
//   • Scheduled working day = Mon–Sat AND not a holiday. Sundays and holidays are not scheduled.
//   • Base — daily: pay_rate × (scheduled working days with a valid IN "present").
//            monthly: (monthly ÷ 2) − dailyEquiv × absent_days, where absent = scheduled day, no IN.
//   • Late/undertime/OT apply ONLY on scheduled working days (Sunday/holiday pay is a full-day
//     premium bucket, so those days are not also counted in base — no double counting).
//   • Late ladder from settings: ≤grace→0, <max_start→mid_deduct, ≥max_start→max_deduct (counted
//     minutes). Undertime is proportional (17:00 − OUT). OT = (OUT − 17:00) decimal hours, only if
//     that day's ot_approved toggle is on (the permanent person.ot_eligible flag is no longer read).
//   • Sunday worked → netHours × hourly × sunday_mult. Holiday worked → netHours × hourly ×
//     (regular/special mult). Holiday NOT worked but eligible (present the prior working day) →
//     one day's pay (daily only; a monthly salary already covers it).
//   • netHours = worked span − lunch_hours (floored at 0).
// ============================================================================
const hhmmToMin = (s) => { const [h, m] = String(s || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const minToHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(((m % 60) + 60) % 60).padStart(2, '0')}`;
// THE shared round-UP rule (:15 / :30 / :00 each hour, NO :45 mark). min = minute-of-day.
//   X:01–X:15 → X:15 · X:16–X:30 → X:30 · X:31–(next hour):00 → next hour :00 (so :45 is skipped —
//   e.g. 9:40 → 10:00, 11:40 → 12:00). Landing EXACTLY on :15 / :30 / :00 stays.
// Used by BOTH the late rule (rounds the clock-in) and the mid-day break dock (rounds the return).
const roundUpToQuarterMark = (min) => {
  const hh = Math.floor(min / 60), mm = min % 60;
  if (mm === 0 || mm === 15 || mm === 30) return min; // exactly on a mark stays
  if (mm < 15) return hh * 60 + 15;
  if (mm < 30) return hh * 60 + 30;
  return (hh + 1) * 60; // :31–:59 → next hour :00 (no :45 mark)
};
// Late rule v2: counted late minutes. inMin = clock-in minute-of-day; startMin = shift start.
// Within `grace` → 0. Up to the first mark (start+tier1) → tier1. Up to the cutoff mark
// (start+cutoff) → cutoff. PAST the cutoff → round the clock-in UP with the shared rule above and
// late = roundedIn − start, NO cap. Deduction = this × per-minute rate.
const countedLateMinutes = (inMin, startMin, grace, tier1, cutoff) => {
  const rawLate = Math.max(0, inMin - startMin);
  if (rawLate <= grace) return 0;
  if (rawLate <= tier1) return tier1;
  if (rawLate <= cutoff) return cutoff;
  return roundUpToQuarterMark(inMin) - startMin;
};
// A "grace USE": the day's final IN landed INSIDE the forgiven window — 1..grace minutes late (08:01
// to 08:10 on the defaults). The person WAS late, the late rule charges nothing, and one of their
// three monthly allowances is spent.
//
// Deliberately computed from the same `inMin - startMin` that countedLateMinutes uses above, so the
// two can never drift: everything this returns true for is exactly what that function forgives to 0.
// Arriving early or exactly on time is 0 late and is NOT a use. Callers must pass the SAME rounded
// minute-of-day the late calc uses (Math.round, see computePayroll) so that a 08:10:31 scan reads as
// 08:11 here exactly as it does there — late, not a grace use.
//
// PURELY INFORMATIONAL. Nothing in the payroll compute calls this and no deduction is derived from
// it; it exists only to drive the station notice and the admin attention card.
const isGraceUse = (inMin, startMin, grace) => {
  if (inMin === null || inMin === undefined) return false;
  const rawLate = inMin - startMin;
  return rawLate >= 1 && rawLate <= grace;
};
// How many grace uses a calendar month allows before the station starts saying something. Past this
// the notice fires on EVERY further grace use (4th, 5th, 6th…), never just once.
const GRACE_USES_ALLOWED = 3;
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'][(n % 100 - n % 10 !== 10) ? Math.min(n % 10, 4) % 4 : 0];
  return `${n}${s || 'th'}`;
};
// payroll_settings for the scan hot path. The station scans all day and the policy row changes maybe
// twice a year, so a 60s TTL keeps the common path to zero extra round-trips while a settings edit
// still takes effect within a minute.
let graceSettingsCache = { at: 0, val: null };
const graceSettings = async () => {
  if (graceSettingsCache.val && Date.now() - graceSettingsCache.at < 60000) return graceSettingsCache.val;
  const r = (await query(`SELECT work_start, late_grace_minutes FROM payroll_settings WHERE id = 1`)).rows[0] || {};
  const val = { startMin: hhmmToMin(r.work_start || '08:00'), grace: Number(r.late_grace_minutes ?? 10) };
  graceSettingsCache = { at: Date.now(), val };
  return val;
};
// THE authoritative grace-use count for one person in one CALENDAR month (YYYY-MM), returned as the
// list of dates. DERIVED, never stored: it reads attendance_days.first_in, which is the very column
// an admin edit writes and the late calc reads — so correcting a day to 08:00 makes a use vanish and
// correcting one into 08:01-08:10 makes one appear, with nothing to re-sync.
//
// Excluded by policy: Sundays and holidays (the late rule does not apply there at all), late_excused
// days (an authorised late start is already forgiven — charging an allowance for a day you excused
// would contradict it), and days with no IN.
//
// excludeDate drops one date from the tally, which the scan path needs: at scan time today has no
// attendance_days row yet (rebuild creates it later), so today is counted from the live punch instead.
const graceUsesInMonth = async (personId, ym, excludeDate = null) => {
  const rows = (await query(
    `SELECT to_char(ad.work_date,'YYYY-MM-DD') AS d,
            EXTRACT(EPOCH FROM ((ad.first_in AT TIME ZONE 'Asia/Manila')::time)) / 60 AS in_min
       FROM attendance_days ad
      WHERE ad.person_id = $1
        AND to_char(ad.work_date,'YYYY-MM') = $2
        AND ad.first_in IS NOT NULL
        AND COALESCE(ad.late_excused, false) = false
        AND EXTRACT(DOW FROM ad.work_date) <> 0
        AND NOT EXISTS (SELECT 1 FROM holidays h WHERE h.holiday_date = ad.work_date)
      ORDER BY ad.work_date`,
    [personId, ym])).rows;
  const { startMin, grace } = await graceSettings();
  return rows
    .filter(r => r.d !== excludeDate && isGraceUse(Math.round(Number(r.in_min)), startMin, grace))
    .map(r => r.d);
};
// Build the station's grace-allowance notice for a punch just written, or null. Gated hard, in order:
//   • an IN (an OUT is never a late arrival)
//   • the day's FIRST tap — a return from a mid-day break must not re-announce
//   • a SCHEDULED working day: not a Sunday, not a holiday (the scan endpoint itself has no such
//     check, and deliberately still records those punches — Sunday and holiday work is paid at a
//     premium, so refusing the scan would silently destroy that pay)
//   • the punch itself inside the grace band
//   • the allowance already spent
// ADVISORY, not a ledger entry: this judges the RAW punch, while the authoritative count follows
// later admin edits. Worded as an observation for that reason, and there is no pay consequence
// either way — a wrong notice costs one conversation, nothing more.
const maybeGraceNotice = async ({ person, punch, firstTapOfDay }) => {
  if (punch.punch_type !== 'in' || !firstTapOfDay) return null;
  const when = (await query(
    `SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Manila','YYYY-MM-DD') AS d,
            to_char($1::timestamptz AT TIME ZONE 'Asia/Manila','YYYY-MM')    AS ym,
            EXTRACT(DOW FROM ($1::timestamptz AT TIME ZONE 'Asia/Manila'))   AS dow,
            EXTRACT(EPOCH FROM (($1::timestamptz AT TIME ZONE 'Asia/Manila')::time)) / 60 AS in_min,
            EXISTS (SELECT 1 FROM holidays h
                     WHERE h.holiday_date = ($1::timestamptz AT TIME ZONE 'Asia/Manila')::date) AS holiday`,
    [punch.punched_at])).rows[0];
  if (Number(when.dow) === 0 || when.holiday) return null;
  const { startMin, grace } = await graceSettings();
  if (!isGraceUse(Math.round(Number(when.in_min)), startMin, grace)) return null;
  const uses = (await graceUsesInMonth(person.id, when.ym, when.d)).length + 1;
  if (uses <= GRACE_USES_ALLOWED) return null;
  // Log what was announced, so a later mismatch against the derived count is explainable.
  await query(
    `INSERT INTO attendance_grace_notices (person_id, work_date, punched_at, uses_at_scan)
     VALUES ($1, $2, $3, $4)`,
    [person.id, when.d, punch.punched_at, uses]
  );
  return {
    kind: 'grace_limit', uses, limit: GRACE_USES_ALLOWED,
    message: `That's your ${ordinal(uses)} late arrival this month (allowance is ${GRACE_USES_ALLOWED}). `
      + 'No deduction — please see admin to explain.',
  };
};
// Unpaid personal-business break: docked minutes for ONE break gap [outMin → returnMin], applying
// the shared round-UP to the RETURN and carving out the free lunch window (lunch is never docked and
// never rounded). All minute-of-day. A break that runs INTO lunch docks only up to lunchStart; a
// return after lunch docks its afternoon portion from lunchEnd with the shared rounding.
const breakDockMinutes = (outMin, returnMin, lunchStart, lunchEnd) => {
  if (returnMin <= outMin) return 0;
  if (returnMin <= lunchStart) return Math.max(0, roundUpToQuarterMark(returnMin) - outMin);
  if (returnMin <= lunchEnd) return Math.max(0, lunchStart - outMin); // back during lunch → up to 12:00 only
  const morning = outMin < lunchStart ? (lunchStart - outMin) : 0;
  const afternoonStart = Math.max(outMin, lunchEnd);
  const afternoon = Math.max(0, roundUpToQuarterMark(returnMin) - afternoonStart);
  return morning + afternoon;
};
// Sum the docked break minutes for a day from its ordered punches. A break is any middle OUT→IN
// pair (the first IN opens the day, the last OUT closes it — neither is a break). Multiple breaks
// sum. punches: [{ type: 'in'|'out', min }] sorted ascending by time.
const dayBreakMinutes = (punches, lunchStart, lunchEnd) => {
  let total = 0;
  for (let i = 0; i + 1 < punches.length; i++) {
    if (punches[i].type === 'out' && punches[i + 1].type === 'in') {
      total += breakDockMinutes(punches[i].min, punches[i + 1].min, lunchStart, lunchEnd);
    }
  }
  return total;
};
const round2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const round4 = (x) => Math.round((Number(x) || 0) * 10000) / 10000;
const addDaysYMD = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d + n)); return dt.toISOString().slice(0, 10); };
const dowYMD = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }; // 0=Sun
const dateListYMD = (start, end) => { const out = []; let c = start; while (c <= end) { out.push(c); c = addDaysYMD(c, 1); } return out; };
// Classifies a SCHEDULED day (non-holiday, non-Sunday — computePayroll checks those separately and
// never calls this for them) into the same four buckets that drive days_present/half_days/absent_days:
//   'absent_too_late' — clocked in, but after the latest valid IN for the day → whole day absent (₱0).
//   'no_out_half'      — clocked in on time, but no OUT → half day.
//   'work'             — clocked in on time, has an OUT → a full present day.
//   'absent'           — no IN at all, while employed.
//   'not_employed'     — no IN, and outside the [hired_on, last_day] window (not an absence).
// This is the SINGLE source of truth for that decision, used by computePayroll below AND by the
// `classification` block GET /api/attendance/periods/:id/sheet adds to its response, which lets the
// Attendance/Timesheet screen show the same Present/Half/Absent counts the payslip will show —
// instead of a raw "row exists" tally that silently disagrees with it (e.g. it doesn't discount a
// no_out day to a half, doesn't count a no-punch day as an absence, and counts a worked Sunday/
// holiday as a plain day when payroll pays and tracks those separately, outside these three buckets).
// Pure function — no side effects, no money math; computePayroll still owns every peso calculation.
const classifyScheduledDay = ({ hasIN, inMin, outMin, latestInMin, employed }) => {
  if (hasIN && inMin > latestInMin) return 'absent_too_late';
  if (hasIN) return outMin === null ? 'no_out_half' : 'work';
  return employed ? 'absent' : 'not_employed';
};

// ---- Calendar helpers for the cutoff/payday DATE SUGGESTER (create-period UI only) ----
// A "workday" = NOT Sunday (rest day) AND NOT a holiday (from the holidays table). holidaySet is a
// Set of 'YYYY-MM-DD'. These mirror the isScheduled/priorWorkingDate logic used inside computePayroll,
// hoisted to module scope so both the compute and the suggester share one definition.
const lastDayOfMonthYMD = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // m is 1-based
const isWorkdayYMD = (ymd, holidaySet) => dowYMD(ymd) !== 0 && !holidaySet.has(ymd);
const backToWorkdayYMD = (ymd, holidaySet) => { let c = ymd; for (let i = 0; i < 31; i++) { if (isWorkdayYMD(c, holidaySet)) return c; c = addDaysYMD(c, -1); } return ymd; }; // shift earlier, inclusive
const priorWorkdayYMD = (ymd, holidaySet) => { let c = ymd; for (let i = 0; i < 31; i++) { c = addDaysYMD(c, -1); if (isWorkdayYMD(c, holidaySet)) return c; } return ymd; }; // the workday strictly before

// Suggest the next semi-monthly period starting the day AFTER `lastEnd`, using Kimoel's scheme:
//  • 1st cutoff → target payday = the 15th; 2nd cutoff → target payday = the month's LAST day.
//  • If the target payday is not a workday (Sunday/holiday) it shifts BACK to the nearest workday.
//  • The cutoff END is the workday immediately before the (shifted) payday — the treasurer buffer.
//  • Start = the day after the previous period's end (no gaps).
// The half is read from the start's day-of-month, which is robust to a few days of weekend/holiday
// drift at the boundary: mid-month (11–24) → 2nd cutoff of that month; early (≤10) → 1st cutoff of
// that month; late (≥25) → 1st cutoff of the NEXT month. SUGGESTION ONLY — this creates nothing.
function suggestPeriodAfter(lastEnd, holidaySet) {
  const start = addDaysYMD(lastEnd, 1);
  const [sy, sm, sd] = start.split('-').map(Number);
  let target, firstCutoff, month;
  if (sd >= 11 && sd <= 24) {                        // mid-month → 2nd cutoff (payday = end of THIS month)
    target = lastDayOfMonthYMD(sy, sm); firstCutoff = false; month = start.slice(0, 7);
  } else if (sd <= 10) {                             // early → 1st cutoff (payday = the 15th of THIS month)
    target = `${start.slice(0, 7)}-15`; firstCutoff = true; month = start.slice(0, 7);
  } else {                                           // late (≥25) → 1st cutoff of the NEXT month
    const ny = sm === 12 ? sy + 1 : sy, nm = sm === 12 ? 1 : sm + 1;
    const ym = `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}`;
    target = `${ym}-15`; firstCutoff = true; month = ym;
  }
  const payday = backToWorkdayYMD(target, holidaySet);
  const end = priorWorkdayYMD(payday, holidaySet);
  return { start, end, payday, payday_target: target, cutoff_half: firstCutoff ? 'first' : 'second', cutoff_month: month };
}

// ---- Semi-monthly cutoff classification (PhilHealth + Pag-IBIG deduct on the month's FIRST cutoff) ----
// Which calendar months' first half (days 1–14) a period's date range covers. A semi-monthly period
// spans at most two calendar months, so checking the start month and the end month is sufficient.
// Returns e.g. ['2026-09'] for Aug 29 → Sep 14 (it includes Sep 1–14, but only Aug 29–31 of August).
function monthsFirstHalfCovered(start, end) {
  const out = [];
  for (const ym of new Set([start.slice(0, 7), end.slice(0, 7)])) {
    // period [start,end] intersects [ym-01 .. ym-14] ?
    if (start <= `${ym}-14` && end >= `${ym}-01`) out.push(ym);
  }
  return out;
}
// A period is the FIRST cutoff for a month M when it covers M's days 1–14 AND it is the EARLIEST such
// period (by start_date, then id) — so PhilHealth + Pag-IBIG come out exactly once per calendar month,
// automatically, with no manual toggle. Every other period is a second cutoff (SSS only). `allPeriods`
// is [{id, start_date, end_date}] for all pay periods. Returns { firstCutoff: bool, month: 'YYYY-MM'|null }.
function classifyFirstCutoff(period, allPeriods) {
  for (const M of monthsFirstHalfCovered(period.start_date, period.end_date)) {
    const claimants = allPeriods
      .filter(p => monthsFirstHalfCovered(p.start_date, p.end_date).includes(M))
      .sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : Number(a.id) - Number(b.id)));
    if (claimants.length && String(claimants[0].id) === String(period.id)) return { firstCutoff: true, month: M };
  }
  return { firstCutoff: false, month: null };
}

async function computePayroll(periodId) {
  const pr = await query(
    `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status, payroll_finalized
       FROM pay_periods WHERE id = $1`, [periodId]);
  const period = pr.rows[0];
  if (!period) return { error: 'not_found' };
  if (period.status !== 'locked') return { error: 'not_locked' };
  // L5: a finalized period is frozen — recompute would overwrite reviewed/approved lines. Admin must
  // un-finalize first (an explicit, logged decision) before recomputing.
  if (period.payroll_finalized === true) return { error: 'finalized' };
  const start = period.start_date, end = period.end_date;
  // Cutoff half — AUTOMATIC, no manual input. This period is the FIRST cutoff of its calendar month if
  // it is the earliest period covering that month's days 1–14 (see classifyFirstCutoff). PhilHealth &
  // Pag-IBIG deduct on the first cutoff only (once per month); the second cutoff zeroes them. SSS
  // deducts in both. Handles the new scheme where the first cutoff starts late in the prior month
  // (e.g. Aug 29 → Sep 14 = SEPTEMBER's first cutoff), while old 1–15 periods still classify as first.
  const allPeriods = (await query(`SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date FROM pay_periods`)).rows;
  const cutoff = classifyFirstCutoff({ id: period.id, start_date: start, end_date: end }, allPeriods);
  const firstCutoff = cutoff.firstCutoff;

  // Missing-punch handling (was the H2 "refuse to compute" block): compute now always proceeds.
  //   • Missing OUT (IN but no OUT, status no_out): paid as a HALF day (see the scheduled-day
  //     branch below) — half the daily basis, minus that day's late deduction if late; no
  //     undertime/OT/premium; not counted as a full present day. The day stays flagged on the
  //     sheet, so admin can still set the real OUT time (which then computes as a normal full day).
  //   • Missing IN (OUT but no IN, status incomplete): no proof of arrival, so it counts as an
  //     absent day (₱0) and stays flagged for admin to correct — handled like any absence, not paid.
  const s = (await query('SELECT * FROM payroll_settings WHERE id = 1')).rows[0];
  if (!s) return { error: 'no_settings' };
  const paidHours = Number(s.paid_hours), lunch = Number(s.lunch_hours), divisor = Number(s.monthly_divisor);
  // Late rule v2 (see payroll_settings + countedLateMinutes). The old tardy_* columns are NO LONGER
  // read. Deduction = counted late minutes × per-minute rate, no cap. Past the cutoff the clock-in is
  // rounded UP with the shared :15/:30/:00 rule (late_block_minutes is legacy/unused — the rounding is
  // fixed to the shared marks, no longer an even block).
  const lateGrace = Number(s.late_grace_minutes ?? 10), lateTier1 = Number(s.late_tier1_minutes ?? 30),
    lateCutoff = Number(s.late_cutoff_minutes ?? 60);
  // Clock-in later than (that day's shift end − this buffer) → the whole day is ABSENT (₱0), no half day.
  const lateAbsentBuffer = Number(s.late_absent_buffer_minutes ?? 60);
  // Unpaid personal-business break minutes are PRECOMPUTED per day by rebuildAttendanceDays (shared
  // :15/:30/:00 rounding + free lunch) and read from attendance_days.break_minutes below; here the
  // compute only turns them into pesos at the person's per-minute rate and folds them into deductions.
  const otMult = Number(s.ot_multiplier), sunMult = Number(s.sunday_multiplier), regMult = Number(s.regular_holiday_multiplier), spcMult = Number(s.special_holiday_multiplier);
  // LATE OT buffer in minutes (default 1h). Late OT only starts once outMin ≥ shift end + this.
  // Early OT deliberately has NO buffer — it is the real time from actual IN to shift start.
  const otGraceHours = Number(s.ot_grace_hours ?? 1), otGraceMin = otGraceHours * 60;
  const specialNotWorkedPaid = s.special_holiday_not_worked_paid === true;
  // Saturday ends earlier (default 16:00) than Mon–Fri (17:00). Start (08:00) and late measurement
  // are unchanged; only the scheduled END differs, which drives undertime and OT on Saturdays.
  const startMin = hhmmToMin(s.work_start), endMin = hhmmToMin(s.work_end);
  const satEndMin = hhmmToMin(s.work_end_sat || s.work_end);

  const holidayMap = {};
  (await query(`SELECT to_char(holiday_date,'YYYY-MM-DD') AS d, type FROM holidays`)).rows.forEach(h => { holidayMap[h.d] = h.type; });

  // H1: include everyone employed for ANY part of the period — the date window decides, NOT status.
  // A worker marked 'resigned' with a last_day inside the period must still be paid for the days they
  // were present, so we deliberately drop the hard status='active' filter (which used to cancel out
  // the last_day clause and silently omit their final pay). Someone whose last_day is before the
  // period start, or whose hire is after the period end, is excluded by the date window.
  const persons = (await query(
    `SELECT id, full_name, employment_type, pay_rate, sss_ee, philhealth_ee, pagibig_ee, withholding, ot_eligible, sss_enrolled,
            to_char(hired_on,'YYYY-MM-DD') AS hired_on, to_char(last_day,'YYYY-MM-DD') AS last_day
       FROM persons
      WHERE (last_day IS NULL OR last_day >= $1) AND (hired_on IS NULL OR hired_on <= $2)
      ORDER BY full_name ASC`, [start, end])).rows;

  // ADJUSTMENT LINES (see the PAYROLL ADJUSTMENT LINES block): one-off earnings / deductions kept in their
  // own table so this recompute can never lose them. A person with an adjustment but no employment in
  // the period (a resigned employee's final 13th month) still gets a line: they are added here, flagged
  // adjOnly, and paid ONLY the adjustment - no base pay, no attendance, no statutory deductions.
  const adjMap = {};
  const adjRows = (await query(
    `SELECT id, person_id, kind, label, amount FROM payroll_adjustments WHERE period_id = $1 AND voided_at IS NULL ORDER BY id`, [periodId])).rows;
  for (const a of adjRows) {
    const e = adjMap[a.person_id] || (adjMap[a.person_id] = { earnings: [], deductions: [], earnC: 0, dedC: 0 });
    const item = { id: Number(a.id), label: a.label, amount: Number(a.amount) };
    const c = Math.round(Number(a.amount) * 100);
    if (a.kind === 'earning') { e.earnings.push(item); e.earnC += c; } else { e.deductions.push(item); e.dedC += c; }
  }
  const inWindow = new Set(persons.map(p => p.id));
  const extraIds = Object.keys(adjMap).map(Number).filter(id => !inWindow.has(id));
  if (extraIds.length) {
    (await query(
      `SELECT id, full_name, employment_type, pay_rate, sss_ee, philhealth_ee, pagibig_ee, withholding, ot_eligible, sss_enrolled,
              to_char(hired_on,'YYYY-MM-DD') AS hired_on, to_char(last_day,'YYYY-MM-DD') AS last_day
         FROM persons WHERE id = ANY($1::int[])`, [extraIds])).rows.forEach(p => persons.push({ ...p, adjOnly: true }));
  }

  // Attendance from 14 days before the period (to resolve the "prior working day" for holiday
  // eligibility) through the period end. Manila minute-of-day for IN/OUT precomputed in SQL.
  const attMap = {};
  (await query(
    `SELECT person_id, to_char(work_date,'YYYY-MM-DD') AS d, worked_minutes, ot_approved, early_ot_approved, late_excused, break_minutes, break_excused,
            CASE WHEN first_in IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM ((first_in AT TIME ZONE 'Asia/Manila')::time)) / 60 END AS in_min,
            CASE WHEN last_out IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM ((last_out AT TIME ZONE 'Asia/Manila')::time)) / 60 END AS out_min
       FROM attendance_days
      WHERE work_date BETWEEN ($1::date - 14) AND $2::date`, [start, end])
  ).rows.forEach(r => { (attMap[r.person_id] || (attMap[r.person_id] = {}))[r.d] = r; });

  const baleMap = {};
  (await query('SELECT person_id, amount FROM payroll_bale WHERE pay_period_id = $1', [periodId])).rows
    .forEach(b => { baleMap[b.person_id] = Number(b.amount) || 0; });

  const isHoliday = (d) => holidayMap[d]; // 'regular' | 'special' | undefined
  const isScheduled = (d) => dowYMD(d) !== 0 && !isHoliday(d);
  const priorWorkingDate = (d) => { let c = d; for (let i = 0; i < 14; i++) { c = addDaysYMD(c, -1); if (isScheduled(c)) return c; } return null; };
  const dates = dateListYMD(start, end);

  const lines = [];
  const noPayRate = [];          // L1: employed people with no pay_rate set — skipped, not paid ₱0
  const deductionExceedsPay = []; // L3: people whose deductions exceeded gross (net floored to 0)
  for (const person of persons) {
    // L1: a blank pay_rate means no rate has been set — never silently pay ₱0. Skip the person from
    // payroll_lines and surface them in the compute warnings so Admin can set a rate and recompute.
    if (!person.adjOnly && (person.pay_rate === null || person.pay_rate === undefined || person.pay_rate === '')) {
      noPayRate.push({ person_id: person.id, full_name: person.full_name });
      continue;
    }
    const type = person.employment_type === 'monthly' ? 'monthly' : 'daily';
    const rate = Number(person.pay_rate) || 0;
    const dailyBasis = type === 'monthly' ? (divisor > 0 ? rate / divisor : 0) : rate;
    // M1: only days within [hired_on, last_day] count as employed. Days before hire or after the
    // last day are neither present nor absent — a mid-period hire/resignation is not over-deducted.
    const employed = (d) => (!person.hired_on || d >= person.hired_on) && (!person.last_day || d <= person.last_day);
    const hourly = paidHours > 0 ? dailyBasis / paidHours : 0;
    const perMin = hourly / 60;
    const pAtt = person.adjOnly ? {} : (attMap[person.id] || {});

    let daysPresent = 0, halfDays = 0, absentDays = 0, otHours = 0, sundayPay = 0, holidayPay = 0;
    let earlyOtHours = 0, lateOtHours = 0; // the two OT buckets that sum into otHours
    let lateMin = 0, countedLate = 0, undertimeMin = 0, breakMin = 0;
    const perDay = [];

    for (const d of dates) {
      const holType = isHoliday(d);
      const sunday = dowYMD(d) === 0;
      const row = pAtt[d];
      const inMin = row && row.in_min !== null && row.in_min !== undefined ? Math.round(Number(row.in_min)) : null;
      const outMin = row && row.out_min !== null && row.out_min !== undefined ? Math.round(Number(row.out_min)) : null;
      const hasIN = inMin !== null;
      const netHours = Math.max(0, (row && row.worked_minutes != null ? Number(row.worked_minutes) : 0) / 60 - lunch);
      const day = { date: d, dow: dowYMD(d), sunday, holiday: holType || null, present: hasIN, in_min: inMin, out_min: outMin };

      if (holType) {
        if (hasIN) {
          const mult = holType === 'special' ? spcMult : regMult;
          const amt = netHours * hourly * mult;
          holidayPay += amt;
          Object.assign(day, { kind: 'holiday_worked', net_hours: round2(netHours), mult, amount: round2(amt) });
        } else {
          const pw = priorWorkingDate(d);
          const eligible = pw ? !!(pAtt[pw] && pAtt[pw].in_min != null) : false;
          // Regular not-worked holiday always pays 1 day (eligible). Special not-worked pays only
          // when the company opts in via special_holiday_not_worked_paid; default is no-work-no-pay.
          const paysWhenOff = holType === 'special' ? specialNotWorkedPaid : true;
          let amt = 0;
          if (eligible && type === 'daily' && paysWhenOff) { amt = dailyBasis; holidayPay += amt; }
          Object.assign(day, { kind: 'holiday_not_worked', eligible, prior_working_day: pw, amount: round2(amt) });
          if (type === 'monthly') day.note = 'holiday covered by monthly salary';
          else if (holType === 'special' && !specialNotWorkedPaid) day.note = 'special holiday — no work, no pay';
        }
      } else if (sunday) {
        if (hasIN) {
          const amt = netHours * hourly * sunMult;
          sundayPay += amt;
          Object.assign(day, { kind: 'sunday_worked', net_hours: round2(netHours), mult: sunMult, amount: round2(amt) });
        } else { day.kind = 'sunday_off'; }
      } else {
        // scheduled working day (Mon–Sat, non-holiday). Saturday ends earlier, so undertime and OT
        // are measured from the Saturday end; late is always from the 08:00 start. A present
        // Saturday is still a FULL day at the full daily rate — only the end time is shorter.
        const dayEndMin = dowYMD(d) === 6 ? satEndMin : endMin;
        // Latest valid clock-in for the day: shift end − buffer (weekday 16:00, Saturday 15:00 by
        // default). A clock-in strictly LATER than this is too late to count as a working day.
        const latestInMin = dayEndMin - lateAbsentBuffer;
        // The present/half/absent DECISION is delegated to the shared classifier (see its definition
        // above) so this can never quietly drift from what the Attendance screen shows. Everything
        // below this line is unchanged money math, now branching on that decision instead of
        // re-deriving it.
        const kind = classifyScheduledDay({ hasIN, inMin, outMin, latestInMin, employed: employed(d) });
        if (kind === 'absent_too_late') {
          // Too late → the whole day is ABSENT (₱0): no half day, no late/undertime/OT. Counts as an
          // absence (a monthly salary is docked a day like any absence; a daily earns nothing for it).
          absentDays++;
          Object.assign(day, { kind: 'absent_too_late', in_min: inMin, late_min: Math.max(0, inMin - startMin),
            note: `clocked in after ${minToHHMM(latestInMin)} (${lateAbsentBuffer}m before ${minToHHMM(dayEndMin)}) — too late, absent (₱0)` });
        } else if (kind === 'no_out_half' || kind === 'work') {
          const rawLate = Math.max(0, inMin - startMin);
          const counted = countedLateMinutes(inMin, startMin, lateGrace, lateTier1, lateCutoff);
          // An AUTHORIZED late start (admin "Excuse Late" toggle) waives the late PENALTY for the day:
          // the raw late stays on the record (real IN kept) but the counted late that drives the
          // deduction becomes 0, so the day still pays the full daily rate. This is a forgiveness, not
          // a pro-rate — undertime, OT and break are all untouched; ONLY the late penalty is waived.
          const excused = !!(row && row.late_excused);
          const countedForDed = excused ? 0 : counted;
          // Late applies to both full and half days — flows into the late-deduction bucket (0 if excused).
          lateMin += rawLate; countedLate += countedForDed;
          if (kind === 'no_out_half') {
            // Missing OUT (no_out): HALF day. Contributes half the daily basis to base (via the
            // half-day count below), and the day's late is already in countedLate — so the net for
            // the day is (dailyBasis/2 − lateDeduction). NO undertime (no OUT to measure) and NO OT.
            // Not counted as a full present day, so there is no double-pay. Day stays flagged on the
            // sheet; if admin sets the real OUT time it recomputes as a normal full day.
            halfDays++;
            Object.assign(day, { kind: 'no_out_half', late_min: rawLate, counted_late_min: countedForDed, late_excused: excused, excused_late_min: excused ? counted : 0, undertime_min: 0, ot_hours: 0, half_basis: round2(dailyBasis / 2), amount: round2(dailyBasis / 2), note: excused ? 'no OUT — paid half day (late excused)' : 'no OUT — paid half day' });
          } else {
            daysPresent++;
            const ut = outMin < dayEndMin ? (dayEndMin - outMin) : 0;
            undertimeMin += ut;
            // Unpaid personal-business break minutes for the day (precomputed at rebuild from the
            // middle OUT→IN taps; a normal 2-tap day is 0). Docked via the deduction bucket below.
            const brkRecorded = row && row.break_minutes != null ? Math.max(0, Math.round(Number(row.break_minutes))) : 0;
            // "Excuse Break" (admin, per day) waives the DEDUCTION only -- the recorded break stays on
            // the day. Like Excuse Late it is a forgiveness: undertime, OT and the rest are untouched.
            const brkExcused = !!(row && row.break_excused) && brkRecorded > 0;
            const brk = brkExcused ? 0 : brkRecorded;
            breakMin += brk;
            // LATE OT (after shift): only past the buffer — must stay ≥ shift end + ot_grace_hours,
            // then ALL time past shift end counts (not just past the buffer). Gated SOLELY by that
            // day's ot_approved toggle (the permanent person.ot_eligible flag is no longer read — OT
            // is decided fresh per day, so a forgotten roster flag can't leak OT and can't zero out a
            // legitimately approved day).
            const lateOt = (row.ot_approved && outMin >= dayEndMin + otGraceMin)
              ? (outMin - dayEndMin) / 60 : 0;
            // EARLY OT (before shift): NO buffer — the real time from actual IN to shift start, but
            // ONLY when early_ot_approved un-clamps it. Un-approved early-in stays clamped (0 pay);
            // late is already Math.max(0, inMin−startMin), so an early IN never creates negative late.
            // Also gated SOLELY by the per-day early_ot_approved toggle.
            const earlyOt = (row.early_ot_approved && inMin < startMin)
              ? (startMin - inMin) / 60 : 0;
            const oth = earlyOt + lateOt; // both ×1.25 (same rate); tracked separately below
            earlyOtHours += earlyOt; lateOtHours += lateOt; otHours += oth;
            Object.assign(day, { kind: 'work', late_min: rawLate, counted_late_min: countedForDed, late_excused: excused, excused_late_min: excused ? counted : 0, undertime_min: ut, break_min: brk,
              ot_hours: round2(oth), early_ot_hours: round2(earlyOt), late_ot_hours: round2(lateOt) });
            // Only an excused day carries the extra keys, so every other day's breakdown is
            // byte-for-byte what it was before this feature.
            if (brkExcused) Object.assign(day, { break_excused: true, excused_break_min: brkRecorded });
          }
        } else if (kind === 'absent') {
          absentDays++;
          day.kind = 'absent';
        } else {
          // Outside the employment window (before hire / after last day) — not an absence.
          day.kind = 'not_employed';
        }
      }
      perDay.push(day);
    }

    const otPay = otHours * hourly * otMult;
    // Base includes a half day's basis for each missing-OUT day (no full-day pay for it). The late
    // on those days is in the deduction bucket below, so the net effect is (½ basis − late) per
    // half day. Monthly: a half day likewise deducts ½ of the daily-equivalent (like half an
    // absence), and its late is deducted the same way.
    // M1: floor base at 0 — heavy absences (or a monthly with many unworked days) can never make
    // base go negative.
    const basePay = person.adjOnly ? 0 : Math.max(0, type === 'daily'
      ? rate * (daysPresent + 0.5 * halfDays)
      : (rate / 2) - (dailyBasis * absentDays) - (dailyBasis * 0.5 * halfDays));
    const lateUndertimeDed = (countedLate + undertimeMin) * perMin;
    // Unpaid personal-business breaks (docked minutes summed across the period) × per-minute rate.
    const breakDed = breakMin * perMin;
    const gross = basePay + otPay + sundayPay + holidayPay;
    // SSS-EE is AUTO-COMPUTED per period as gross × 4.5% (employee share), deducted in BOTH cutoffs —
    // but ONLY for people enrolled in SSS. A non-enrolled person (sss_enrolled = false) gets ₱0 SSS
    // every period. The fixed roster sss_ee is no longer the deduction source (column kept, unused).
    const sssEnrolled = person.sss_enrolled !== false; // default-true safety: treat null/undefined as enrolled
    const sss = sssEnrolled ? round2(gross * 0.045) : 0;
    // PhilHealth & Pag-IBIG stay fixed roster values, but are deducted in the FIRST cutoff (1–15)
    // ONLY; the second cutoff (16–end) zeroes them (they still print ₱0.00 on the payslip).
    const phic = !person.adjOnly && firstCutoff ? (Number(person.philhealth_ee) || 0) : 0;
    const pgib = !person.adjOnly && firstCutoff ? (Number(person.pagibig_ee) || 0) : 0;
    const wtax = person.adjOnly ? 0 : (Number(person.withholding) || 0);
    const bale = baleMap[person.id] || 0;
    const deductions = lateUndertimeDed + breakDed + sss + phic + pgib + wtax + bale;
    // L3: net can't go negative — if deductions (typically a large BALE) exceed gross, floor net at
    // 0 and record the shortfall so Admin knows the remainder wasn't collected and needs handling
    // (e.g. carry the unpaid BALE to the next period).
    // Adjustments come AFTER the statutory deductions above (which were worked out on attendance pay only).
    // With none, adjEarn = adjDed = 0 and this is exactly gross - deductions as it always was.
    const adj = adjMap[person.id] || null;
    const adjEarn = adj ? round2(adj.earnC / 100) : 0, adjDed = adj ? round2(adj.dedC / 100) : 0;
    const rawNet = (gross + adjEarn) - (deductions + adjDed);
    const net = Math.max(0, rawNet);
    const deductionShortfall = rawNet < 0 ? round2(-rawNet) : 0;
    if (deductionShortfall > 0) deductionExceedsPay.push({ person_id: person.id, full_name: person.full_name, shortfall: deductionShortfall });

    const breakdown = {
      reference: {
        employment_type: type, rate, daily_basis: round2(dailyBasis), hourly: round2(hourly), per_minute: round4(perMin),
        paid_hours: paidHours, lunch_hours: lunch, monthly_divisor: divisor,
        multipliers: { ot: otMult, sunday: sunMult, regular_holiday: regMult, special_holiday: spcMult },
        ot_grace_hours: otGraceHours,
        tardiness: { grace_minutes: lateGrace, tier1_minutes: lateTier1, cutoff_minutes: lateCutoff, absent_buffer_minutes: lateAbsentBuffer },
        work_start: s.work_start, work_end: s.work_end, work_end_sat: s.work_end_sat, special_holiday_not_worked_paid: specialNotWorkedPaid,
        // Statutory: SSS-EE is auto = gross × sss_rate every cutoff; PhilHealth/Pag-IBIG apply in the
        // first cutoff only (cutoff_half === 'first').
        sss_rate: 0.045, cutoff_half: firstCutoff ? 'first' : 'second', cutoff_month: cutoff.month,
      },
      totals: {
        days_present: daysPresent, half_days: halfDays, absent_days: absentDays, late_minutes: lateMin, counted_late_minutes: countedLate,
        // ot_hours is the total (early + late) that drives ot_pay; the two buckets are tracked
        // separately for the Verify screen. Same ×1.25 rate for both.
        undertime_minutes: undertimeMin, break_minutes: breakMin, ot_hours: round2(otHours), early_ot_hours: round2(earlyOtHours), late_ot_hours: round2(lateOtHours),
      },
      deductions: { late_undertime: round2(lateUndertimeDed), break: round2(breakDed), sss_ee: round2(sss), philhealth_ee: round2(phic), pagibig_ee: round2(pgib), withholding: round2(wtax), bale: round2(bale), ...(adj ? { other: round2(adjDed) } : {}), total: round2(deductions + adjDed) },
      pay: { base: round2(basePay), ot: round2(otPay), sunday: round2(sundayPay), holiday: round2(holidayPay), gross: round2(gross), ...(adj ? { other_earnings: round2(adjEarn) } : {}), net: round2(net), net_raw: round2(rawNet), deduction_shortfall: deductionShortfall },
      ...(adj ? { adjustments: { earnings: adj.earnings, deductions: adj.deductions, earnings_total: adjEarn, deductions_total: adjDed } } : {}),
      days: perDay,
    };

    lines.push({
      person_id: person.id, full_name: person.full_name, employment_type: type,
      days_present: daysPresent, absent_days: absentDays, base_pay: round2(basePay),
      ot_hours: round2(otHours), ot_pay: round2(otPay), sunday_pay: round2(sundayPay), holiday_pay: round2(holidayPay),
      late_minutes: lateMin, undertime_minutes: undertimeMin, late_undertime_deduction: round2(lateUndertimeDed),
      sss_ee: round2(sss), philhealth_ee: round2(phic), pagibig_ee: round2(pgib), withholding: round2(wtax), bale: round2(bale),
      gross: round2(gross), net: round2(net), breakdown,
    });
  }

  // Persist idempotently in one transaction.
  const client = await getClient();
  try {
    await client.query('BEGIN');
    // L1: people skipped for a missing pay_rate must not keep a stale line from a prior compute.
    if (noPayRate.length > 0) {
      await client.query(
        `DELETE FROM payroll_lines WHERE pay_period_id = $1 AND person_id = ANY($2::int[])`,
        [periodId, noPayRate.map(p => p.person_id)]
      );
    }
    for (const l of lines) {
      await client.query(
        `INSERT INTO payroll_lines (pay_period_id, person_id, employment_type, days_present, absent_days, base_pay, ot_hours, ot_pay, sunday_pay, holiday_pay, late_minutes, undertime_minutes, late_undertime_deduction, sss_ee, philhealth_ee, pagibig_ee, withholding, bale, gross, net, breakdown, computed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, NOW())
         ON CONFLICT (pay_period_id, person_id) DO UPDATE SET
           employment_type = EXCLUDED.employment_type, days_present = EXCLUDED.days_present, absent_days = EXCLUDED.absent_days,
           base_pay = EXCLUDED.base_pay, ot_hours = EXCLUDED.ot_hours, ot_pay = EXCLUDED.ot_pay, sunday_pay = EXCLUDED.sunday_pay,
           holiday_pay = EXCLUDED.holiday_pay, late_minutes = EXCLUDED.late_minutes, undertime_minutes = EXCLUDED.undertime_minutes,
           late_undertime_deduction = EXCLUDED.late_undertime_deduction, sss_ee = EXCLUDED.sss_ee, philhealth_ee = EXCLUDED.philhealth_ee,
           pagibig_ee = EXCLUDED.pagibig_ee, withholding = EXCLUDED.withholding, bale = EXCLUDED.bale, gross = EXCLUDED.gross,
           net = EXCLUDED.net, breakdown = EXCLUDED.breakdown, computed_at = NOW()`,
        [periodId, l.person_id, l.employment_type, l.days_present, l.absent_days, l.base_pay, l.ot_hours, l.ot_pay, l.sunday_pay, l.holiday_pay, l.late_minutes, l.undertime_minutes, l.late_undertime_deduction, l.sss_ee, l.philhealth_ee, l.pagibig_ee, l.withholding, l.bale, l.gross, l.net, JSON.stringify(l.breakdown)]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  } finally {
    client.release();
  }
  return { period, count: lines.length, lines, warnings: { no_pay_rate: noPayRate, deduction_exceeds_pay: deductionExceedsPay } };
}

// Compute payroll for a LOCKED period. Admin + accounting (owner included via requireRole).
// Accounting was deliberately view-only here until the owner approved handing payroll to the
// accountant end to end; they already held Lock (attendanceReviewRoles) and now hold Compute too.
// Admin KEEPS it — this widened the gate, it did not move it. Everything else about the compute is
// untouched: same computePayroll, same locked-period requirement, same finalize/409 behaviour.
// Finalize and un-finalize remain admin-only on purpose; approving a payroll is a separate decision
// from calculating one.
app.post('/api/payroll/periods/:id/compute', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    const r = await computePayroll(req.params.id);
    if (r.error === 'not_found') return res.status(404).json({ error: 'Pay period not found' });
    if (r.error === 'not_locked') return res.status(400).json({ error: 'Payroll can only be computed for a LOCKED pay period. Lock it on the Attendance Sheet first.' });
    if (r.error === 'no_settings') return res.status(400).json({ error: 'Payroll settings are missing.' });
    if (r.error === 'finalized') return res.status(409).json({ error: 'This payroll is finalized. Un-finalize it first if you really need to recompute — this protects the approved payroll from being restated by a later settings change.' });
    res.json({ ok: true, period: r.period, count: r.count, lines: r.lines, warnings: r.warnings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// L5 — Finalize a computed payroll period. Admin + accounting (owner included via requireRole).
// After this, recompute is blocked (409) until un-finalized, so a later settings change can't
// silently restate approved pay. Requires computed lines to exist (nothing to finalize otherwise).
// Accounting was granted this alongside Compute when the owner approved the accountant owning
// payroll end to end — they now hold compute + lock + finalize + un-finalize. Admin KEEPS it: the
// gate widened, it did not move. Nothing else about finalizing changed.
app.post('/api/payroll/periods/:id/finalize', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    const pr = await query('SELECT id, status, payroll_finalized FROM pay_periods WHERE id = $1', [req.params.id]);
    const period = pr.rows[0];
    if (!period) return res.status(404).json({ error: 'Pay period not found' });
    if (period.payroll_finalized) return res.status(400).json({ error: 'This payroll is already finalized.' });
    const cnt = (await query('SELECT COUNT(*)::int AS n FROM payroll_lines WHERE pay_period_id = $1', [req.params.id])).rows[0].n;
    if (cnt === 0) return res.status(400).json({ error: 'Nothing to finalize — compute payroll first.' });
    const upd = await query(
      `UPDATE pay_periods SET payroll_finalized = true, finalized_by = $1, finalized_at = NOW() WHERE id = $2
       RETURNING id, payroll_finalized, finalized_by, finalized_at`,
      [req.user.id, req.params.id]
    );
    res.json({ ok: true, period: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// L5 — Un-finalize a period so it can be recomputed. Admin + accounting. Explicit, deliberate
// re-open of an already-approved payroll; granted with Finalize above, same owner approval.
// Still a deliberate, audited act — only WHO may do it expanded.
app.post('/api/payroll/periods/:id/unfinalize', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    const upd = await query(
      `UPDATE pay_periods SET payroll_finalized = false, finalized_by = NULL, finalized_at = NULL WHERE id = $1
       RETURNING id, payroll_finalized`,
      [req.params.id]
    );
    if (!upd.rows[0]) return res.status(404).json({ error: 'Pay period not found' });
    res.json({ ok: true, period: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// View computed payroll lines for a period (full breakdown). Admin + accounting (Finance verifies).
app.get('/api/payroll/periods/:id/lines', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    const pr = await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status,
              payroll_finalized, finalized_by, finalized_at
         FROM pay_periods WHERE id = $1`, [req.params.id]);
    const period = pr.rows[0];
    if (!period) return res.status(404).json({ error: 'Pay period not found' });
    const rows = await query(
      `SELECT pl.*, p.full_name, p.department, p.position
         FROM payroll_lines pl JOIN persons p ON p.id = pl.person_id
        WHERE pl.pay_period_id = $1 ORDER BY p.full_name ASC`, [req.params.id]);
    // Staleness guard: compute() snapshots attendance into payroll_lines once and never re-reads it, so
    // an attendance edit made afterward (correcting a day, toggling OT/late-excuse, or an admin backfill
    // like a work-from-home day) silently leaves the stored lines out of date until someone remembers to
    // recompute. Compare the EARLIEST computed_at among this period's lines against the LATEST
    // attendance_days.updated_at in its date range — if attendance moved after that, flag it. This is a
    // warning only: it never blocks printing/reviewing and never recomputes anything by itself.
    // Only actionable on a period that CAN actually be recomputed — a finalized period rejects
    // recompute outright (see the L5 guard in computePayroll), so flagging one here would tell an
    // admin to do something the system won't let them do.
    const recomputable = period.status === 'locked' && period.payroll_finalized !== true;
    const staleChk = (recomputable && rows.rows.length) ? (await query(
      `SELECT (SELECT MIN(computed_at) FROM payroll_lines WHERE pay_period_id = $1) AS computed_at,
              (SELECT MAX(updated_at) FROM attendance_days WHERE work_date BETWEEN $2 AND $3) AS attendance_updated_at`,
      [req.params.id, period.start_date, period.end_date])).rows[0] : null;
    const staleAttendance = !!(staleChk && staleChk.computed_at && staleChk.attendance_updated_at
      && new Date(staleChk.attendance_updated_at) > new Date(staleChk.computed_at));
    // Same idea for adjustments: one added or voided after the lines were computed is not in them yet.
    const adjChk = (recomputable && rows.rows.length) ? (await query(
      `SELECT MAX(GREATEST(created_at, COALESCE(voided_at, created_at))) AS changed_at FROM payroll_adjustments WHERE period_id = $1`, [req.params.id])).rows[0] : null;
    const staleAdjustments = !!(adjChk && adjChk.changed_at && staleChk && staleChk.computed_at && new Date(adjChk.changed_at) > new Date(staleChk.computed_at));
    res.json({ period: { ...period, stale_attendance: staleAttendance, stale_adjustments: staleAdjustments }, lines: rows.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// PAYROLL ADJUSTMENT LINES -- one-off earnings (13th month, back pay, bonus) and deductions added to a
// person's pay for a period. They live in their OWN table so a recompute (which rewrites payroll_lines)
// can never lose them; computePayroll reads them and applies them AFTER the statutory deductions:
// SSS, PhilHealth, Pag-IBIG and withholding are still worked out on attendance pay only, and
// net = (existing net before flooring) + earnings - deductions, then the existing floor-at-0 rule.
// Void, never delete. Every add and void is written to payroll_adjustment_log in the SAME transaction
// (the way a BALE change is). Allowed on open and locked periods; a FINALIZED period refuses (409) -
// un-finalize first. Adding or voiding does not recompute anything by itself: the period shows as
// needing a recompute (stale_adjustments on GET .../lines) until someone presses Compute.
// ============================================================================
const adjCents = (v) => { const s = String(v ?? '').trim().replace(/,/g, ''); return /^\d+(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null; };
const ADJ_KINDS = ['earning', 'deduction'];

function mapAdjustment(r) {
  return {
    id: Number(r.id), periodId: Number(r.period_id), personId: Number(r.person_id), personName: r.full_name ?? null,
    kind: r.kind, label: r.label, amount: Number(r.amount).toFixed(2), reason: r.reason,
    createdBy: r.created_by ?? null, createdAt: r.created_at,
    voidedAt: r.voided_at ?? null, voidedBy: r.voided_by ?? null, voidReason: r.void_reason ?? null,
  };
}

async function periodAdjustments(periodId) {
  const rows = (await query(
    `SELECT a.*, p.full_name FROM payroll_adjustments a JOIN persons p ON p.id = a.person_id
      WHERE a.period_id = $1 ORDER BY a.voided_at IS NOT NULL, a.id`, [periodId])).rows;
  return rows.map(mapAdjustment);
}

app.get('/api/payroll/periods/:id/adjustments', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Pay period not found' });
    const pr = (await query(`SELECT id, status, payroll_finalized FROM pay_periods WHERE id = $1`, [req.params.id])).rows[0];
    if (!pr) return res.status(404).json({ error: 'Pay period not found' });
    // Everyone on the roster, resigned included: a final 13th month goes to someone who has left.
    const people = (await query(`SELECT id, full_name, to_char(last_day,'YYYY-MM-DD') AS last_day FROM persons ORDER BY full_name`)).rows
      .map((p) => ({ id: Number(p.id), fullName: p.full_name, lastDay: p.last_day }));
    res.json({ finalized: pr.payroll_finalized === true, adjustments: await periodAdjustments(req.params.id), people });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/payroll/periods/:id/adjustments', requireRole(['admin', 'accounting']), async (req, res) => {
  const client = await getClient();
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Pay period not found' });
    const b = req.body || {};
    const kind = String(b.kind ?? '').trim();
    const label = String(b.label ?? '').trim();
    const reason = String(b.reason ?? '').trim();
    const cents = adjCents(b.amount);
    const personId = /^\d+$/.test(String(b.personId ?? '')) ? Number(b.personId) : null;
    if (!ADJ_KINDS.includes(kind)) return res.status(400).json({ error: "Kind must be 'earning' or 'deduction'" });
    if (!label) return res.status(400).json({ error: 'A label is required (e.g. 13th Month Pay)' });
    if (label.length > 100) return res.status(400).json({ error: 'The label is too long (100 characters max)' });
    if (cents === null || cents <= 0) return res.status(400).json({ error: 'Amount must be more than 0, with at most 2 decimals' });
    if (cents >= 1e11) return res.status(400).json({ error: 'Amount is too large' });
    if (!reason) return res.status(400).json({ error: 'A reason is required' });
    if (reason.length > 500) return res.status(400).json({ error: 'The reason is too long (500 characters max)' });
    if (personId === null) return res.status(400).json({ error: 'Pick the employee' });
    await client.query('BEGIN');
    // The period row is locked so a finalize cannot land between this check and the insert.
    const pr = (await client.query(`SELECT id, payroll_finalized FROM pay_periods WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!pr) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Pay period not found' }); }
    if (pr.payroll_finalized === true) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This payroll is finalized. Un-finalize it before adding an adjustment.' }); }
    const person = (await client.query(`SELECT id FROM persons WHERE id = $1`, [personId])).rows[0];
    if (!person) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Employee not found' }); }
    const by = req.user?.name || null, byId = req.user?.id != null ? String(req.user.id) : null;
    const ins = (await client.query(
      `INSERT INTO payroll_adjustments (period_id, person_id, kind, label, amount, reason, created_by, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.params.id, personId, kind, label, (cents / 100).toFixed(2), reason, by, byId])).rows[0];
    await client.query(
      `INSERT INTO payroll_adjustment_log (adjustment_id, period_id, person_id, action, kind, label, amount, reason, changed_by)
       VALUES ($1,$2,$3,'add',$4,$5,$6,$7,$8)`,
      [ins.id, req.params.id, personId, kind, label, (cents / 100).toFixed(2), reason, by]);
    await client.query('COMMIT');
    res.status(201).json({ id: Number(ins.id), adjustments: await periodAdjustments(req.params.id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('payroll adjustment add error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

app.post('/api/payroll/adjustments/:id/void', requireRole(['admin', 'accounting']), async (req, res) => {
  const client = await getClient();
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Adjustment not found' });
    const reason = String(req.body?.reason ?? '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'A reason is required to void an adjustment' });
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT * FROM payroll_adjustments WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Adjustment not found' }); }
    if (cur.voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This adjustment is already voided' }); }
    const pr = (await client.query(`SELECT payroll_finalized FROM pay_periods WHERE id = $1 FOR UPDATE`, [cur.period_id])).rows[0];
    if (pr && pr.payroll_finalized === true) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This payroll is finalized. Un-finalize it before voiding an adjustment.' }); }
    const by = req.user?.name || null, byId = req.user?.id != null ? String(req.user.id) : null;
    await client.query(`UPDATE payroll_adjustments SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3 WHERE id = $4`, [by, byId, reason, req.params.id]);
    await client.query(
      `INSERT INTO payroll_adjustment_log (adjustment_id, period_id, person_id, action, kind, label, amount, reason, changed_by)
       VALUES ($1,$2,$3,'void',$4,$5,$6,$7,$8)`,
      [cur.id, cur.period_id, cur.person_id, cur.kind, cur.label, cur.amount, reason, by]);
    await client.query('COMMIT');
    res.json({ adjustments: await periodAdjustments(cur.period_id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('payroll adjustment void error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// ============================================================================
// 13TH MONTH CALCULATOR. Read-only maths on payroll that already exists, plus ONE write path: posting a
// balance into a pay period as a "13th Month Pay" earning adjustment (PAYROLL ADJUSTMENT LINES above).
// It never touches attendance, the compute rules or any stored pay line.
//
//   Basic earned in system = sum over the year's payroll lines of  base pay - late/undertime - personal-break
//                            deductions. OT, Sunday, holiday premiums and not-worked holiday pay are NOT basic.
//   Basic earned before system = an editable amount per employee per year (earnings paid outside the system).
//   13th month due = (in system + before system) / 12, to the centavo.
//   Already paid = non-voided "13th Month Pay" earning adjustments for that person and year, so it cannot be
//                  paid twice. The year of an adjustment is the one in its reason ("13th month 2026", which is
//                  what Post writes); one entered by hand without a year counts toward the year its pay period
//                  ends in.
//   Balance to pay = due - already paid. Zero or negative balances are never posted.
// A pay period counts toward the year its END date falls in. Whole centavos throughout.
// ============================================================================
const THIRTEENTH_LABEL = '13th Month Pay';
const thirteenthRoles = ['admin', 'accounting'];

async function thirteenthMonthData(year, db = { query }) {
  const yStart = `${year}-01-01`, yEnd = `${year}-12-31`;
  const periods = (await db.query(
    `SELECT p.id, to_char(p.start_date,'YYYY-MM-DD') AS start_date, to_char(p.end_date,'YYYY-MM-DD') AS end_date, p.status, p.payroll_finalized,
            (SELECT COUNT(*)::int FROM payroll_lines l WHERE l.pay_period_id = p.id) AS lines
       FROM pay_periods p WHERE p.end_date BETWEEN $1::date AND $2::date ORDER BY p.start_date, p.id`, [yStart, yEnd])).rows;
  const periodIds = periods.map((p) => p.id);
  const lines = periodIds.length ? (await db.query(
    `SELECT l.pay_period_id, l.person_id, l.base_pay, l.late_undertime_deduction,
            COALESCE((l.breakdown->'deductions'->>'break')::numeric, 0) AS break_ded
       FROM payroll_lines l WHERE l.pay_period_id = ANY($1::int[])`, [periodIds])).rows : [];
  const prior = (await db.query(`SELECT person_id, amount, notes, updated_by FROM thirteenth_month_prior WHERE year = $1`, [year])).rows;
  const paidRows = (await db.query(
    `SELECT a.person_id, a.amount, a.reason, EXTRACT(YEAR FROM pp.end_date)::int AS period_year
       FROM payroll_adjustments a JOIN pay_periods pp ON pp.id = a.period_id
      WHERE a.kind = 'earning' AND a.voided_at IS NULL AND lower(btrim(a.label)) = lower($1)`, [THIRTEENTH_LABEL])).rows;
  const persons = (await db.query(
    `SELECT id, full_name, status, pay_rate, to_char(hired_on,'YYYY-MM-DD') AS hired_on, to_char(last_day,'YYYY-MM-DD') AS last_day
       FROM persons ORDER BY full_name`)).rows;

  const cent = (v) => Math.round(Number(v || 0) * 100);
  const byPerson = new Map();
  const slot = (id) => { if (!byPerson.has(id)) byPerson.set(id, { inC: 0, periods: [], priorC: 0, notes: null, priorBy: null, paidC: 0 }); return byPerson.get(id); };
  const pById = new Map(periods.map((p) => [p.id, p]));
  for (const l of lines) {
    const s = slot(l.person_id); const p = pById.get(l.pay_period_id);
    // Floored at 0 per period: where late/undertime/break exceeded the pay, the engine floors net at 0 and
    // writes the remainder off, so the employee earned 0 basic that period, not a negative figure.
    const basic = Math.max(0, cent(l.base_pay) - cent(l.late_undertime_deduction) - cent(l.break_ded));
    s.inC += basic; s.periods.push({ id: p.id, start: p.start_date, end: p.end_date, finalized: p.payroll_finalized === true, basic: (basic / 100).toFixed(2) });
  }
  for (const r of prior) { const s = slot(r.person_id); s.priorC = cent(r.amount); s.notes = r.notes ?? null; s.priorBy = r.updated_by ?? null; }
  for (const a of paidRows) {
    const m = /13th\s*month\s*(\d{4})/i.exec(a.reason || '');
    const y = m ? Number(m[1]) : a.period_year;
    if (y === year) slot(a.person_id).paidC += cent(a.amount);
  }
  const rows = [];
  for (const p of persons) {
    const employedInYear = (!p.hired_on || p.hired_on <= yEnd) && (!p.last_day || p.last_day >= yStart);
    const s = byPerson.get(p.id);
    // Active at any point in the year (resigned included), or with pay/prior/paid on file for it. A person
    // with no rate and nothing on file for the year has nothing to compute and is left out.
    if (!s && !(employedInYear && p.pay_rate !== null)) continue;
    const e = s || { inC: 0, periods: [], priorC: 0, notes: null, priorBy: null, paidC: 0 };
    e.periods.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.id - b.id));
    const dueC = Math.round((e.inC + e.priorC) / 12);
    rows.push({
      personId: Number(p.id), fullName: p.full_name, status: p.status, hiredOn: p.hired_on, lastDay: p.last_day,
      basicInSystem: (e.inC / 100).toFixed(2), periodsCounted: e.periods,
      basicBeforeSystem: (e.priorC / 100).toFixed(2), priorNotes: e.notes,
      dueBasis: ((e.inC + e.priorC) / 100).toFixed(2), due: (dueC / 100).toFixed(2),
      alreadyPaid: (e.paidC / 100).toFixed(2), balance: ((dueC - e.paidC) / 100).toFixed(2),
      _c: { inC: e.inC, priorC: e.priorC, dueC, paidC: e.paidC },
    });
  }
  const sum = (k) => rows.reduce((n, r) => n + r._c[k], 0);
  const totals = {
    basicInSystem: (sum('inC') / 100).toFixed(2), basicBeforeSystem: (sum('priorC') / 100).toFixed(2),
    due: (sum('dueC') / 100).toFixed(2), alreadyPaid: (sum('paidC') / 100).toFixed(2),
    balance: ((sum('dueC') - sum('paidC')) / 100).toFixed(2),
  };
  for (const r of rows) delete r._c;
  return {
    year, rows, totals,
    periods: periods.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date, status: p.status, finalized: p.payroll_finalized === true, lines: p.lines })),
    // Every period of the year that is not finalized: its lines (if any) are still subject to change.
    notFinalized: periods.filter((p) => p.payroll_finalized !== true).map((p) => ({ id: p.id, start: p.start_date, end: p.end_date, status: p.status, lines: p.lines })),
  };
}

app.get('/api/payroll/thirteenth-month', requireRole(thirteenthRoles), async (req, res) => {
  try {
    const year = Number(req.query.year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'Pick a year' });
    const d = await thirteenthMonthData(year);
    // Periods an amount can be posted into: any that is not finalized (open or locked).
    const postable = (await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status
         FROM pay_periods WHERE payroll_finalized IS NOT TRUE ORDER BY start_date DESC, id DESC`)).rows;
    res.json({ ...d, postable: postable.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date, status: p.status })) });
  } catch (err) { console.error('13th month error:', err); res.status(500).json({ error: err.message }); }
});

app.get('/api/payroll/thirteenth-month/export', requireRole(thirteenthRoles), async (req, res) => {
  try {
    const year = Number(req.query.year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'Pick a year' });
    const d = await thirteenthMonthData(year);
    const warn = d.notFinalized.length ? ` · NOT FINAL: ${d.notFinalized.length} period${d.notFinalized.length === 1 ? '' : 's'} of ${year} not finalized (${d.notFinalized.map((p) => p.id).join(', ')})` : '';
    res.json(reportWorkbook({
      title: `13th Month Pay — ${year}`, sheetName: `13th month ${year}`, filename: `13th-month-${year}.xlsx`,
      subtitle: `Basic = base pay − late/undertime − personal break (no OT or premiums) · due = (in system + before system) ÷ 12${warn}`,
      heads: ['Employee', 'Status', 'Periods counted', 'Basic earned in system', 'Basic earned before system', 'Total basic', '13th month due', 'Already paid', 'Balance to pay'],
      kinds: ['text', 'text', 'text', 'money', 'money', 'money', 'money', 'money', 'money'], widths: [30, 11, 22, 20, 22, 16, 16, 15, 16],
      rows: d.rows.map((r) => [r.fullName, r.status, r.periodsCounted.map((p) => p.id).join(', '), r.basicInSystem, r.basicBeforeSystem, r.dueBasis, r.due, r.alreadyPaid, r.balance]),
      totals: [`TOTAL (${d.rows.length} employee${d.rows.length === 1 ? '' : 's'})`, '', '', d.totals.basicInSystem, d.totals.basicBeforeSystem, (Number(d.totals.basicInSystem) + Number(d.totals.basicBeforeSystem)).toFixed(2), d.totals.due, d.totals.alreadyPaid, d.totals.balance],
      user: req.user }));
  } catch (err) { console.error('13th month export error:', err); res.status(500).json({ error: err.message }); }
});

// Earnings paid outside the system, per employee per year. Every change is logged (old -> new, who, when).
app.put('/api/payroll/thirteenth-month/prior', requireRole(thirteenthRoles), async (req, res) => {
  const client = await getClient();
  try {
    const b = req.body || {};
    const year = Number(b.year), personId = /^\d+$/.test(String(b.personId ?? '')) ? Number(b.personId) : null;
    const cents = adjCents(b.amount === '' || b.amount == null ? '0' : b.amount);
    const notes = String(b.notes ?? '').trim().slice(0, 500) || null;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'Pick a year' });
    if (personId === null) return res.status(400).json({ error: 'Pick the employee' });
    if (cents === null) return res.status(400).json({ error: 'Amount must be 0 or more, with at most 2 decimals' });
    await client.query('BEGIN');
    if (!(await client.query(`SELECT 1 FROM persons WHERE id = $1`, [personId])).rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Employee not found' }); }
    const cur = (await client.query(`SELECT amount, notes FROM thirteenth_month_prior WHERE person_id = $1 AND year = $2 FOR UPDATE`, [personId, year])).rows[0];
    const by = req.user?.name || null;
    await client.query(
      `INSERT INTO thirteenth_month_prior (person_id, year, amount, notes, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (person_id, year) DO UPDATE SET amount = $3, notes = $4, updated_by = $5, updated_at = NOW()`,
      [personId, year, (cents / 100).toFixed(2), notes, by]);
    await client.query(
      `INSERT INTO thirteenth_month_prior_log (person_id, year, old_amount, new_amount, notes, changed_by) VALUES ($1,$2,$3,$4,$5,$6)`,
      [personId, year, cur ? cur.amount : null, (cents / 100).toFixed(2), notes, by]);
    await client.query('COMMIT');
    res.json(await thirteenthMonthData(year));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('13th month prior error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Post the balances into a pay period as "13th Month Pay" earning adjustments (reason "13th month {year}").
// The balances are recomputed INSIDE the transaction, under a lock, so a double click or a second post can
// only ever pay what is still owed; a zero or negative balance is skipped, never posted.
app.post('/api/payroll/thirteenth-month/post', requireRole(thirteenthRoles), async (req, res) => {
  const client = await getClient();
  try {
    const b = req.body || {};
    const year = Number(b.year), periodId = /^\d+$/.test(String(b.periodId ?? '')) ? Number(b.periodId) : null;
    const ids = Array.isArray(b.personIds) ? [...new Set(b.personIds.map(Number).filter(Number.isInteger))] : [];
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: 'Pick a year' });
    if (periodId === null) return res.status(400).json({ error: 'Pick the pay period to post into' });
    if (ids.length === 0) return res.status(400).json({ error: 'Select at least one employee' });
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['13th-month-' + year]);
    const pr = (await client.query(`SELECT id, payroll_finalized FROM pay_periods WHERE id = $1 FOR UPDATE`, [periodId])).rows[0];
    if (!pr) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Pay period not found' }); }
    if (pr.payroll_finalized === true) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This payroll is finalized. Pick a period that is not, or un-finalize it first.' }); }
    const d = await thirteenthMonthData(year, client);
    const by = req.user?.name || null, byId = req.user?.id != null ? String(req.user.id) : null;
    const posted = [], skipped = [];
    for (const id of ids) {
      const r = d.rows.find((x) => x.personId === id);
      if (!r) { skipped.push({ personId: id, reason: 'not in this year’s list' }); continue; }
      const balC = Math.round(Number(r.balance) * 100);
      if (balC <= 0) { skipped.push({ personId: id, fullName: r.fullName, reason: balC === 0 ? 'nothing left to pay' : 'already paid more than due' }); continue; }
      const amount = (balC / 100).toFixed(2), reason = `13th month ${year}`;
      const ins = (await client.query(
        `INSERT INTO payroll_adjustments (period_id, person_id, kind, label, amount, reason, created_by, created_by_id)
         VALUES ($1,$2,'earning',$3,$4,$5,$6,$7) RETURNING id`, [periodId, id, THIRTEENTH_LABEL, amount, reason, by, byId])).rows[0];
      await client.query(
        `INSERT INTO payroll_adjustment_log (adjustment_id, period_id, person_id, action, kind, label, amount, reason, changed_by)
         VALUES ($1,$2,$3,'add','earning',$4,$5,$6,$7)`, [ins.id, periodId, id, THIRTEENTH_LABEL, amount, reason, by]);
      posted.push({ personId: id, fullName: r.fullName, amount, adjustmentId: Number(ins.id) });
    }
    await client.query('COMMIT');
    res.status(201).json({ posted, skipped, data: await thirteenthMonthData(year) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('13th month post error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Excel (.xlsx) export of the payroll summary — the SAME per-employee rows the review table
// shows, for ONE period. Admin + accounting, matching GET .../lines (the screen this exports).
//
// Built server-side on purpose, for two reasons. The figures have to come straight out of
// payroll_lines with no browser arithmetic, and the role check has to be a real gate rather than
// a hidden button. computePayroll is NOT called anywhere here: exporting reads, and can never
// move a number or restate a finalized period.
//
// Handed back as base64 inside JSON rather than as a binary body. Both callers reach the API
// through a JSON-only helper (the admin client.ts fetchApi and the accounting portal's aFetch),
// and each keeps its token in a different place; returning base64 lets ONE shared component
// serve both portals without threading a second raw-fetch prop, and its token, through two page
// trees. The file is a few KB, so the ~33% base64 overhead costs nothing worth saving.
//
// ?persons=1,2,3 narrows it to those people, so when the reviewer has typed something into the
// screen's search box the file matches the rows actually in front of them — the same thing
// "Print all payslips" already does with the filtered set. Omitted means the whole period.
app.get('/api/payroll/periods/:id/export', requireRole(['admin', 'accounting']), async (req, res) => {
  try {
    const pr = await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date,
              status, payroll_finalized, finalized_by, finalized_at
         FROM pay_periods WHERE id = $1`, [req.params.id]);
    const period = pr.rows[0];
    if (!period) return res.status(404).json({ error: 'Pay period not found' });

    // Same classification the period list badges with, so the cutoff named in the file agrees
    // with the one on screen (and with which deductions actually applied).
    const allP = (await query(`SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date FROM pay_periods`)).rows;
    const cls = classifyFirstCutoff(period, allP);

    // Digits only, so a person id can never arrive as text that reaches SQL.
    const only = String(req.query.persons || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x)).map(Number);

    const rows = (await query(
      `SELECT pl.*, p.full_name
         FROM payroll_lines pl JOIN persons p ON p.id = pl.person_id
        WHERE pl.pay_period_id = $1${only.length ? ' AND pl.person_id = ANY($2::int[])' : ''}
        ORDER BY p.full_name ASC`,
      only.length ? [req.params.id, only] : [req.params.id])).rows;
    if (rows.length === 0) return res.status(400).json({ error: 'Nothing to export — compute payroll for this period first.' });

    // Gross / Deductions / Net and the per-line split all come from shared/payrollLines.js — the
    // same module the printed payslip reads — so a cell here and the same figure on her slip are
    // the same computation, not two that happen to agree today. Nothing is recomputed: the
    // amounts are the engine's own stored values, only split into the rows a payslip shows.
    //
    // The band is DERIVED rather than read column-for-column because computePayroll rounds gross,
    // the deduction total and net INDEPENDENTLY from unrounded values, and round2(a) − round2(b)
    // is not always round2(a − b) — that is how a row came to show 9,266.31 − 438.61 = 8,827.70
    // against a stored NET of 8,827.71. Net is what gets paid and is never recomputed; the
    // DISPLAYED deduction is gross − net, what was actually withheld, so the row closes by
    // construction. Where obligations exceeded someone's pay the engine floored net at 0 and the
    // remainder is written off (owner's decision — not collected, not carried forward); the
    // itemised columns are capped to match, exactly as the slip caps them, and no uncollected
    // figure appears anywhere in this file. That record lives in the per-person Verify breakdown
    // in the app, which is admin/accounting only.
    const cent = (v) => Math.round((Number(v) || 0) * 100);
    const money = (v) => Math.round(Number(v || 0) * 100) / 100;

    const MONTH = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const md = (ymd) => `${MONTH[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`;
    const label = `${md(period.start_date)} – ${md(period.end_date)}, ${period.start_date.slice(0, 4)}`;
    const cutoff = cls.firstCutoff ? '1st cutoff' : '2nd cutoff';

    const T = STYLE;
    // One column per line a payslip prints, left to right in the order the slip prints them:
    // the earnings grid (Qty / Rate / Amount per row), GROSS, the deduction grid, Total
    // Deduction, NET PAY. The mapping is one-to-one with slipHtml() and is asserted as such by
    // the tests — add a row to the slip and a column belongs here.
    const HEADS = [
      'Name', 'Type', 'Days',
      'Daily Rate', 'Reg. day',
      'OT Hrs', 'OT Rate', 'Reg. OT',
      'Sunday Hrs', 'Sunday Rate', 'Sunday',
      'Reg. Hol. Hrs', 'Reg. Hol. Rate', 'Reg. Hol.',
      'Spec. Hol. Hrs', 'Spec. Hol. Rate', 'Special Hol.',
      'Hol. Days (not worked)', 'Holiday pay',
      'Rounding (earnings)',
      'Other earnings',
      'GROSS',
      'SSS - EE', 'Philhealth - EE', 'Pagibig - EE', 'Withholding', 'Undertime', 'Personal break', 'BALE',
      'Other deductions',
      'Rounding (deductions)', 'Total Deduction',
      'NET PAY',
      'Adjustments (labels)',
    ];
    // The slip labels both residual rows plainly "Rounding", one in each grid. Two columns of that
    // name in one sheet would be ambiguous, so they are qualified here — the mapping to the slip
    // is still one row to one column.
    // Which columns hold money, which hold an additive quantity, and which hold a rate. The TOTAL
    // row sums the first two and leaves the rates blank — a column of rates has no meaningful sum.
    const MONEY_COLS = [4, 7, 10, 13, 16, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];
    const LABELS_COL = 33;
    const QTY_COLS = [2, 5, 8, 11, 14, 17];
    const out = [
      [{ v: 'KIMOEL TRADING & CONSTRUCTION INCORPORATED', s: T.TITLE }],
      [{ v: `Payroll breakdown — period ${period.id} · ${label} · ${cutoff}`, s: T.SUBTITLE }],
      [{ v: `${period.start_date} to ${period.end_date} · ${period.status === 'locked' ? 'Locked' : 'Open'}`
            + `${period.payroll_finalized ? ' · Finalized' : ''}`
            + `${only.length ? ` · filtered to ${rows.length} of the period's people` : ''}`
            + ` · exported ${new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}`
            + `${req.user && req.user.name ? ` by ${req.user.name}` : ''}`, s: T.MUTED }],
      [],
      // A light band naming the two halves. Unmerged on purpose — the label simply spills over the
      // empty cells beside it, and the writer stays a single-sheet, no-merge format.
      (() => { const g = HEADS.map(() => ({ v: '', s: T.TEXT })); g[3] = { v: '— EARNINGS —', s: T.MUTED }; g[22] = { v: '— DEDUCTIONS —', s: T.MUTED }; return g; })(),
      HEADS.map(h => ({ v: h, s: T.HEADER })),
    ];
    // Totals accumulate in whole centavos so a long column cannot drift by a float hair, and so
    // the TOTAL row ties the same way each person's row does.
    const tot = HEADS.map(() => 0);
    for (const r of rows) {
      const band = payrollBand(r);
      const e = payslipEarnings(r);
      const d = payslipDeductions(r, band);
      const by = (k) => { const it = d.items.find(x => x.key === k); return it ? it.amount : 0; };
      const cells = [
        r.full_name || '',
        r.employment_type === 'monthly' ? 'Monthly' : 'Daily',
        e.regQty,
        money(e.dailyRate), money(e.regAmount),
        money(e.otHours), money(e.otRate), money(e.otAmount),
        money(e.sundayHours), money(e.sundayRate), money(e.sundayAmount),
        money(e.regHolHours), money(e.regHolRate), money(e.regHolAmount),
        money(e.specHolHours), money(e.specHolRate), money(e.specHolAmount),
        e.holOffDays, money(e.holOffAmount),
        e.adjustment,
        e.otherTotal,
        band.gross,
        by('sss'), by('philhealth'), by('pagibig'), by('withholding'), by('undertime'), by('break'), by('bale'),
        d.items.filter(x => String(x.key).startsWith('adj:')).reduce((n, x) => n + cent(x.amount), 0) / 100,
        d.adjustment, d.total,
        band.net,
        // Every adjustment by name, e.g. "13th Month Pay +5,000.00; Loan −500.00" -- the labels are the
        // one thing the numeric columns cannot say.
        [...e.otherItems.map(a => `${a.label} +${a.amount.toFixed(2)}`), ...adjustmentsOf(r).deductions.map(a => `${a.label} −${a.amount.toFixed(2)}`)].join('; '),
      ];
      for (const i of MONEY_COLS) tot[i] += cent(cells[i]);
      for (const i of QTY_COLS) tot[i] += cent(cells[i]);
      out.push(cells.map((v, i) => ({
        v,
        s: (i < 2 || i === LABELS_COL) ? T.TEXT : (MONEY_COLS.includes(i) ? T.MONEY : T.NUMBER),
      })));
    }
    // A head count and every additive column's total, so she can check the file against her own
    // figures at a glance. The money totals tie exactly as each row does: the earnings columns sum
    // to GROSS, the deduction columns to Total Deduction, and GROSS − Total Deduction = NET PAY.
    out.push(HEADS.map((_h, i) => {
      if (i === 0) return { v: `TOTAL (${rows.length} ${rows.length === 1 ? 'person' : 'people'})`, s: T.TOTAL_LABEL };
      if (MONEY_COLS.includes(i)) return { v: tot[i] / 100, s: T.MONEY_BOLD };
      if (QTY_COLS.includes(i)) return { v: tot[i] / 100, s: T.MONEY_BOLD };
      return { v: '', s: T.TOTAL_LABEL };
    }));

    const headerRow = 6;
    // The writer's own column namer, so a column added to HEADS cannot put the filter range out
    // of step with the sheet.
    const lastCol = colName(HEADS.length - 1);
    const buf = buildXlsx({
      rows: out,
      sheetName: `Period ${period.id}`,
      widths: [26, 9, 7, 11, 12, 8, 10, 11, 11, 12, 11, 13, 14, 11, 14, 15, 12, 20, 12, 18, 14, 13, 11, 14, 12, 12, 11, 13, 11, 16, 20, 14, 13, 46],
      freezeRows: headerRow,
      autoFilter: `A${headerRow}:${lastCol}${headerRow + rows.length}`,
    });
    // e.g. payroll-period-27-2026-09-15_to_09-29.xlsx
    const filename = `payroll-period-${period.id}-${period.start_date}_to_${period.end_date.slice(5)}.xlsx`;
    res.json({
      filename,
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buf.toString('base64'),
      rowCount: rows.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// ACCOUNTING REPORTS -- Collections, Purchases. Read-only, derived on every read; nothing is stored.
// Accounting + admin/owner (the same roles as the Receivables / Payable screens they sit beside).
// Every figure is summed here in SQL (exact NUMERIC) -- the browser only formats them -- and the Excel
// export is built from the SAME query with the SAME filters, so the file is exactly the rows on screen.
// ============================================================================
const reportRoles = ['owner', 'admin', 'accounting'];
const REPORT_YMD = /^\d{4}-\d{2}-\d{2}$/;
const ymdOrNull = (v) => (REPORT_YMD.test(String(v || '')) ? String(v) : null);
// ILIKE pattern with the wildcard characters in the search text made literal.
const likeOf = (s) => `%${String(s).trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
const money2s = (v) => Number(v ?? 0).toFixed(2);

// One-sheet workbook handed back as base64 JSON, the way the payroll export is (the shared front-end
// helper downloadXlsx reads this shape). `kinds` names each column's cell style; `totals` is the last
// row, summed by the caller from the same data as `rows`.
function reportWorkbook({ title, subtitle, sheetName, filename, heads, kinds, widths, rows, totals, user }) {
  const T = STYLE;
  const styleOf = (k) => (k === 'money' ? T.MONEY : k === 'int' ? T.NUMBER : T.TEXT);
  const numOrText = (k, v) => (k === 'money' || k === 'int' ? (v === '' || v == null ? null : Number(v)) : (v ?? ''));
  const out = [
    [{ v: 'KIMOEL TRADING & CONSTRUCTION INCORPORATED', s: T.TITLE }],
    [{ v: title, s: T.SUBTITLE }],
    [{ v: `${subtitle} · exported ${new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}${user && user.name ? ` by ${user.name}` : ''}`, s: T.MUTED }],
    [],
    heads.map((h) => ({ v: h, s: T.HEADER })),
    ...rows.map((r) => r.map((v, i) => ({ v: numOrText(kinds[i], v), s: styleOf(kinds[i]) }))),
    totals.map((v, i) => (i === 0 ? { v, s: T.TOTAL_LABEL }
      : (kinds[i] === 'money' || kinds[i] === 'int') && v !== '' ? { v: Number(v), s: T.MONEY_BOLD }
      : { v: '', s: T.TOTAL_LABEL })),
  ];
  const headerRow = 5;
  const buf = buildXlsx({
    rows: out, sheetName, widths, freezeRows: headerRow,
    autoFilter: `A${headerRow}:${colName(heads.length - 1)}${headerRow + rows.length}`,
  });
  return { filename, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: buf.toString('base64'), rowCount: rows.length };
}

// ---- COLLECTIONS: every non-voided payment logged against a billing invoice.
function collectionsWhere(qs, { voided = false, withClient = true, withSearch = true } = {}) {
  const conds = [voided ? 'ip.voided_at IS NOT NULL' : 'ip.voided_at IS NULL'];
  const params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replace('?', `$${params.length}`)); };
  const from = ymdOrNull(qs.from), to = ymdOrNull(qs.to);
  if (from) add('ip.paid_on >= ?::date', from);
  if (to) add('ip.paid_on <= ?::date', to);
  const client = String(qs.client || '').trim();
  if (withClient && client) add('bi.billed_to = ?', client);
  const q = String(qs.q || '').trim();
  if (withSearch && q) {
    params.push(likeOf(q));
    const n = params.length;
    conds.push(`(COALESCE(ip.or_number,'') ILIKE $${n} OR bi.bi_number ILIKE $${n} OR bi.billed_to ILIKE $${n})`);
  }
  return { where: conds.join(' AND '), params };
}
const COLLECTIONS_FROM = `FROM invoice_payments ip JOIN billing_invoices bi ON bi.id = ip.billing_invoice_id`;

async function collectionsData(qs) {
  const f = collectionsWhere(qs);
  const rows = (await query(
    `SELECT ip.id, to_char(ip.paid_on,'YYYY-MM-DD') AS paid_on, bi.id AS bi_id, bi.bi_number, bi.billed_to AS client,
            ip.or_number, ip.reference, ip.amount, bi.total_amount_due
       ${COLLECTIONS_FROM} WHERE ${f.where} ORDER BY ip.paid_on DESC, ip.id DESC`, f.params)).rows;
  // EWT per payment, derived (never stored): invoice withholding x (payment / invoice total), in whole
  // centavos. It is worked out over the invoice's WHOLE non-voided payment history (not only the filtered
  // rows); once the payments add up to the invoice total, the centavo remainder goes to the latest payment
  // so the EWT adds up exactly to the withholding. A blank withholding counts as 0.
  const toC = (v) => Math.round(Number(v || 0) * 100);
  const ewtById = new Map();
  const biIds = [...new Set(rows.map((r) => Number(r.bi_id)))];
  const wBlank = new Set();
  if (biIds.length) {
    const hist = (await query(
      `SELECT ip.id, ip.billing_invoice_id AS bi_id, ip.amount, bi.total_amount_due, bi.less_withholding
         FROM invoice_payments ip JOIN billing_invoices bi ON bi.id = ip.billing_invoice_id
        WHERE ip.voided_at IS NULL AND ip.billing_invoice_id = ANY($1::int[]) ORDER BY ip.paid_on, ip.id`, [biIds])).rows;
    const byBi = new Map();
    for (const h of hist) { if (!byBi.has(h.bi_id)) byBi.set(h.bi_id, []); byBi.get(h.bi_id).push(h); }
    for (const [biId, list] of byBi) {
      if (list[0].less_withholding == null) wBlank.add(Number(biId));
      const W = toC(list[0].less_withholding), T = toC(list[0].total_amount_due);
      let paid = 0, got = 0;
      for (const h of list) {
        const a = toC(h.amount);
        const e = T > 0 ? Math.round((W * a) / T) : 0;
        ewtById.set(Number(h.id), e); paid += a; got += e;
      }
      if (T > 0 && paid === T) { const last = list[list.length - 1]; ewtById.set(Number(last.id), ewtById.get(Number(last.id)) + (W - got)); }
    }
  }
  const c2 = (c) => (c / 100).toFixed(2);
  let ewtC = 0, invC = 0; const seen = new Set(); const perClient = new Map();
  for (const r of rows) {
    const e = ewtById.get(Number(r.id)) || 0;
    const pc = perClient.get(r.client) || { client: r.client, payments: 0, amountC: 0, ewtC: 0, invC: 0, seen: new Set() };
    pc.payments++; pc.amountC += toC(r.amount); pc.ewtC += e;
    ewtC += e;
    if (!seen.has(r.bi_id)) { seen.add(r.bi_id); invC += toC(r.total_amount_due); }
    if (!pc.seen.has(r.bi_id)) { pc.seen.add(r.bi_id); pc.invC += toC(r.total_amount_due); }
    perClient.set(r.client, pc);
  }
  const tot = (await query(`SELECT COALESCE(SUM(ip.amount),0) AS total, COUNT(*)::int AS n ${COLLECTIONS_FROM} WHERE ${f.where}`, f.params)).rows[0];
  const summary = (await query(
    `SELECT bi.billed_to AS client, COUNT(*)::int AS payments, SUM(ip.amount) AS total
       ${COLLECTIONS_FROM} WHERE ${f.where} GROUP BY bi.billed_to ORDER BY bi.billed_to`, f.params)).rows;
  const fv = collectionsWhere(qs, { voided: true });
  const vc = (await query(`SELECT COUNT(*)::int AS n ${COLLECTIONS_FROM} WHERE ${fv.where}`, fv.params)).rows[0];
  // The client picker lists whoever paid in the chosen dates, whatever client or search is applied.
  const fc = collectionsWhere(qs, { withClient: false, withSearch: false });
  const clients = (await query(`SELECT DISTINCT bi.billed_to AS client ${COLLECTIONS_FROM} WHERE ${fc.where} ORDER BY 1`, fc.params)).rows.map((r) => r.client);
  return {
    rows: rows.map((r) => ({
      id: Number(r.id), paidOn: r.paid_on, biId: Number(r.bi_id), biNumber: r.bi_number, client: r.client,
      orNumber: r.or_number ?? null, reference: r.reference ?? null, amount: money2s(r.amount),
      ewt: wBlank.has(Number(r.bi_id)) ? null : c2(ewtById.get(Number(r.id)) || 0), totalDue: money2s(r.total_amount_due),
    })),
    total: money2s(tot.total), count: tot.n, ewtTotal: c2(ewtC), invoicedTotal: c2(invC), invoiceCount: seen.size,
    summary: summary.map((s) => {
      const pc = perClient.get(s.client);
      return { client: s.client, payments: s.payments, total: money2s(s.total), ewt: c2(pc ? pc.ewtC : 0), invoiced: c2(pc ? pc.invC : 0), invoiceCount: pc ? pc.seen.size : 0 };
    }),
    voidedExcluded: vc.n, clients,
  };
}

app.get('/api/reports/collections', requireRole(reportRoles), async (req, res) => {
  try { res.json(await collectionsData(req.query)); }
  catch (err) { console.error('collections report error:', err); res.status(500).json({ error: err.message }); }
});

app.get('/api/reports/collections/export', requireRole(reportRoles), async (req, res) => {
  try {
    const d = await collectionsData(req.query);
    const by = String(req.query.summary || '') === '1';
    const range = `${ymdOrNull(req.query.from) || 'start'} to ${ymdOrNull(req.query.to) || 'today'}`;
    const filt = [String(req.query.client || '').trim() && `client ${String(req.query.client).trim()}`, String(req.query.q || '').trim() && `search "${String(req.query.q).trim()}"`].filter(Boolean);
    const subtitle = `${by ? 'Collections summary by client' : 'Collections report'} · ${range}${filt.length ? ` · ${filt.join(', ')}` : ''} · ${d.voidedExcluded} voided payment${d.voidedExcluded === 1 ? '' : 's'} left out`;
    res.json(by
      ? reportWorkbook({
          title: 'Collections — summary by client', subtitle, sheetName: 'Collections by client', filename: `collections-by-client-${range.replace(/ to /, '_to_')}.xlsx`,
          heads: ['Client', 'Payments', 'Amount collected', 'EWT', 'Total invoiced'], kinds: ['text', 'int', 'money', 'money', 'money'], widths: [42, 11, 18, 16, 18],
          rows: d.summary.map((s) => [s.client, s.payments, s.total, s.ewt, s.invoiced]),
          totals: [`TOTAL (${d.summary.length} client${d.summary.length === 1 ? '' : 's'}; ${d.invoiceCount} invoice${d.invoiceCount === 1 ? '' : 's'} invoiced)`, d.count, d.total, d.ewtTotal, d.invoicedTotal], user: req.user })
      : reportWorkbook({
          title: 'Collections report', subtitle, sheetName: 'Collections', filename: `collections-${range.replace(/ to /, '_to_')}.xlsx`,
          heads: ['Date received', 'Client', 'BI No.', 'OR No.', 'Reference', 'Amount collected', 'EWT', 'Total'], kinds: ['text', 'text', 'text', 'text', 'text', 'money', 'money', 'money'], widths: [14, 36, 12, 14, 24, 18, 16, 18],
          rows: d.rows.map((r) => [r.paidOn, r.client, r.biNumber, r.orNumber ?? '', r.reference ?? '', r.amount, r.ewt ?? '', r.totalDue]),
          totals: [`TOTAL (${d.count} payment${d.count === 1 ? '' : 's'}; Total = invoiced, ${d.invoiceCount} invoice${d.invoiceCount === 1 ? '' : 's'})`, '', '', '', '', d.total, d.ewtTotal, d.invoicedTotal], user: req.user }));
  } catch (err) { console.error('collections export error:', err); res.status(500).json({ error: err.message }); }
});

// ---- PURCHASES: every valid PO, paid or not -- the Payable Report's own rows, read as a purchases summary.
// "Valid" is exactly the Payable Report's rule (it runs the same PAYABLE_SELECT + mapPayable): not a
// sales order, and not a rejected/cancelled order unless money has already gone out against it. The
// payment status therefore cannot disagree with that report. Net/VAT are split here, in whole centavos,
// from each PO's own vat_type: vatable (anything but 'non-vatable', the way a PO is normalised when it is
// raised) -> Net = Total / 1.12 and VAT = Total - Net; non-vatable -> Net = Total, VAT = 0. Net + VAT = Total
// on every row by construction, and the footer / supplier summary add the same centavo figures.
async function purchasesData(qs) {
  const raw = (await query(`${PAYABLE_SELECT} ORDER BY COALESCE(po.doc_date, po.created_date) DESC, po.po_number DESC`)).rows;
  const split = (r, p) => {
    const total = Math.round(Number(p.poTotal) * 100);
    const net = r.vat_type === 'non-vatable' ? total : Math.round(total / 1.12);
    return { total, net, vat: total - net };
  };
  const valid = raw.map((r) => { const p = mapPayable(r); return { p, c: split(r, p) }; }).filter((x) => !x.p.unpayable || x.p.paymentCount > 0);

  const from = ymdOrNull(qs.from), to = ymdOrNull(qs.to);
  const inRange = valid.filter((x) => (!from || x.p.poDate >= from) && (!to || x.p.poDate <= to));
  // Pickers list whatever exists in the chosen dates, whatever supplier / allocation / status is applied.
  const suppliers = [...new Map(inRange.filter((x) => x.p.supplierId && x.p.supplier).map((x) => [x.p.supplierId, x.p.supplier]))]
    .map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  const allocations = [...new Map(inRange.filter((x) => x.p.allocationKey).map((x) => [x.p.allocationKey, {
    allocationKey: x.p.allocationKey, allocationId: x.p.allocationId, allocationType: x.p.allocationType, allocationName: x.p.allocationName,
  }]))].map(([, v]) => v);

  const supplierId = String(qs.supplierId || '').trim();
  const alloc = String(qs.alloc || '').trim();
  const status = String(qs.status || '').trim().toLowerCase();
  const q = String(qs.q || '').trim().toLowerCase();
  const kept = inRange.filter((x) =>
    (!supplierId || x.p.supplierId === supplierId)
    && (!alloc || (alloc.startsWith('type:') ? x.p.allocationType === alloc.slice(5) : x.p.allocationKey === alloc))
    && (!['unpaid', 'partial', 'paid', 'overpaid'].includes(status) || x.p.status === status)
    && (!q || `${x.p.poNumber} ${x.p.supplier || ''} ${x.p.allocationName || ''}`.toLowerCase().includes(q)));

  const sum = (xs, k) => xs.reduce((n, x) => n + x.c[k], 0);
  const c2 = (cents) => (cents / 100).toFixed(2);
  const by = new Map();
  for (const x of kept) {
    const key = x.p.supplierId || `name:${x.p.supplier || ''}`;
    if (!by.has(key)) by.set(key, { supplier: x.p.supplier || '—', items: [] });
    by.get(key).items.push(x);
  }
  return {
    rows: kept.map((x) => ({
      id: x.p.id, poDate: x.p.poDate, poNumber: x.p.poNumber, supplier: x.p.supplier, supplierId: x.p.supplierId,
      allocationType: x.p.allocationType, allocationName: x.p.allocationName, allocationId: x.p.allocationId, allocationKey: x.p.allocationKey,
      net: c2(x.c.net), vat: c2(x.c.vat), total: c2(x.c.total), status: x.p.status, poStatus: x.p.poStatus,
    })),
    count: kept.length, net: c2(sum(kept, 'net')), vat: c2(sum(kept, 'vat')), total: c2(sum(kept, 'total')),
    summary: [...by.values()].map((g) => ({ supplier: g.supplier, count: g.items.length, net: c2(sum(g.items, 'net')), vat: c2(sum(g.items, 'vat')), total: c2(sum(g.items, 'total')) }))
      .sort((a, b) => a.supplier.localeCompare(b.supplier)),
    suppliers, allocations,
  };
}

app.get('/api/reports/purchases', requireRole(reportRoles), async (req, res) => {
  try { res.json(await purchasesData(req.query)); }
  catch (err) { console.error('purchases report error:', err); res.status(500).json({ error: err.message }); }
});

app.get('/api/reports/purchases/export', requireRole(reportRoles), async (req, res) => {
  try {
    const d = await purchasesData(req.query);
    const by = String(req.query.summary || '') === '1';
    const range = `${ymdOrNull(req.query.from) || 'start'} to ${ymdOrNull(req.query.to) || 'today'}`;
    const filt = [String(req.query.supplierId || '') && 'one supplier', String(req.query.alloc || '') && 'one allocation', String(req.query.status || '') && `status ${req.query.status}`, String(req.query.q || '').trim() && `search "${String(req.query.q).trim()}"`].filter(Boolean);
    const subtitle = `${by ? 'Purchases summary by supplier' : 'Purchases'} · PO dates ${range}${filt.length ? ` · ${filt.join(', ')}` : ''}`;
    const tag = range.replace(/ to /, '_to_');
    res.json(by
      ? reportWorkbook({
          title: 'Purchases — summary by supplier', subtitle, sheetName: 'Purchases by supplier', filename: `purchases-by-supplier-${tag}.xlsx`,
          heads: ['Supplier', 'POs', 'Net of VAT', 'VAT', 'Total'], kinds: ['text', 'int', 'money', 'money', 'money'], widths: [40, 8, 18, 16, 18],
          rows: d.summary.map((s) => [s.supplier, s.count, s.net, s.vat, s.total]),
          totals: [`TOTAL (${d.summary.length} supplier${d.summary.length === 1 ? '' : 's'})`, d.count, d.net, d.vat, d.total], user: req.user })
      : reportWorkbook({
          title: 'Purchases', subtitle, sheetName: 'Purchases', filename: `purchases-${tag}.xlsx`,
          heads: ['PO Date', 'PO No.', 'Supplier', 'Allocated to', 'Type', 'Net of VAT', 'VAT', 'Total', 'Payment status'],
          kinds: ['text', 'text', 'text', 'text', 'text', 'money', 'money', 'money', 'text'], widths: [13, 16, 34, 32, 16, 16, 14, 16, 15],
          rows: d.rows.map((r) => [r.poDate, r.poNumber, r.supplier ?? '', r.allocationName ?? '', r.allocationType ?? '', r.net, r.vat, r.total, r.status]),
          totals: [`TOTAL (${d.count} PO${d.count === 1 ? '' : 's'})`, '', '', '', '', d.net, d.vat, d.total, ''], user: req.user }));
  } catch (err) { console.error('purchases export error:', err); res.status(500).json({ error: err.message }); }
});

// ============================================================================
// PCF -- PETTY CASH FUND (imprest). Reuses the Disbursement Voucher system: spending the fund IS a
// voucher whose payment_mode is 'petty_cash' (an ordinary expense row, so its expense lines count toward
// project / trading / facility spend exactly as any voucher's do -- no spend logic is touched).
// A REPLENISHMENT is the opposite: a transfer INTO the fund. It lives in its own table (pcf_replenishments),
// is never an expense, and no spend CTE or disbursement total reads it.
//
// The balance is DERIVED on every read, never stored:
//   Fund amount (the starting cash) + Additional amount (non-voided replenishments) - Spent (non-voided
//   petty-cash vouchers), both from the opening date on.
// It may go negative (shown amber by the screen); nothing here blocks that. All sums are whole centavos.
// Fund settings are one row (custodian, fund amount, opening date); every change to it is logged field by
// field in pcf_settings_log. The "fund amount" and "opening balance" columns were merged into one value:
// opening_balance is the starting cash, and a save writes the same figure to fund_amount (kept only
// because the column is NOT NULL).
// ============================================================================
const cents2 = (v) => { const s = String(v ?? '').trim().replace(/,/g, ''); return /^\d+(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null; };
const fromCents = (c) => (c / 100).toFixed(2);
const isRealYmd = (s) => { if (!REPORT_YMD.test(String(s || ''))) return false; const d = new Date(`${s}T00:00:00Z`); return !isNaN(d) && d.toISOString().slice(0, 10) === s; };

async function pcfSettings() {
  const r = (await query(`SELECT custodian, fund_amount, opening_balance, to_char(opening_date,'YYYY-MM-DD') AS opening_date, updated_by, updated_at FROM pcf_settings WHERE id = 1`)).rows[0];
  return r ? { custodian: r.custodian, fundAmount: money2s(r.opening_balance), openingDate: r.opening_date, updatedBy: r.updated_by ?? null, updatedAt: r.updated_at } : null;
}

// The whole ledger since the opening date, oldest first, with the running balance on every line.
// Voided lines are counted, not listed: they reverse out of the balance by not being in it.
async function pcfLedger(settings) {
  const open = settings.openingDate;
  const reps = (await query(
    `SELECT id, to_char(repl_date,'YYYY-MM-DD') AS d, amount, reference, notes, created_at, voided_at, void_reason
       FROM pcf_replenishments WHERE repl_date >= $1::date`, [open])).rows;
  const vous = (await query(
    `SELECT e.id, e.serial_no, to_char(e.expense_date,'YYYY-MM-DD') AS d, e.description, e.payee, e.amount, e.created_at, e.voided_at
       FROM expenses e WHERE e.payment_mode = 'petty_cash' AND e.expense_date >= $1::date`, [open])).rows;
  const live = [
    ...reps.filter((r) => !r.voided_at).map((r) => ({
      kind: 'replenishment', id: Number(r.id), date: r.d, at: new Date(r.created_at).getTime(), ref: r.reference ?? '', desc: r.notes || 'Additional amount',
      inC: Math.round(Number(r.amount) * 100), outC: 0,
    })),
    ...vous.filter((v) => !v.voided_at).map((v) => ({
      kind: 'voucher', id: Number(v.id), date: v.d, at: new Date(v.created_at).getTime(), ref: v.serial_no ?? '', desc: [v.payee, v.description].filter(Boolean).join(' — '),
      inC: 0, outC: Math.round(Number(v.amount) * 100),
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at || a.id - b.id);
  let bal = Math.round(Number(settings.fundAmount) * 100);
  for (const e of live) { bal += e.inC - e.outC; e.balC = bal; }
  return {
    entries: live, balanceC: bal,
    // Every addition on file since the opening date, voided ones flagged: the "Additional amount" list behind
    // the card. Not used by the cards, which are summed from `entries` exactly as before.
    additions: reps.map((r) => ({ id: Number(r.id), date: r.d, reference: r.reference ?? '', notes: r.notes ?? '', amount: money2s(r.amount),
      voided: !!r.voided_at, voidReason: r.void_reason ?? null, at: new Date(r.created_at).getTime() }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at || a.id - b.id).map(({ at, ...x }) => x),
    voided: { replenishments: reps.filter((r) => r.voided_at).length, vouchers: vous.filter((v) => v.voided_at).length },
  };
}

// The table on the PCF screen: one row per LINE of every live petty-cash voucher since the opening date --
// its expense lines (charged to a project / trading deal / facility, with the optional GL account) and any
// PO-payment lines (a petty-cash voucher may pay a PO; those rows carry no GL account). Lines are summed in
// whole centavos, so for the whole fund the rows add up to the Spent card exactly: the voucher total is its
// lines, and the balance trigger guarantees it.
async function pcfLines(settings) {
  const r = (await query(
    `SELECT e.id AS expense_id, e.serial_no, to_char(e.expense_date,'YYYY-MM-DD') AS d, e.payee, e.description, e.created_at,
            1 AS lk, a.id AS line_id, COALESCE(p.name, t.name, f.name, '?') AS project_for, g.name AS gl_account, a.amount
       FROM expenses e
       JOIN expense_allocations a ON a.expense_id = e.id
       LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN tradings t ON t.id = a.trading_id LEFT JOIN facilities f ON f.id = a.facility_id
       LEFT JOIN gl_accounts g ON g.id = a.gl_account_id
      WHERE e.payment_mode = 'petty_cash' AND e.voided_at IS NULL AND e.expense_date >= $1::date
     UNION ALL
     SELECT e.id, e.serial_no, to_char(e.expense_date,'YYYY-MM-DD'), e.payee, e.description, e.created_at,
            2, vp.id, 'PO ' || po.po_number || COALESCE(' · ' || COALESCE(s.name, po.client), ''), NULL, vp.amount
       FROM expenses e
       JOIN voucher_po_payments vp ON vp.expense_id = e.id
       JOIN purchase_orders po ON po.id = vp.purchase_order_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
      WHERE e.payment_mode = 'petty_cash' AND e.voided_at IS NULL AND e.expense_date >= $1::date`, [settings.openingDate])).rows;
  return r.map((x) => ({
    key: `${x.lk === 1 ? 'a' : 'p'}${x.line_id}`, expenseId: Number(x.expense_id), ref: x.serial_no ?? '', date: x.d, payee: x.payee ?? '',
    projectFor: x.project_for, description: x.description ?? '', glAccount: x.gl_account ?? null,
    amountC: Math.round(Number(x.amount) * 100), at: new Date(x.created_at).getTime(), lk: x.lk, lineId: Number(x.line_id),
  })).sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at || a.expenseId - b.expenseId || a.lk - b.lk || a.lineId - b.lineId);
}

async function pcfData(qs) {
  const settings = await pcfSettings();
  if (!settings) return { configured: false, settings: null };
  const L = await pcfLedger(settings);
  const addC = L.entries.reduce((n, e) => n + e.inC, 0), spentC = L.entries.reduce((n, e) => n + e.outC, 0);
  const from = ymdOrNull(qs.from), to = ymdOrNull(qs.to);
  const needle = String(qs.q || '').trim().toLowerCase();
  const shown = (await pcfLines(settings)).filter((x) => (!from || x.date >= from) && (!to || x.date <= to)
    && (!needle || [x.payee, x.description, x.projectFor, x.glAccount, x.ref].some((v) => String(v || '').toLowerCase().includes(needle))));
  const log = (await query(`SELECT to_char(changed_at AT TIME ZONE 'Asia/Manila','YYYY-MM-DD HH24:MI') AS at, changed_by, field, old_value, new_value FROM pcf_settings_log ORDER BY id DESC LIMIT 30`)).rows;
  return {
    configured: true, settings,
    cards: {
      fundAmount: settings.fundAmount, additionalAmount: fromCents(addC), spent: fromCents(spentC),
      balance: fromCents(L.balanceC), balanceNegative: L.balanceC < 0,
    },
    lines: shown.map((x) => ({ key: x.key, expenseId: x.expenseId, date: x.date, ref: x.ref, payee: x.payee, projectFor: x.projectFor, description: x.description, glAccount: x.glAccount, amount: fromCents(x.amountC) })),
    totals: { amount: fromCents(shown.reduce((n, x) => n + x.amountC, 0)), count: shown.length },
    additions: L.additions,
    voidedExcluded: L.voided.replenishments + L.voided.vouchers,
    settingsLog: log.map((l) => ({ at: l.at, by: l.changed_by, field: l.field, from: l.old_value, to: l.new_value })),
  };
}

app.get('/api/pcf', requireRole(reportRoles), async (req, res) => {
  try { res.json(await pcfData(req.query)); }
  catch (err) { console.error('pcf error:', err); res.status(500).json({ error: err.message }); }
});

app.get('/api/pcf/export', requireRole(reportRoles), async (req, res) => {
  try {
    const d = await pcfData(req.query);
    if (!d.configured) return res.status(400).json({ error: 'Set up the fund first -- there is nothing to export yet.' });
    const from = ymdOrNull(req.query.from), to = ymdOrNull(req.query.to);
    const range = `${from || 'opening'} to ${to || 'today'}`;
    // Second sheet: the additions (live ones only, in the same date range) that sit behind the Additional amount card.
    const adds = d.additions.filter((a) => !a.voided && (!from || a.date >= from) && (!to || a.date <= to));
    const addC = adds.reduce((n, a) => n + Math.round(Number(a.amount) * 100), 0);
    const q = String(req.query.q || '').trim();
    res.json(listWorkbookJson({
      filename: `PCF-Ledger_${from || d.settings.openingDate}_to_${to || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())}.xlsx`, user: req.user,
      subtitle: `Custodian ${d.settings.custodian} · ${range}${q ? ` · search "${q}"` : ''}`,
      sheets: [
        { name: 'PCF ledger', title: 'Petty Cash Fund — petty cash vouchers, one row per line',
          heads: ['Date', 'REF#', 'Payee', 'Project For', 'Description', 'GL Account', 'Total Amount'],
          kinds: ['date', 'text', 'text', 'text', 'text', 'text', 'money'], widths: [13, 16, 28, 36, 46, 26, 16],
          rows: d.lines.map((x) => [x.date, x.ref, x.payee, x.projectFor, x.description, x.glAccount || '', x.amount]),
          totals: [[`TOTAL (${d.totals.count} line${d.totals.count === 1 ? '' : 's'})`, '', '', '', '', '', d.totals.amount]] },
        { name: 'Additions', title: 'Petty Cash Fund — additional amounts (added to the fund)',
          heads: ['Date', 'Reference', 'Notes', 'Amount'], kinds: ['date', 'text', 'text', 'money'], widths: [13, 22, 46, 16],
          rows: adds.map((a) => [a.date, a.reference, a.notes, a.amount]),
          totals: [[`TOTAL (${adds.length} addition${adds.length === 1 ? '' : 's'})`, '', '', fromCents(addC)]] },
      ] }));
  } catch (err) { console.error('pcf export error:', err); res.status(500).json({ error: err.message }); }
});

// Set up / change the fund. Accounting + admin/owner. Each changed field is logged with who and when.
app.put('/api/pcf/settings', requireRole(reportRoles), async (req, res) => {
  try {
    const b = req.body || {};
    const custodian = String(b.custodian ?? '').trim().slice(0, 100);
    const fundC = cents2(b.fundAmount);
    const openingDate = String(b.openingDate ?? '').trim();
    if (!custodian) return res.status(400).json({ error: 'The custodian’s name is required' });
    if (fundC === null) return res.status(400).json({ error: 'Fund amount must be a number (0 or more, at most 2 decimals)' });
    if (!isRealYmd(openingDate)) return res.status(400).json({ error: 'Opening date must be a valid date' });
    const next = { custodian, fund_amount: fromCents(fundC), opening_date: openingDate };
    const cur = await pcfSettings();
    const by = req.user?.name || null;
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO pcf_settings (id, custodian, fund_amount, opening_balance, opening_date, updated_by, updated_at)
         VALUES (1,$1,$2,$3,$4,$5,NOW())
         ON CONFLICT (id) DO UPDATE SET custodian=$1, fund_amount=$2, opening_balance=$3, opening_date=$4, updated_by=$5, updated_at=NOW()`,
        [next.custodian, next.fund_amount, next.fund_amount, next.opening_date, by]);
      const before = cur ? { custodian: cur.custodian, fund_amount: cur.fundAmount, opening_date: cur.openingDate } : {};
      for (const f of Object.keys(next)) {
        if (cur && String(before[f]) === String(next[f])) continue;
        await client.query(`INSERT INTO pcf_settings_log (changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4)`,
          [by, f, cur ? String(before[f]) : null, String(next[f])]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json(await pcfData({}));
  } catch (err) { console.error('pcf settings error:', err); res.status(500).json({ error: err.message }); }
});

// Record a replenishment: money INTO the fund. Not an expense, not a voucher.
app.post('/api/pcf/replenishments', requireRole(reportRoles), async (req, res) => {
  try {
    const b = req.body || {};
    const settings = await pcfSettings();
    if (!settings) return res.status(400).json({ error: 'Set up the fund before recording a replenishment' });
    const amountC = cents2(b.amount);
    if (amountC === null || amountC <= 0) return res.status(400).json({ error: 'Amount must be more than 0 (at most 2 decimals)' });
    const date = String(b.date ?? '').trim();
    if (!isRealYmd(date)) return res.status(400).json({ error: 'Date must be a valid date' });
    if (date < settings.openingDate) return res.status(400).json({ error: `The fund opened on ${settings.openingDate}; a replenishment cannot be dated before it` });
    const reference = String(b.reference ?? '').trim().slice(0, 100) || null;
    const notes = String(b.notes ?? '').trim().slice(0, 500) || null;
    const r = await query(
      `INSERT INTO pcf_replenishments (repl_date, amount, reference, notes, created_by, created_by_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [date, fromCents(amountC), reference, notes, req.user?.name || null, req.user?.id != null ? String(req.user.id) : null]);
    res.status(201).json({ id: Number(r.rows[0].id), ...(await pcfData({})) });
  } catch (err) { console.error('pcf replenishment error:', err); res.status(500).json({ error: err.message }); }
});

// Void a replenishment: it stays on file, struck through in nothing but this table, and stops counting.
app.post('/api/pcf/replenishments/:id/void', requireRole(reportRoles), async (req, res) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Replenishment not found' });
    const reason = String(req.body?.reason ?? '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'A reason is required to void a replenishment' });
    const r = await query(
      `UPDATE pcf_replenishments SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3
        WHERE id = $4 AND voided_at IS NULL RETURNING id`,
      [req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason, req.params.id]);
    if (!r.rows[0]) {
      const ex = await query(`SELECT voided_at FROM pcf_replenishments WHERE id = $1`, [req.params.id]);
      return res.status(ex.rows[0] ? 409 : 404).json({ error: ex.rows[0] ? 'This replenishment is already voided' : 'Replenishment not found' });
    }
    res.json(await pcfData({}));
  } catch (err) { console.error('pcf void error:', err); res.status(500).json({ error: err.message }); }
});

// ============================================================================
// Attendance module — Phase 1: time stations + clock scans.
// Station admin routes are admin-only; scan/today are station-only (a station JWT
// from /api/clock/station-login). Punches are append-only.
// ============================================================================

// Admin: list stations. station_token is shown so an admin can set up the kiosk PC.
app.get('/api/attendance/stations', requireRole(['admin']), async (req, res) => {
  try {
    const result = await query(
      `SELECT s.id, s.name, s.station_token, s.created_at,
              (SELECT COUNT(*) FROM attendance_punches p WHERE p.station_id = s.id)::int AS punch_count
         FROM attendance_stations s
        ORDER BY s.created_at ASC`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: create a station. station_token is minted server-side (non-guessable UUID).
app.post('/api/attendance/stations', requireRole(['admin']), async (req, res) => {
  try {
    const { name } = req.body;
    const result = await query(
      `INSERT INTO attendance_stations (name, station_token) VALUES ($1, $2)
       RETURNING id, name, station_token, created_at`,
      [name && String(name).trim() ? String(name).trim() : null, randomUUID()]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: delete a station. Punches keep their history (station_id -> NULL via FK).
app.delete('/api/attendance/stations/:id', requireRole(['admin']), async (req, res) => {
  try {
    const result = await query('DELETE FROM attendance_stations WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Station not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Station: record a scan. The scanned QR content (person's qr_token) arrives as `token`;
// the station is identified by its authenticated JWT (req.user.stationId), NOT a body field,
// so a station can only punch under its own id. IN vs OUT is decided server-side; time is
// stamped server-side. Wrapped in a transaction with a row lock on the person so two rapid
// scans of the same card serialize instead of double-punching.
app.post('/api/attendance/scan', requireRole(['station']), async (req, res) => {
  const { token } = req.body;
  const stationId = req.user.stationId;
  if (!token) return res.status(400).json({ error: 'No code scanned' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const pr = await client.query('SELECT id, full_name, position, status, photo_url FROM persons WHERE qr_token = $1 FOR UPDATE', [token]);
    const person = pr.rows[0];
    if (!person) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Card not recognized' }); }
    if (person.status === 'resigned') { await client.query('ROLLBACK'); return res.status(403).json({ error: `${person.full_name} is no longer active` }); }

    // Latest punch for this person on today's LOCAL (Asia/Manila) calendar day.
    const last = await client.query(
      `SELECT punch_type, punched_at, EXTRACT(EPOCH FROM (NOW() - punched_at)) AS age_sec
         FROM attendance_punches
        WHERE person_id = $1
          AND voided_at IS NULL
          AND (punched_at AT TIME ZONE 'Asia/Manila')::date = (NOW() AT TIME ZONE 'Asia/Manila')::date
        ORDER BY punched_at DESC
        LIMIT 1`,
      [person.id]
    );
    const latest = last.rows[0];

    // Multi-tap is allowed so a mid-day personal-business break can be recorded: the first tap of the
    // day is IN, then taps strictly ALTERNATE (IN → OUT → IN → OUT …). The first IN opens the day and
    // the last OUT closes it; any middle OUT → IN pair is an unpaid break (docked at payroll). There
    // is no longer a "3rd tap rejected" — a scan after an OUT starts the next segment with a new IN.

    // Cooldown: ANY second scan within ~60s of the previous punch is almost certainly an accidental
    // double-scan — ignore it (no row written) regardless of direction, so a single wave of the card
    // can't accidentally flip IN↔OUT twice.
    if (latest && Number(latest.age_sec) < 60) {
      await client.query('ROLLBACK');
      return res.json({ ignored: true, reason: 'cooldown', person: { id: person.id, name: person.full_name, position: person.position, photo: person.photo_url },
        message: 'Just scanned — wait a moment before scanning again.' });
    }

    // Alternate from the last punch: after an IN the next tap is OUT; with no punch yet, or after an
    // OUT, the next tap is IN (start of day / return from break).
    const punchType = (latest && latest.punch_type === 'in') ? 'out' : 'in';
    const ins = await client.query(
      `INSERT INTO attendance_punches (person_id, punch_type, station_id, source)
       VALUES ($1, $2, $3, 'station_scan')
       RETURNING punch_type, punched_at`,
      [person.id, punchType, stationId]
    );
    await client.query('COMMIT');
    const punch = ins.rows[0];
    // Advisory grace-allowance notice for the station. Computed AFTER the commit and wrapped so it can
    // never cost anyone their punch: a failure here logs and returns no notice rather than rolling
    // back a legitimate clock-in for the sake of a notification. (It must be outside the transaction
    // for that to hold — a failed query inside one poisons it, so a caught error would still lose the
    // punch.) `!latest` is what makes this the day's FIRST tap rather than a return from a break.
    let notice = null;
    try {
      notice = await maybeGraceNotice({ person, punch, firstTapOfDay: !latest });
    } catch (e) { console.error('[grace-notice] skipped:', e.message); }
    res.json({ ok: true, punch_type: punch.punch_type, punched_at: punch.punched_at,
      person: { id: person.id, name: person.full_name, position: person.position, photo: person.photo_url },
      ...(notice ? { notice } : {}) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Station: today's punches at THIS station (for the on-screen list). Local-day scoped.
app.get('/api/attendance/today', requireRole(['station']), async (req, res) => {
  try {
    const result = await query(
      `SELECT ap.id, ap.punch_type, ap.punched_at, p.full_name, p.position, p.photo_url
         FROM attendance_punches ap
         JOIN persons p ON p.id = ap.person_id
        WHERE ap.station_id = $1
          AND (ap.punched_at AT TIME ZONE 'Asia/Manila')::date = (NOW() AT TIME ZONE 'Asia/Manila')::date
        ORDER BY ap.punched_at DESC
        LIMIT 100`,
      [req.user.stationId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ===== Attendance module — Phase 2: daily sheet (computed from punches) =====
// Rebuild the attendance_days roll-up for [startDate, endDate] (inclusive, local Manila days)
// straight from the immutable attendance_punches. This is idempotent — re-running produces the
// same rows — and never touches a row where is_locked = true (a locked pay period is frozen).
// It ONLY creates rows for person+day combinations that actually have a punch; absent days are
// not fabricated (that needs a work calendar, a later phase). No payroll math happens here:
// worked_minutes is just the plain span last_out − first_in when both exist, else NULL.
//
//   status: 'complete'   → has both an IN and an OUT
//           'no_out'     → has an IN but no OUT   (flag: missing_out)
//           'incomplete' → has an OUT but no IN   (flag: missing_in — a data anomaly)
//
// FIELD-LEVEL PINNING: an existing row's PINNED fields (attendance_days.adjusted_fields, a subset of
// {'first_in','last_out','status'}) keep their admin-set value; UN-pinned fields take the punch-derived
// value. So a manual fix (e.g. a missing morning IN) and a later real scan (the evening OUT) coexist on
// one day — the pinned IN holds while the OUT attaches from the punch, and worked_minutes/status/flags
// are re-derived from the MERGED times. A row with no pins behaves exactly as before (full punch
// rebuild). Locked rows are still never touched. Break minutes for a pinned (hand-touched) day stay 0 —
// the break second pass below only runs on rows with no pins (is_adjusted = false).
//
// Returns the number of day-rows built/updated. startDate/endDate are 'YYYY-MM-DD' strings.
async function rebuildAttendanceDays(startDate, endDate) {
  // Merged time = pinned field keeps the stored admin value, else takes the punch-derived (EXCLUDED)
  // value. worked/status/flags are re-derived from these merged values (repeated inline because a
  // Postgres UPDATE SET clause cannot reference a sibling SET target). Status is itself pinnable.
  const MERGED_IN  = `CASE WHEN attendance_days.adjusted_fields @> ARRAY['first_in']::text[] THEN attendance_days.first_in ELSE EXCLUDED.first_in END`;
  const MERGED_OUT = `CASE WHEN attendance_days.adjusted_fields @> ARRAY['last_out']::text[] THEN attendance_days.last_out ELSE EXCLUDED.last_out END`;
  const result = await query(
    `INSERT INTO attendance_days (person_id, work_date, first_in, last_out, worked_minutes, status, flags, adjusted_fields)
     SELECT
       agg.person_id,
       agg.work_date,
       agg.first_in,
       agg.last_out,
       CASE WHEN agg.first_in IS NOT NULL AND agg.last_out IS NOT NULL AND agg.last_out > agg.first_in
            THEN ROUND(EXTRACT(EPOCH FROM (agg.last_out - agg.first_in)) / 60.0)::int
            ELSE NULL END,
       CASE WHEN agg.first_in IS NOT NULL AND agg.last_out IS NOT NULL THEN 'complete'
            WHEN agg.first_in IS NOT NULL AND agg.last_out IS NULL     THEN 'no_out'
            ELSE 'incomplete' END,
       CASE WHEN agg.first_in IS NOT NULL AND agg.last_out IS NULL THEN '["missing_out"]'::jsonb
            WHEN agg.first_in IS NULL                              THEN '["missing_in"]'::jsonb
            ELSE '[]'::jsonb END,
       '{}'::text[]
     FROM (
       SELECT
         person_id,
         (punched_at AT TIME ZONE 'Asia/Manila')::date AS work_date,
         MIN(punched_at) FILTER (WHERE punch_type = 'in')  AS first_in,
         MAX(punched_at) FILTER (WHERE punch_type = 'out') AS last_out
       FROM attendance_punches
       WHERE voided_at IS NULL
         AND (punched_at AT TIME ZONE 'Asia/Manila')::date BETWEEN $1 AND $2
       GROUP BY person_id, (punched_at AT TIME ZONE 'Asia/Manila')::date
     ) agg
     ON CONFLICT (person_id, work_date) DO UPDATE SET
       first_in       = ${MERGED_IN},
       last_out       = ${MERGED_OUT},
       worked_minutes = CASE WHEN ${MERGED_IN} IS NOT NULL AND ${MERGED_OUT} IS NOT NULL AND ${MERGED_OUT} > ${MERGED_IN}
                             THEN ROUND(EXTRACT(EPOCH FROM (${MERGED_OUT} - ${MERGED_IN})) / 60.0)::int
                             ELSE NULL END,
       status         = CASE WHEN attendance_days.adjusted_fields @> ARRAY['status']::text[] THEN attendance_days.status
                             WHEN ${MERGED_IN} IS NOT NULL AND ${MERGED_OUT} IS NOT NULL THEN 'complete'
                             WHEN ${MERGED_IN} IS NOT NULL AND ${MERGED_OUT} IS NULL     THEN 'no_out'
                             ELSE 'incomplete' END,
       flags          = CASE WHEN ${MERGED_IN} IS NOT NULL AND ${MERGED_OUT} IS NULL THEN '["missing_out"]'::jsonb
                             WHEN ${MERGED_IN} IS NULL                                THEN '["missing_in"]'::jsonb
                             ELSE '[]'::jsonb END,
       updated_at     = NOW()
     WHERE attendance_days.is_locked = false`,
    [startDate, endDate]
  );

  // Second pass: per-day unpaid personal-business break minutes from the middle OUT→IN taps (shared
  // :15/:30/:00 rounding + free lunch). Computed here so a normal 2-tap day stays exactly as before
  // (no middle pair → 0) and the payroll compute can just read attendance_days.break_minutes. Written
  // only to rows with NO pins (is_adjusted = false, now a derived flag ⇔ adjusted_fields is empty):
  // a hand-touched day is a single admin IN/OUT span, so its break stays 0 (the adjust endpoint zeroes
  // it) — matching the BREAK RULE that any pinned time field means break_minutes = 0 / breaks = [].
  const st = (await query(`SELECT lunch_start, lunch_end FROM payroll_settings WHERE id = 1`)).rows[0] || {};
  const lunchStart = hhmmToMin(st.lunch_start || '12:00'), lunchEnd = hhmmToMin(st.lunch_end || '13:00');
  const punches = await query(
    `SELECT person_id,
            to_char((punched_at AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD') AS d,
            punch_type,
            EXTRACT(EPOCH FROM ((punched_at AT TIME ZONE 'Asia/Manila')::time)) / 60 AS min
       FROM attendance_punches
      WHERE voided_at IS NULL
        AND (punched_at AT TIME ZONE 'Asia/Manila')::date BETWEEN $1 AND $2
      ORDER BY person_id, punched_at ASC`,
    [startDate, endDate]
  );
  const groups = new Map(); // "person_id|YYYY-MM-DD" -> [{ type, min }]
  for (const p of punches.rows) {
    const key = `${p.person_id}|${p.d}`;
    const raw = Number(p.min);
    // Break docking only. A break-OUT counts as the whole minute you're on — FLOOR it (drop seconds:
    // 10:39:32 → 10:39) so the dock isn't a minute short. The return-IN keeps its nearest-minute value
    // (it is then quarter-rounded UP by breakDockMinutes, so 11:01:15 → 11:15 is unchanged). This `min`
    // is used ONLY to compute break_minutes here; first_in/last_out/worked_minutes come from the raw
    // punched_at MIN/MAX in the first pass and are untouched, as are late/undertime (from those).
    const min = p.punch_type === 'out' ? Math.floor(raw) : Math.round(raw);
    (groups.get(key) || groups.set(key, []).get(key)).push({ type: p.punch_type, min });
  }
  const pids = [], dds = [], brks = [];
  for (const [key, taps] of groups) {
    const [pid, d] = key.split('|');
    pids.push(Number(pid)); dds.push(d); brks.push(dayBreakMinutes(taps, lunchStart, lunchEnd));
  }
  if (pids.length) {
    await query(
      `UPDATE attendance_days ad SET break_minutes = v.brk, updated_at = NOW()
         FROM (SELECT unnest($1::int[]) AS person_id, unnest($2::date[]) AS work_date, unnest($3::int[]) AS brk) v
        WHERE ad.person_id = v.person_id AND ad.work_date = v.work_date
          AND ad.is_locked = false AND ad.is_adjusted = false`,
      [pids, dds, brks]
    );
  }
  return result.rowCount;
}

// Admin: (re)build the daily sheet for a date range from raw punches. Idempotent; locked rows
// are left alone. Body: { start: 'YYYY-MM-DD', end: 'YYYY-MM-DD' }.
app.post('/api/attendance/rebuild-days', requireRole(['admin']), async (req, res) => {
  const { start, end } = req.body || {};
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(start) || !isDate(end)) return res.status(400).json({ error: 'start and end must be YYYY-MM-DD dates' });
  if (start > end) return res.status(400).json({ error: 'start must be on or before end' });
  try {
    const count = await rebuildAttendanceDays(start, end);
    res.json({ ok: true, rebuilt: count, start, end });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: RE-SYNC FROM PUNCHES — the field-level-pinning safety valve. Clears ALL manual pins
// (adjusted_fields → '{}', is_adjusted → false) on the target day(s) and re-runs the rebuild, so the
// day is rebuilt purely from its raw punches — a one-click recovery for a day whose manual edits are no
// longer wanted or got tangled. Skips locked days (a locked period stays frozen). Every cleared day is
// logged to attendance_adjustments (field='resync') so the audit trail is preserved. Raw punches are
// never touched. Body: a single day by :id, or a range { start, end } on the /resync path.
async function resyncDays(rowsToClear, actorId) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    for (const r of rowsToClear) {
      await client.query(
        `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
         VALUES ($1, 'resync', $2, NULL, 'Re-sync from punches (cleared manual pins)', $3)`,
        [r.id, Array.isArray(r.adjusted_fields) ? r.adjusted_fields.join(',') : String(r.adjusted_fields || ''), actorId || null]
      );
      await client.query(
        `UPDATE attendance_days SET adjusted_fields = '{}', is_adjusted = false WHERE id = $1`, [r.id]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  } finally {
    client.release();
  }
}

app.post('/api/attendance/days/:id/resync', requireRole(['admin']), async (req, res) => {
  try {
    const dr = await query(
      `SELECT id, to_char(work_date,'YYYY-MM-DD') AS d, is_locked, adjusted_fields FROM attendance_days WHERE id = $1`,
      [req.params.id]
    );
    const day = dr.rows[0];
    if (!day) return res.status(404).json({ error: 'Day not found' });
    if (day.is_locked) return res.status(403).json({ error: 'This day is in a locked period — unlock it first.' });
    await resyncDays([day], req.user.id);
    await rebuildAttendanceDays(day.d, day.d);
    const after = await query(
      `SELECT id, to_char(work_date,'YYYY-MM-DD') AS work_date, first_in, last_out, worked_minutes, status, break_minutes, is_adjusted, adjusted_fields FROM attendance_days WHERE id = $1`,
      [req.params.id]
    );
    res.json({ ok: true, day: after.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance/resync', requireRole(['admin']), async (req, res) => {
  const { start, end } = req.body || {};
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(start) || !isDate(end)) return res.status(400).json({ error: 'start and end must be YYYY-MM-DD dates' });
  if (start > end) return res.status(400).json({ error: 'start must be on or before end' });
  try {
    const rows = await query(
      `SELECT id, adjusted_fields FROM attendance_days
        WHERE work_date BETWEEN $1 AND $2 AND is_locked = false AND cardinality(adjusted_fields) > 0`,
      [start, end]
    );
    await resyncDays(rows.rows, req.user.id);
    const count = await rebuildAttendanceDays(start, end);
    res.json({ ok: true, cleared: rows.rows.length, rebuilt: count, start, end });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: read the daily sheet for a date range (does NOT rebuild — call rebuild-days first if
// you want it fresh). Joins the person so the sheet is readable. Query: ?start=&end=.
app.get('/api/attendance/days', requireRole(['admin']), async (req, res) => {
  const { start, end } = req.query;
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(start) || !isDate(end)) return res.status(400).json({ error: 'start and end must be YYYY-MM-DD dates' });
  try {
    const result = await query(
      `SELECT ad.id, ad.person_id, ad.work_date, ad.first_in, ad.last_out, ad.worked_minutes,
              ad.status, ad.flags, ad.pay_period_id, ad.is_locked,
              p.full_name, p.department, p.position
         FROM attendance_days ad
         JOIN persons p ON p.id = ad.person_id
        WHERE ad.work_date BETWEEN $1 AND $2
        ORDER BY p.full_name ASC, ad.work_date ASC`,
      [start, end]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ===== Attendance module — Phase 3: pay periods, review sheet, corrections, lock =====
// These endpoints back BOTH the Admin dashboard AND the Accounting portal review screen, so
// they admit either an admin/owner token OR an accounting-portal token. Where the two differ:
//   • a LOCKED period is read-only for accounting; only an admin may still correct it.
// No payroll math happens anywhere here (no pesos/rates/OT/holiday/deductions) — this only
// reviews and locks the attendance sheet computed in Phase 2.
const attendanceReviewRoles = ['admin', 'accounting'];
const isAdminUser = (req) => !!req.user?.isSuperAdmin || ['admin', 'owner'].includes(req.user?.role);
const isYMD = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

// List pay periods (newest first).
app.get('/api/attendance/periods', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const result = await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date,
              status, locked_by, locked_at, payroll_finalized, created_at
         FROM pay_periods
        ORDER BY start_date DESC, id DESC`
    );
    // Read-only, auto-derived cutoff classification for display (no input): each period is either its
    // month's 1st cutoff (deducts PhilHealth/Pag-IBIG) or a 2nd cutoff (SSS only). Uses the same
    // classifyFirstCutoff rule the compute uses, so the badge matches what actually gets deducted.
    const allPeriods = result.rows.map(r => ({ id: r.id, start_date: r.start_date, end_date: r.end_date }));
    const rows = result.rows.map(r => {
      const c = classifyFirstCutoff({ id: r.id, start_date: r.start_date, end_date: r.end_date }, allPeriods);
      return { ...r, cutoff_half: c.firstCutoff ? 'first' : 'second', cutoff_month: c.month };
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Suggest dates for a NEW pay period (start / cutoff-end / payday) from the calendar + the Holidays
// tab, following Kimoel's cutoff scheme. SUGGESTION ONLY — this never creates a period; the client
// pre-fills these and they stay fully editable, and the user confirms or overrides. Query params:
//   ?after=YYYY-MM-DD  base the first suggestion on the day after this end (default: latest period's end)
//   ?count=N           return N periods chained back-to-back (1–12; default 1) — used for previews
app.get('/api/attendance/periods/suggest', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const holidaySet = new Set((await query(`SELECT to_char(holiday_date,'YYYY-MM-DD') AS d FROM holidays`)).rows.map(r => r.d));
    let after = req.query.after;
    if (!isYMD(after)) {
      const last = (await query(`SELECT to_char(end_date,'YYYY-MM-DD') AS end_date FROM pay_periods ORDER BY end_date DESC, id DESC LIMIT 1`)).rows[0];
      after = last ? last.end_date : null;
    }
    if (!after) return res.json({ basedOnEnd: null, suggestions: [], note: 'No existing pay period to base a suggestion on — enter the dates manually.' });
    const count = Math.max(1, Math.min(12, Number(req.query.count) || 1));
    const suggestions = [];
    let cursor = after;
    for (let i = 0; i < count; i++) { const s = suggestPeriodAfter(cursor, holidaySet); suggestions.push(s); cursor = s.end; }
    res.json({ basedOnEnd: after, suggestions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a pay period. Semi-monthly windows are chosen on the client (1–15, 16–end); the server
// only validates the range. Idempotent on (start,end): re-posting the same window returns it.
app.post('/api/attendance/periods', requireRole(attendanceReviewRoles), async (req, res) => {
  const { start, end } = req.body || {};
  if (!isYMD(start) || !isYMD(end)) return res.status(400).json({ error: 'start and end must be YYYY-MM-DD dates' });
  if (start > end) return res.status(400).json({ error: 'start must be on or before end' });
  try {
    const result = await query(
      `INSERT INTO pay_periods (start_date, end_date) VALUES ($1, $2)
       ON CONFLICT (start_date, end_date) DO UPDATE SET end_date = EXCLUDED.end_date
       RETURNING id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status, locked_by, locked_at, created_at`,
      [start, end]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// (Re)build the daily sheet for a period from raw punches, then stamp the period id onto the
// (still-unassigned, unlocked) days in range. Idempotent; locked/adjusted rows are left alone.
app.post('/api/attendance/periods/:id/rebuild', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const pr = await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status FROM pay_periods WHERE id = $1`,
      [req.params.id]
    );
    const period = pr.rows[0];
    if (!period) return res.status(404).json({ error: 'Pay period not found' });
    const count = await rebuildAttendanceDays(period.start_date, period.end_date);
    await query(
      `UPDATE attendance_days SET pay_period_id = $1
        WHERE work_date BETWEEN $2 AND $3 AND pay_period_id IS NULL`,
      [period.id, period.start_date, period.end_date]
    );
    res.json({ ok: true, rebuilt: count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The review sheet for a period: the period header + every punched day in range, joined to the
// person, so Finance/Admin can review in/out/hours/flags. Read-only; call rebuild to refresh.
// The sheet's data, shared by the route below and by the Attendance Sheet Excel export
// (server/listExports.js), so the file is built from the very same rows the screen gets.
async function attendanceSheetData(periodId) {
  {
    const pr = await query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date,
              status, locked_by, locked_at, payroll_finalized
         FROM pay_periods WHERE id = $1`,
      [periodId]
    );
    const period = pr.rows[0];
    if (!period) return null;
    const rows = await query(
      // ot_eligible + ot_approved back the per-day OT toggle. Sensitive pay fields (pay_rate,
      // withholding, sss/philhealth/pagibig) are deliberately NOT selected — Finance never sees them.
      `SELECT ad.id, ad.person_id, to_char(ad.work_date,'YYYY-MM-DD') AS work_date,
              ad.first_in, ad.last_out, ad.worked_minutes, ad.break_minutes, ad.status, ad.flags,
              ad.pay_period_id, ad.is_locked, ad.is_adjusted, ad.ot_approved, ad.early_ot_approved, ad.late_excused,
              ad.is_wfh, ad.break_excused,
              (SELECT COUNT(*)::int FROM attendance_punches mp
                WHERE mp.person_id = ad.person_id AND mp.source = 'manual' AND mp.voided_at IS NULL
                  AND (mp.punched_at AT TIME ZONE 'Asia/Manila')::date = ad.work_date) AS manual_punch_count,
              p.full_name, p.department, p.position, p.ot_eligible
         FROM attendance_days ad
         JOIN persons p ON p.id = ad.person_id
        WHERE ad.work_date BETWEEN $1 AND $2
        ORDER BY p.full_name ASC, ad.work_date ASC`,
      [period.start_date, period.end_date]
    );
    // Mid-day break intervals per day (each middle OUT→IN pair), so the sheet's Break column can show
    // the break-out–return times inline without a per-row punch fetch. Times are Manila HH:MM; the
    // authoritative docked total stays attendance_days.break_minutes (the frontend shows that figure).
    const punchRows = await query(
      `SELECT person_id,
              to_char((punched_at AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD') AS d,
              punch_type,
              to_char(punched_at AT TIME ZONE 'Asia/Manila', 'HH24:MI') AS t
         FROM attendance_punches
        WHERE voided_at IS NULL
          AND (punched_at AT TIME ZONE 'Asia/Manila')::date BETWEEN $1 AND $2
        ORDER BY person_id, punched_at ASC`,
      [period.start_date, period.end_date]
    );
    const breaksByKey = {};
    { // group each person-day's ordered taps; a break is any OUT immediately followed by an IN.
      let curKey = null, seq = [];
      const flush = () => {
        if (curKey === null) return;
        const arr = [];
        for (let i = 0; i + 1 < seq.length; i++) {
          if (seq[i].punch_type === 'out' && seq[i + 1].punch_type === 'in') arr.push({ out: seq[i].t, ret: seq[i + 1].t });
        }
        if (arr.length) breaksByKey[curKey] = arr;
      };
      for (const p of punchRows.rows) {
        const key = `${p.person_id}|${p.d}`;
        if (key !== curKey) { flush(); curKey = key; seq = []; }
        seq.push(p);
      }
      flush();
    }
    // is_adjusted days are authoritative from their corrected first_in/last_out — the raw punches may
    // include test/superseded taps, so we do NOT surface punch-derived breaks for them (an adjusted
    // day is a single IN/OUT span with no mid-day break). Rebuilt (non-adjusted) days show breaks.
    const rowsOut = rows.rows.map(r => ({ ...r, breaks: r.is_adjusted ? [] : (breaksByKey[`${r.person_id}|${r.work_date}`] || []) }));
    // Per-person BALE (cash advance) captured for this period, with who last set it and when, so a
    // figure that reduces someone's pay is never anonymous on the screen that shows it.
    const bale = await query('SELECT person_id, amount, updated_by, updated_at FROM payroll_bale WHERE pay_period_id = $1', [period.id]);

    // Present/Half/Absent per person, using classifyScheduledDay -- the SAME function computePayroll
    // uses to decide days_present/half_days/absent_days. This is what lets this screen show numbers
    // that will match the eventual payslip, instead of the plain "how many attendance_days rows exist"
    // count (naive_days below), which silently disagrees whenever someone has a no_out day (payroll
    // counts it as a half, not a full day), an absence (no row exists at all, so a naive count of rows
    // can't see it), or a worked Sunday/holiday (paid separately, excluded from all three buckets).
    // Read-only: nothing here writes to payroll_lines or attendance_days.
    const cSettings = (await query(`SELECT work_start, work_end, work_end_sat, late_absent_buffer_minutes FROM payroll_settings WHERE id = 1`)).rows[0] || {};
    const cStartMin = hhmmToMin(cSettings.work_start), cEndMin = hhmmToMin(cSettings.work_end), cSatEndMin = hhmmToMin(cSettings.work_end_sat || cSettings.work_end);
    const cLateAbsentBuffer = Number(cSettings.late_absent_buffer_minutes ?? 60);
    const cHolidayMap = {};
    (await query(`SELECT to_char(holiday_date,'YYYY-MM-DD') AS d, type FROM holidays WHERE holiday_date BETWEEN $1 AND $2`, [period.start_date, period.end_date])).rows
      .forEach(h => { cHolidayMap[h.d] = h.type; });
    // H1, matching computePayroll's own persons query: everyone employed for ANY part of the period.
    const cPersons = (await query(
      `SELECT id, to_char(hired_on,'YYYY-MM-DD') AS hired_on, to_char(last_day,'YYYY-MM-DD') AS last_day
         FROM persons WHERE (last_day IS NULL OR last_day >= $1) AND (hired_on IS NULL OR hired_on <= $2)`,
      [period.start_date, period.end_date])).rows;
    const cAttRows = (await query(
      `SELECT person_id, to_char(work_date,'YYYY-MM-DD') AS d,
              CASE WHEN first_in IS NULL THEN NULL ELSE ROUND(EXTRACT(EPOCH FROM ((first_in AT TIME ZONE 'Asia/Manila')::time)) / 60)::int END AS in_min,
              CASE WHEN last_out IS NULL THEN NULL ELSE ROUND(EXTRACT(EPOCH FROM ((last_out AT TIME ZONE 'Asia/Manila')::time)) / 60)::int END AS out_min
         FROM attendance_days WHERE work_date BETWEEN $1 AND $2`,
      [period.start_date, period.end_date])).rows;
    const cAttMap = {}, naiveCount = {};
    cAttRows.forEach(r => { (cAttMap[r.person_id] || (cAttMap[r.person_id] = {}))[r.d] = r; naiveCount[r.person_id] = (naiveCount[r.person_id] || 0) + 1; });
    const cDates = dateListYMD(period.start_date, period.end_date);
    const classification = cPersons.map(p => {
      let present = 0, half = 0, absent = 0;
      const pAtt = cAttMap[p.id] || {};
      for (const d of cDates) {
        if (cHolidayMap[d] || dowYMD(d) === 0) continue; // paid separately; not present/half/absent
        const row = pAtt[d];
        const inMin = row ? row.in_min : null, outMin = row ? row.out_min : null;
        const hasIN = inMin !== null;
        const dayEndMin = dowYMD(d) === 6 ? cSatEndMin : cEndMin;
        const employed = (!p.hired_on || d >= p.hired_on) && (!p.last_day || d <= p.last_day);
        const kind = classifyScheduledDay({ hasIN, inMin, outMin, latestInMin: dayEndMin - cLateAbsentBuffer, employed });
        if (kind === 'work') present++;
        else if (kind === 'no_out_half') half++;
        else if (kind === 'absent_too_late' || kind === 'absent') absent++;
      }
      return { person_id: p.id, present, half, absent, naive_days: naiveCount[p.id] || 0 };
    }).filter(c => c.present || c.half || c.absent || c.naive_days); // drop people with nothing to show

    // Scheduled dates on which NOBODY in the company has an attendance row. A whole silent day like
    // this is not just "everyone was absent" — it usually means the office was closed or the team was
    // off-site, and nothing recorded it. It matters beyond the day itself: an unworked regular holiday
    // pays only if the PRECEDING scheduled day has attendance, so one unrecorded company-wide day
    // silently denies everyone their holiday pay (which is exactly what happened on Sat 2026-08-29).
    // Future dates in an in-progress period are excluded — they are simply days that have not happened.
    const datesWithAnyAttendance = new Set(cAttRows.map(r => r.d));
    const todayManila = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const emptyDays = cDates.filter(d =>
      d <= todayManila && !cHolidayMap[d] && dowYMD(d) !== 0 && !datesWithAnyAttendance.has(d));

    return { period, rows: rowsOut, bale: bale.rows, classification, empty_days: emptyDays };
  }
}
app.get('/api/attendance/periods/:id/sheet', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const data = await attendanceSheetData(req.params.id);
    if (!data) return res.status(404).json({ error: 'Pay period not found' });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The ordered raw punch sequence for one attendance day — so admin can SEE a mid-day break
// (IN → OUT → IN → OUT …) that the first_in/last_out summary hides. ADMIN ONLY. Read-only: punches
// are immutable; this only reveals them. Times are pre-formatted to Manila HH:MM for the sheet.
app.get('/api/attendance/days/:id/punches', requireRole(['admin']), async (req, res) => {
  try {
    const dr = await query(
      `SELECT person_id, to_char(work_date,'YYYY-MM-DD') AS work_date, break_minutes, break_excused, is_locked, adjusted_fields
         FROM attendance_days WHERE id = $1`,
      [req.params.id]
    );
    const day = dr.rows[0];
    if (!day) return res.status(404).json({ error: 'Day not found' });
    // All of that person's punches on the day's LOCAL (Manila) calendar date, in scan order. VOIDED
    // manual punches are listed too (flagged), so the log shows what was added and then taken back.
    const punches = await query(
      `SELECT id, punch_type, punched_at,
              to_char(punched_at AT TIME ZONE 'Asia/Manila', 'HH24:MI') AS local_time, source,
              created_at, created_by, reason, voided_at, voided_by, void_reason
         FROM attendance_punches
        WHERE person_id = $1
          AND (punched_at AT TIME ZONE 'Asia/Manila')::date = $2
        ORDER BY punched_at ASC, id ASC`,
      [day.person_id, day.work_date]
    );
    const locked = day.is_locked || await isDateInLockedPeriod(day.work_date);
    res.json({ day_id: Number(req.params.id), person_id: day.person_id, work_date: day.work_date,
      break_minutes: day.break_minutes, break_excused: !!day.break_excused, locked,
      pinned_fields: day.adjusted_fields || [], punches: punches.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Correct a single day's first_in / last_out / status. ADMIN ONLY — Finance/Accounting is
// view-only on the sheet and can never edit attendance values (an accounting token gets 403).
// Every call writes an attendance_adjustments row (old→new, reason, who) and updates the derived
// attendance_days row — the raw punch is never touched. A time edit recomputes worked_minutes.
// Sets is_adjusted so a later rebuild won't revert it. Works on open and locked days alike.
app.post('/api/attendance/days/:id/adjust', requireRole(['admin']), async (req, res) => {
  const { field, value, reason } = req.body || {};
  if (!['first_in', 'last_out', 'times', 'status'].includes(field)) {
    return res.status(400).json({ error: "field must be 'first_in', 'last_out', 'times' or 'status'" });
  }
  const isBlank = (v) => v === null || v === '' || v === undefined;
  // 'times' carries BOTH clock times in one request, so the IN/OUT pair is validated against what the
  // day will actually BE. Sending them as two requests validated each against the other's stale stored
  // value: moving a day from 08:00-17:00 to 18:00-22:00 was refused because the new 18:00 IN was
  // compared with the OLD 17:00 OUT, and a two-field edit could half-apply when the second call failed.
  let timeEdits = null; // [{ field, value }] — every time field this request touches
  if (field === 'times') {
    const v = (value && typeof value === 'object') ? value : {};
    timeEdits = ['first_in', 'last_out']
      .filter(f => Object.prototype.hasOwnProperty.call(v, f))
      .map(f => ({ field: f, value: v[f] }));
    if (!timeEdits.length) return res.status(400).json({ error: "'times' needs first_in and/or last_out" });
  } else if (field !== 'status') {
    timeEdits = [{ field, value }];
  }
  if (timeEdits) {
    for (const e of timeEdits) {
      if (!isBlank(e.value) && Number.isNaN(new Date(e.value).getTime())) {
        return res.status(400).json({ error: 'value must be a valid timestamp or empty to clear' });
      }
    }
  } else if (!['complete', 'no_out', 'incomplete'].includes(value)) {
    return res.status(400).json({ error: "status must be 'complete', 'no_out' or 'incomplete'" });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query('SELECT * FROM attendance_days WHERE id = $1 FOR UPDATE', [req.params.id]);
    const day = dr.rows[0];
    if (!day) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Day not found' }); }
    if (day.is_locked && !isAdminUser(req)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'This pay period is locked — corrections are admin-only.' });
    }

    const auditRows = []; // one entry per field this request actually changes
    if (field === 'status') {
      auditRows.push({ field: 'status', old_value: day.status, new_value: value });
      // Pin 'status' so a later rebuild keeps this manual status instead of re-deriving it from times.
      await client.query(
        `UPDATE attendance_days
            SET status = $1,
                adjusted_fields = CASE WHEN adjusted_fields @> ARRAY['status']::text[] THEN adjusted_fields
                                       ELSE array_append(adjusted_fields, 'status') END,
                is_adjusted = true,
                updated_at = NOW()
          WHERE id = $2`,
        [value, day.id]
      );
    } else {
      // A clock-IN at or after the clock-OUT is impossible, and it fails SILENTLY: worked_minutes
      // goes NULL (guarded below) while status still reads 'complete', so the sheet shows an ordinary
      // day — but payroll sees an IN past the late cutoff and counts the day as an ABSENCE. One AM/PM
      // slip in the datetime-local picker (8:00 PM entered for 8:00 AM) cost a real present day and a
      // day's pay. Compare in Manila exactly the way the UPDATE below stores it, and refuse the pair.
      // Validate the FINAL pair — what the row will hold once this request is applied — not the
      // incoming value against a stale stored one.
      const edited = (f) => timeEdits.find(e => e.field === f);
      const inEdit = edited('first_in'), outEdit = edited('last_out');
      const conv = (await client.query(
        `SELECT CASE WHEN $1::text IS NULL THEN NULL ELSE ($1::timestamp AT TIME ZONE 'Asia/Manila') END AS in_ts,
                CASE WHEN $2::text IS NULL THEN NULL ELSE ($2::timestamp AT TIME ZONE 'Asia/Manila') END AS out_ts`,
        [inEdit && !isBlank(inEdit.value) ? inEdit.value : null,
         outEdit && !isBlank(outEdit.value) ? outEdit.value : null]
      )).rows[0];
      const finalIn = inEdit ? (isBlank(inEdit.value) ? null : conv.in_ts) : day.first_in;
      const finalOut = outEdit ? (isBlank(outEdit.value) ? null : conv.out_ts) : day.last_out;
      if (finalIn && finalOut && new Date(finalOut) <= new Date(finalIn)) {
        const hhmm = (await client.query(
          `SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Manila', 'HH24:MI') AS a,
                  to_char($2::timestamptz AT TIME ZONE 'Asia/Manila', 'HH24:MI') AS b`,
          [finalIn, finalOut])).rows[0];
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Clock-IN (${hhmm.a}) must be earlier than clock-OUT (${hhmm.b}) — check AM/PM.`,
        });
      }
      // The client sends Manila wall-clock (from a datetime-local input); interpret it in Manila.
      // FIELD-LEVEL PIN: setting a non-null value PINS this field (rebuild will keep it); CLEARING it
      // RELEASES the pin (removes it from adjusted_fields) so a later real scan can refill the field.
      for (const e of timeEdits) {
        const clearing = isBlank(e.value);
        // e.field comes from the fixed whitelist above — safe to interpolate.
        await client.query(
          `UPDATE attendance_days
              SET ${e.field} = CASE WHEN $1::text IS NULL THEN NULL
                                    ELSE ($1::timestamp AT TIME ZONE 'Asia/Manila') END,
                  adjusted_fields = CASE
                    WHEN $1::text IS NULL                               THEN array_remove(adjusted_fields, '${e.field}')
                    WHEN adjusted_fields @> ARRAY['${e.field}']::text[] THEN adjusted_fields
                    ELSE array_append(adjusted_fields, '${e.field}') END
            WHERE id = $2`,
          [clearing ? null : e.value, day.id]
        );
        auditRows.push({
          field: e.field,
          old_value: day[e.field] ? new Date(day[e.field]).toISOString() : null,
          new_value: clearing ? null : e.value,
        });
      }
      // Recompute the derived roll-up from the corrected times. worked_minutes AND the
      // status/flags must move together: adding a real OUT to a 'no_out' day has to flip it to
      // 'complete' and clear the missing_out flag (else the sheet keeps showing "No OUT" and a
      // reviewer would treat a corrected full day as a half day). Clearing a time correctly
      // reverts it (e.g. blanking OUT → 'no_out' again). Same logic as rebuildAttendanceDays, so
      // an adjusted day and a rebuilt day agree; is_adjusted (set above) keeps rebuild off it.
      await client.query(
        `UPDATE attendance_days
            SET worked_minutes = CASE WHEN first_in IS NOT NULL AND last_out IS NOT NULL AND last_out > first_in
                                      THEN ROUND(EXTRACT(EPOCH FROM (last_out - first_in)) / 60.0)::int
                                      ELSE NULL END,
                status = CASE WHEN adjusted_fields @> ARRAY['status']::text[] THEN status
                              WHEN first_in IS NOT NULL AND last_out IS NOT NULL THEN 'complete'
                              WHEN first_in IS NOT NULL AND last_out IS NULL     THEN 'no_out'
                              ELSE 'incomplete' END,
                flags = CASE WHEN first_in IS NOT NULL AND last_out IS NULL THEN '["missing_out"]'::jsonb
                             WHEN first_in IS NULL                          THEN '["missing_in"]'::jsonb
                             ELSE '[]'::jsonb END,
                -- A manual time correction makes the row a single IN/OUT span — there is no mid-day
                -- break in that representation, so drop any punch-derived break (a pinned day is skipped
                -- by the rebuild break pass, so this stays 0 and payroll won't dock a removed/test break).
                break_minutes = 0,
                -- Keep is_adjusted as the derived compat flag: true ⇔ at least one field is pinned.
                is_adjusted = (cardinality(adjusted_fields) > 0),
                updated_at = NOW()
          WHERE id = $1`,
        [day.id]
      );
    }
    for (const a of auditRows) {
      await client.query(
        `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [day.id, a.field, a.old_value, a.new_value, reason || null, req.user.id]
      );
    }
    await client.query('COMMIT');
    const updated = await query(
      `SELECT ad.id, ad.person_id, to_char(ad.work_date,'YYYY-MM-DD') AS work_date,
              ad.first_in, ad.last_out, ad.worked_minutes, ad.status, ad.flags,
              ad.pay_period_id, ad.is_locked, ad.is_adjusted, p.full_name, p.department, p.position
         FROM attendance_days ad JOIN persons p ON p.id = ad.person_id WHERE ad.id = $1`,
      [day.id]
    );
    res.json(updated.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Phase 4a: toggle a day's OT approval. ADMIN ONLY (Finance is view-only). This is an
// authorization flag, not a correction — it may be set on a locked day. The per-day toggle is the
// SOLE gate for OT pay (the permanent person.ot_eligible roster flag is no longer required), so it
// can be set on any person's day. No OT pay is computed here; the change is logged like an adjustment.
app.post('/api/attendance/days/:id/ot', requireRole(['admin']), async (req, res) => {
  const approved = !!(req.body && req.body.approved);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query(
      `SELECT ad.id, ad.ot_approved FROM attendance_days ad WHERE ad.id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const day = dr.rows[0];
    if (!day) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Day not found' }); }
    const oldVal = day.ot_approved ? 'true' : 'false';
    await client.query('UPDATE attendance_days SET ot_approved = $1, updated_at = NOW() WHERE id = $2', [approved, day.id]);
    await client.query(
      `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
       VALUES ($1, 'ot_approved', $2, $3, 'OT approval toggle', $4)`,
      [day.id, oldVal, approved ? 'true' : 'false', req.user.id]
    );
    await client.query('COMMIT');
    res.json({ id: day.id, ot_approved: approved });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Phase 4b: toggle a day's EARLY OT approval — the SEPARATE pre-shift-start authorization, distinct
// from ot_approved (regular/late). ADMIN ONLY (Finance view-only). Like the regular toggle, this
// per-day flag is the SOLE gate (person.ot_eligible no longer required) and un-clamps early-in to
// paid early OT at compute; no pay is computed here. Logged.
app.post('/api/attendance/days/:id/early-ot', requireRole(['admin']), async (req, res) => {
  const approved = !!(req.body && req.body.approved);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query(
      `SELECT ad.id, ad.early_ot_approved FROM attendance_days ad WHERE ad.id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const day = dr.rows[0];
    if (!day) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Day not found' }); }
    const oldVal = day.early_ot_approved ? 'true' : 'false';
    await client.query('UPDATE attendance_days SET early_ot_approved = $1, updated_at = NOW() WHERE id = $2', [approved, day.id]);
    await client.query(
      `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
       VALUES ($1, 'early_ot_approved', $2, $3, 'Early OT approval toggle', $4)`,
      [day.id, oldVal, approved ? 'true' : 'false', req.user.id]
    );
    await client.query('COMMIT');
    res.json({ id: day.id, early_ot_approved: approved });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Toggle a day's "Excuse Late" flag — an AUTHORIZED late start. ADMIN ONLY (Finance view-only).
// Like the OT toggles this is an authorization flag, not a correction: it may be set on any day
// (including a locked one), moves no pay here, and is logged like an adjustment. At compute time a
// late-excused day pays the full daily rate with NO late penalty (the real IN/OUT stay on record).
app.post('/api/attendance/days/:id/excuse-late', requireRole(['admin']), async (req, res) => {
  const excused = !!(req.body && req.body.excused);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query(
      `SELECT ad.id, ad.late_excused FROM attendance_days ad WHERE ad.id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const day = dr.rows[0];
    if (!day) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Day not found' }); }
    const oldVal = day.late_excused ? 'true' : 'false';
    await client.query('UPDATE attendance_days SET late_excused = $1, updated_at = NOW() WHERE id = $2', [excused, day.id]);
    await client.query(
      `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
       VALUES ($1, 'late_excused', $2, $3, 'Excuse Late toggle', $4)`,
      [day.id, oldVal, excused ? 'true' : 'false', req.user.id]
    );
    await client.query('COMMIT');
    res.json({ id: day.id, late_excused: excused });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Toggle a day's "Excuse Break" flag -- waives that day's personal-break DEDUCTION. ADMIN ONLY. The
// twin of Excuse Late with one deliberate difference: it is refused on a locked day (frozen pay is
// not changed behind a lock; unlock, set it, recompute). The punches, the break minutes and the
// break shown on the sheet stay exactly as recorded -- payroll just does not charge for them.
app.post('/api/attendance/days/:id/excuse-break', requireRole(['admin']), async (req, res) => {
  const excused = !!(req.body && req.body.excused);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query(
      `SELECT ad.id, ad.break_excused, ad.is_locked, to_char(ad.work_date,'YYYY-MM-DD') AS d
         FROM attendance_days ad WHERE ad.id = $1 FOR UPDATE`, [req.params.id]);
    const day = dr.rows[0];
    if (!day) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Day not found' }); }
    if (day.is_locked || await isDateInLockedPeriod(day.d)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'This day is in a locked pay period — unlock it first.' });
    }
    const oldVal = day.break_excused ? 'true' : 'false';
    await client.query('UPDATE attendance_days SET break_excused = $1, updated_at = NOW() WHERE id = $2', [excused, day.id]);
    await client.query(
      `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
       VALUES ($1, 'break_excused', $2, $3, 'Excuse Break toggle', $4)`,
      [day.id, oldVal, excused ? 'true' : 'false', req.user.id]
    );
    await client.query('COMMIT');
    res.json({ id: day.id, break_excused: excused });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// True when a (Manila) calendar date falls inside any LOCKED pay period.
async function isDateInLockedPeriod(ymd) {
  const r = await query(
    `SELECT 1 FROM pay_periods WHERE status = 'locked' AND $1::date BETWEEN start_date AND end_date LIMIT 1`, [ymd]);
  return r.rowCount > 0;
}

// ADD A MISSED SCAN. ADMIN ONLY. Inserts a punch marked source = 'manual' (who/when/why) into the
// SAME attendance_punches log the scanner writes to, then rebuilds that one day. Because the rebuild
// reads scanner + manual punches together, the normal break / OT / late rules apply to the result --
// the alternative (overwriting first_in/last_out) pins the day and forces break = 0.
//
// DIRECTION: the rebuild never GUESSES IN vs OUT. The alternate-tap guess happens exactly once, in the
// scan endpoint at the moment a card is tapped, and the answer is STORED in punch_type. Everything
// after reads that stored value (first_in = earliest 'in', last_out = latest 'out', a break = an 'out'
// immediately followed by an 'in'). A manual punch carries the admin's explicit direction in that same
// column, so it wins by construction. The response reports whether the day's sequence still alternates.
//
// A day whose IN/OUT are PINNED (hand-overwritten earlier) ignores punches for those fields, so the
// request is refused (409 code 'pinned') unless release_pins is sent -- which clears the pins first,
// logged, exactly as the Re-sync button does. Refused outright on a locked day or a future time.
app.post('/api/attendance/punches/manual', requireRole(['admin']), async (req, res) => {
  const b = req.body || {};
  const personId = Number(b.person_id);
  const workDate = String(b.work_date || '').trim();
  const time = String(b.time || '').trim();
  const punchType = String(b.punch_type || '').toLowerCase();
  const reason = String(b.reason || '').trim();
  if (!Number.isInteger(personId) || personId <= 0) return res.status(400).json({ error: 'person_id is required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return res.status(400).json({ error: 'work_date must be YYYY-MM-DD' });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ error: 'time must be HH:MM (24-hour, Manila)' });
  if (!['in', 'out'].includes(punchType)) return res.status(400).json({ error: "punch_type must be 'in' or 'out'" });
  if (!reason) return res.status(400).json({ error: 'A reason is required for a manual punch' });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const pr = await client.query('SELECT id FROM persons WHERE id = $1', [personId]);
    if (!pr.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Person not found' }); }
    const dr = await client.query(
      `SELECT id, is_locked, adjusted_fields FROM attendance_days WHERE person_id = $1 AND work_date = $2 FOR UPDATE`,
      [personId, workDate]);
    const day = dr.rows[0];
    if ((day && day.is_locked) || await isDateInLockedPeriod(workDate)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'This day is in a locked pay period — unlock it first.' });
    }
    const chk = (await client.query(
      `SELECT (($1::date + $2::time) AT TIME ZONE 'Asia/Manila') > NOW() AS future,
              EXISTS (SELECT 1 FROM attendance_punches
                       WHERE person_id = $3 AND voided_at IS NULL AND punch_type = $4
                         AND punched_at = (($1::date + $2::time) AT TIME ZONE 'Asia/Manila')) AS dup`,
      [workDate, time, personId, punchType])).rows[0];
    if (chk.future) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'That time is in the future.' }); }
    if (chk.dup) { await client.query('ROLLBACK'); return res.status(409).json({ error: `There is already an ${punchType.toUpperCase()} punch at ${time}.` }); }

    const pins = day && Array.isArray(day.adjusted_fields) ? day.adjusted_fields : [];
    if (pins.length && !b.release_pins) {
      await client.query('ROLLBACK');
      return res.status(409).json({ code: 'pinned', pinned_fields: pins,
        error: `This day's ${pins.join(' / ')} was set by hand, and a hand-set time overrides punches (and forces break to 0). Release those pins to let the punches count.` });
    }
    if (pins.length) {
      await client.query(
        `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
         VALUES ($1, 'resync', $2, NULL, $3, $4)`,
        [day.id, pins.join(','), `Pins released to add a missed scan: ${reason}`, req.user.id]);
      await client.query(`UPDATE attendance_days SET adjusted_fields = '{}', is_adjusted = false WHERE id = $1`, [day.id]);
    }
    const ins = (await client.query(
      `INSERT INTO attendance_punches (person_id, punch_type, punched_at, source, created_by, reason)
       VALUES ($1, $2, (($3::date + $4::time) AT TIME ZONE 'Asia/Manila'), 'manual', $5, $6)
       RETURNING id`,
      [personId, punchType, workDate, time, String(req.user.id), reason])).rows[0];
    if (day) {
      await client.query(
        `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
         VALUES ($1, 'manual_punch', NULL, $2, $3, $4)`,
        [day.id, `${punchType} ${time}`, reason, req.user.id]);
    }
    await client.query('COMMIT');
    await rebuildAttendanceDays(workDate, workDate);
    res.json(await manualPunchResult(personId, workDate, ins.id));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// The day row + whether its live punch sequence still alternates IN/OUT, for the response to a manual
// punch add/void. A broken alternation is allowed (the admin is explicit) but never silent.
async function manualPunchResult(personId, workDate, punchId) {
  const d = (await query(
    `SELECT ad.id, to_char(ad.work_date,'YYYY-MM-DD') AS work_date, ad.first_in, ad.last_out, ad.worked_minutes,
            ad.break_minutes, ad.status, ad.is_adjusted, ad.break_excused
       FROM attendance_days ad WHERE ad.person_id = $1 AND ad.work_date = $2`, [personId, workDate])).rows[0] || null;
  const seq = (await query(
    `SELECT punch_type FROM attendance_punches
      WHERE person_id = $1 AND voided_at IS NULL AND (punched_at AT TIME ZONE 'Asia/Manila')::date = $2
      ORDER BY punched_at ASC, id ASC`, [personId, workDate])).rows.map(r => r.punch_type);
  let alternates = true;
  for (let i = 0; i < seq.length; i++) if (seq[i] !== (i % 2 === 0 ? 'in' : 'out')) alternates = false;
  return { ok: true, punch_id: punchId, day: d, sequence: seq, sequence_ok: alternates && seq.length % 2 === 0 };
}

// VOID a manual punch (never delete). ADMIN ONLY. Scanner punches are immutable and refuse this. The
// punch stays in the log, flagged voided with who/when/why, and every reader skips it from then on.
app.post('/api/attendance/punches/:id/void', requireRole(['admin']), async (req, res) => {
  const reason = String((req.body && req.body.reason) || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void a manual punch' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const pr = await client.query(
      `SELECT id, person_id, punch_type, source, voided_at,
              to_char(punched_at AT TIME ZONE 'Asia/Manila','YYYY-MM-DD') AS d,
              to_char(punched_at AT TIME ZONE 'Asia/Manila','HH24:MI') AS t
         FROM attendance_punches WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const p = pr.rows[0];
    if (!p) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Punch not found' }); }
    if (p.source !== 'manual') { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Scanner punches are never changed — only a manual punch can be voided.' }); }
    if (p.voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'That punch is already voided.' }); }
    const dr = await client.query(`SELECT id, is_locked FROM attendance_days WHERE person_id = $1 AND work_date = $2 FOR UPDATE`, [p.person_id, p.d]);
    const day = dr.rows[0];
    if ((day && day.is_locked) || await isDateInLockedPeriod(p.d)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'This day is in a locked pay period — unlock it first.' });
    }
    await client.query(`UPDATE attendance_punches SET voided_at = NOW(), voided_by = $2, void_reason = $3 WHERE id = $1`,
      [p.id, String(req.user.id), reason]);
    if (day) {
      await client.query(
        `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
         VALUES ($1, 'manual_punch', $2, NULL, $3, $4)`,
        [day.id, `${p.punch_type} ${p.t}`, `Voided: ${reason}`, req.user.id]);
    }
    await client.query('COMMIT');
    await rebuildAttendanceDays(p.d, p.d);
    // The rebuild only visits days that still have a punch. If voiding emptied the day, blank the
    // un-pinned roll-up so it does not keep reporting a time that no punch supports any more.
    const left = await query(
      `SELECT 1 FROM attendance_punches WHERE person_id = $1 AND voided_at IS NULL
          AND (punched_at AT TIME ZONE 'Asia/Manila')::date = $2 LIMIT 1`, [p.person_id, p.d]);
    if (!left.rowCount) {
      await query(
        `UPDATE attendance_days SET first_in = NULL, last_out = NULL, worked_minutes = NULL, status = 'incomplete',
                flags = '["missing_in"]'::jsonb, break_minutes = 0, updated_at = NOW()
          WHERE person_id = $1 AND work_date = $2 AND is_locked = false AND cardinality(adjusted_fields) = 0`,
        [p.person_id, p.d]);
    }
    res.json(await manualPunchResult(p.person_id, p.d, p.id));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Record a WORK-FROM-HOME day. ADMIN ONLY (Finance view-only), and the ONLY endpoint that can bring
// an attendance_days row into existence outside a station scan — rebuild builds rows strictly from
// attendance_punches, so an off-site day otherwise has no row and the person reads as ABSENT.
//
// Two shapes, deliberately different:
//   • No row yet  → CREATE one at the configured shift times for that weekday. This is the case that
//     matters: it is what gives the day a first_in, which is all an unworked regular holiday's
//     eligibility check looks for on the preceding scheduled day.
//   • Row exists  → only raise the flag. Real scan times are never overwritten by this endpoint;
//     correcting times stays the /adjust endpoint's job.
//
// first_in/last_out are PINNED so the day survives intact if that person later turns out to have a
// stray punch on the same date (a rebuild would otherwise merge a partial punch set in and could
// blank first_in, silently re-creating the absence this exists to prevent). 'status' is deliberately
// NOT pinned — it should always stay derived from the times, and pinning it would let a later time
// edit leave the row reading 'complete' with no IN.
app.post('/api/attendance/days/wfh', requireRole(['admin']), async (req, res) => {
  const personId = Number(req.body && req.body.person_id);
  const workDate = String((req.body && req.body.work_date) || '').trim();
  const reason = String((req.body && req.body.reason) || '').trim();
  if (!Number.isInteger(personId) || personId <= 0) return res.status(400).json({ error: 'person_id is required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return res.status(400).json({ error: 'work_date must be YYYY-MM-DD' });
  if (!reason) return res.status(400).json({ error: 'A reason is required for a work-from-home day' });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const person = (await client.query(
      `SELECT id, full_name, to_char(hired_on,'YYYY-MM-DD') AS hired_on, to_char(last_day,'YYYY-MM-DD') AS last_day
         FROM persons WHERE id = $1`, [personId])).rows[0];
    if (!person) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Person not found' }); }
    // Never vouch for a day outside someone's employment window — payroll treats those as
    // 'not_employed', so a WFH row there would be an unpayable orphan.
    if ((person.hired_on && workDate < person.hired_on) || (person.last_day && workDate > person.last_day)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `${person.full_name} was not employed on ${workDate}.` });
    }

    const existing = (await client.query(
      'SELECT * FROM attendance_days WHERE person_id = $1 AND work_date = $2::date FOR UPDATE',
      [personId, workDate])).rows[0];

    if (existing) {
      if (!existing.is_wfh) {
        await client.query('UPDATE attendance_days SET is_wfh = true, updated_at = NOW() WHERE id = $1', [existing.id]);
        await client.query(
          `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
           VALUES ($1, 'is_wfh', 'false', 'true', $2, $3)`, [existing.id, reason, req.user.id]);
      }
      await client.query('COMMIT');
      return res.json({ id: existing.id, person_id: personId, work_date: workDate, is_wfh: true, created: false });
    }

    const s = (await client.query(
      'SELECT work_start, work_end, work_end_sat FROM payroll_settings WHERE id = 1')).rows[0] || {};
    const meta = (await client.query(
      `SELECT EXTRACT(DOW FROM $1::date)::int AS dow,
              (SELECT id     FROM pay_periods WHERE $1::date BETWEEN start_date AND end_date ORDER BY id DESC LIMIT 1) AS period_id,
              (SELECT status FROM pay_periods WHERE $1::date BETWEEN start_date AND end_date ORDER BY id DESC LIMIT 1) AS period_status`,
      [workDate])).rows[0];
    const startHHMM = s.work_start || '08:00';
    const endHHMM = (meta.dow === 6 ? (s.work_end_sat || s.work_end) : s.work_end) || '17:00';

    const created = (await client.query(
      `INSERT INTO attendance_days
         (person_id, work_date, first_in, last_out, worked_minutes, status, flags, break_minutes,
          is_wfh, is_adjusted, adjusted_fields, pay_period_id, is_locked, updated_at)
       VALUES ($1, $2::date,
               ($3::timestamp AT TIME ZONE 'Asia/Manila'),
               ($4::timestamp AT TIME ZONE 'Asia/Manila'),
               ROUND(EXTRACT(EPOCH FROM (($4::timestamp AT TIME ZONE 'Asia/Manila')
                                       - ($3::timestamp AT TIME ZONE 'Asia/Manila'))) / 60.0)::int,
               'complete', '[]'::jsonb, 0,
               true, true, ARRAY['first_in','last_out']::text[], $5, $6, NOW())
       RETURNING id, worked_minutes`,
      [personId, workDate, `${workDate}T${startHHMM}`, `${workDate}T${endHHMM}`,
       meta.period_id || null, meta.period_status === 'locked']
    )).rows[0];

    await client.query(
      `INSERT INTO attendance_adjustments (day_id, field, old_value, new_value, reason, adjusted_by)
       VALUES ($1, 'wfh_day', NULL, $2, $3, $4)`,
      [created.id, `${startHHMM}-${endHHMM}`, reason, req.user.id]);
    await client.query('COMMIT');
    res.json({ id: created.id, person_id: personId, work_date: workDate, is_wfh: true, created: true,
      first_in: startHHMM, last_out: endHHMM, worked_minutes: created.worked_minutes });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Phase 4a: set a person's BALE (cash advance) for a period. ADMIN or ACCOUNTING — the accountant
// now runs payroll and approves the cash advances, so she enters them here; admin keeps exactly the
// access it always had, this only widens the gate. Upsert on (period, person). Blank clears it.
// Stored only — computePayroll deducts it, unchanged by this endpoint.
//
// Every change is logged to payroll_bale_adjustments (old -> new, who, when), in the SAME
// transaction as the value, so a stored amount can never exist without its trail. The reason why
// this got an audit log and a pay rate did not: a BALE is subtracted from net pay, so an error here
// is money somebody does not take home, and more than one person can now type it.
app.put('/api/attendance/periods/:id/bale/:personId', requireRole(attendanceReviewRoles), async (req, res) => {
  const amount = normalizePayRate(req.body ? req.body.amount : null);
  if (amount === INVALID_PAY) return res.status(400).json({ error: 'amount must be a non-negative number or blank' });
  // Optional free-text note. No field sends one today (the entry is a bare inline number input);
  // the column exists so a note can be captured later without another migration.
  const reason = req.body && typeof req.body.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : null;
  const client = await getClient();
  try {
    await client.query('BEGIN');
    // Lock the existing row first. Without FOR UPDATE a concurrent save could land between this
    // read and the upsert below, and the log would record a transition that never happened.
    const prev = (await client.query(
      `SELECT amount FROM payroll_bale WHERE pay_period_id = $1 AND person_id = $2 FOR UPDATE`,
      [req.params.id, req.params.personId]
    )).rows[0];
    const oldAmount = prev ? prev.amount : null;
    const r = await client.query(
      `INSERT INTO payroll_bale (pay_period_id, person_id, amount, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (pay_period_id, person_id) DO UPDATE
         SET amount = EXCLUDED.amount, updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING pay_period_id, person_id, amount, updated_by, updated_at`,
      [req.params.id, req.params.personId, amount, req.user.id]
    );
    // Only a real change is an event. The input saves on blur, so tabbing through a field without
    // touching it would otherwise file a log entry and bury the changes that matter. Compared as
    // numbers because the stored value comes back as a string ('2000.00'), with null = not set.
    const unchanged = oldAmount === null || oldAmount === undefined
      ? amount === null
      : (amount !== null && Number(oldAmount) === Number(amount));
    if (!unchanged) {
      await client.query(
        `INSERT INTO payroll_bale_adjustments (pay_period_id, person_id, old_amount, new_amount, reason, changed_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [req.params.id, req.params.personId, oldAmount, amount, reason, req.user.id]
      );
    }
    await client.query('COMMIT');
    res.json(r.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// The BALE change trail for a period: who set what, from what, when. Readable by both roles that
// can now write it, so the log is not write-only data that needs a database console to see.
app.get('/api/attendance/periods/:id/bale-history', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const r = await query(
      `SELECT a.id, a.person_id, p.full_name, a.old_amount, a.new_amount, a.reason, a.changed_by, a.changed_at
         FROM payroll_bale_adjustments a
         LEFT JOIN persons p ON p.id = a.person_id
        WHERE a.pay_period_id = $1
        ORDER BY a.changed_at DESC, a.id DESC`,
      [req.params.id]
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A day's correction history (for the "edited" trail on the review sheet).
app.get('/api/attendance/days/:id/adjustments', requireRole(attendanceReviewRoles), async (req, res) => {
  try {
    const result = await query(
      `SELECT id, field, old_value, new_value, reason, adjusted_by, adjusted_at
         FROM attendance_adjustments WHERE day_id = $1 ORDER BY adjusted_at DESC, id DESC`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lock a pay period: freeze every day in its range (is_locked = true, stamped with the period id)
// and mark the period locked with who/when. After this the Finance view is read-only; only an
// admin may still correct a day (which stays logged). Available to both admin and accounting.
app.post('/api/attendance/periods/:id/lock', requireRole(attendanceReviewRoles), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const pr = await client.query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status
         FROM pay_periods WHERE id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const period = pr.rows[0];
    if (!period) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Pay period not found' }); }
    await client.query(
      `UPDATE attendance_days SET is_locked = true, pay_period_id = $1 WHERE work_date BETWEEN $2 AND $3`,
      [period.id, period.start_date, period.end_date]
    );
    const upd = await client.query(
      `UPDATE pay_periods SET status = 'locked', locked_by = $1, locked_at = NOW(), unlocked_by = NULL, unlocked_at = NULL WHERE id = $2
       RETURNING id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status, locked_by, locked_at`,
      [req.user.id, period.id]
    );
    await client.query('COMMIT');
    res.json(upd.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Unlock (re-open) a LOCKED pay period. ADMIN ONLY (accounting can lock but not re-open). Reverses
// the lock exactly: clears is_locked on the period's days so attendance can be edited and rebuild
// can run again, and flips the period back to 'open'. A FINALIZED period must be un-finalized first
// (deliberate, separately-audited step) — this endpoint refuses it rather than silently reversing an
// approved payroll. Records who unlocked it (unlocked_by/at) for the audit trail. After this the
// period behaves like any open period: rebuild, edit attendance, re-lock, recompute.
app.post('/api/attendance/periods/:id/unlock', requireRole(['admin']), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const pr = await client.query(
      `SELECT id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status, payroll_finalized
         FROM pay_periods WHERE id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const period = pr.rows[0];
    if (!period) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Pay period not found' }); }
    if (period.status !== 'locked') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'This period is not locked.' }); }
    if (period.payroll_finalized) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This payroll is finalized. Un-finalize it first (Payroll Review), then unlock.' });
    }
    // Re-open the days so rebuild/adjust treat them as an open period again. is_adjusted is left as-is
    // (manual corrections survive). pay_period_id stays so re-lock/rebuild keep the same association.
    await client.query(
      `UPDATE attendance_days SET is_locked = false WHERE work_date BETWEEN $1 AND $2 AND pay_period_id = $3`,
      [period.start_date, period.end_date, period.id]
    );
    const upd = await client.query(
      `UPDATE pay_periods SET status = 'open', unlocked_by = $1, unlocked_at = NOW(), locked_by = NULL, locked_at = NULL WHERE id = $2
       RETURNING id, to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date, status, payroll_finalized, unlocked_by, unlocked_at`,
      [req.user.id, period.id]
    );
    await client.query('COMMIT');
    res.json(upd.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// [removed] Driver delivery + driver chat endpoints — Driver Portal feature removed.

// --- ADMIN USER MANAGEMENT ENDPOINTS ---

// Get all pending employee registrations
app.get('/api/admin/employees/pending', requireAdmin, async (req, res) => {
  try {
    // Mock response if database not available
    if (!process.env.DATABASE_URL) {
      console.log('🧪 Using mock pending employees (no database)');
      
      const mockEmployees = [
        {
          id: '1',
          full_name: 'John Doe',
          email: 'john.doe@company.com',
          department: 'Engineering',
          position: 'Software Developer',
          phone: '123-456-7890',
          status: 'pending',
          created_at: new Date(Date.now() - 86400000).toISOString() // 1 day ago
        },
        {
          id: '2',
          full_name: 'Jane Smith',
          email: 'jane.smith@company.com',
          department: 'Human Resources',
          position: 'HR Specialist',
          phone: '098-765-4321',
          status: 'pending',
          created_at: new Date(Date.now() - 172800000).toISOString() // 2 days ago
        }
      ];
      
      return res.json(mockEmployees);
    }
    
    const result = await query(
      `SELECT id, full_name, email, department,
        position, phone, status, created_at
       FROM employee_accounts
       WHERE status = 'pending'
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('❌ Pending employees error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get ALL employees
app.get('/api/admin/employees', requireAdmin, async (req, res) => {
  try {
    const result = await query(
      `SELECT id, full_name, email, department,
        position, phone, status, created_at
       FROM employee_accounts
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin CREATES an employee account (replaces employee self-registration).
// Created accounts are 'approved' immediately so they can log into /production.
app.post('/api/admin/employees', requireAdmin, async (req, res) => {
  try {
    const { full_name, email, password, department, position, phone } = req.body;
    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'Name, email and password are required' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const existing = await query('SELECT id FROM employee_accounts WHERE LOWER(email) = LOWER($1)', [email]);
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(password, 10);
    const result = await query(
      `INSERT INTO employee_accounts (full_name, email, password_hash, department, position, phone, status, approved_at, approved_by)
       VALUES ($1,$2,$3,$4,$5,$6,'approved',NOW(),$7)
       RETURNING id, full_name, email, department, position, phone, status, created_at`,
      [full_name, email, hash, department || null, position || null, phone || null, req.user?.name || 'Admin']
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('employee create error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Admin updates an employee account: profile fields, activate/deactivate, optional password reset.
app.patch('/api/admin/employees/:id', requireAdmin, async (req, res) => {
  try {
    const b = req.body;
    const cols = { full_name: b.full_name, email: b.email, department: b.department, position: b.position, phone: b.phone, status: b.status };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) { if (v !== undefined) { sets.push(`${k} = $${i++}`); params.push(v === '' ? null : v); } }
    if (b.password) { sets.push(`password_hash = $${i++}`); params.push(await bcrypt.hash(b.password, 10)); }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    const r = await query(
      `UPDATE employee_accounts SET ${sets.join(', ')} WHERE id = $${params.length}
       RETURNING id, full_name, email, department, position, phone, status, created_at`,
      params
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Employee not found' });
    res.json(r.rows[0]);
  } catch (err) {
    console.error('employee update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Approve or reject employee
app.put('/api/admin/employees/:id/review', requireAdmin, async (req, res) => {
  try {
    const { status, reviewed_by } = req.body;
console.log(`🔍 Employee review request: ID=${req.params.id}, status=${status}, reviewed_by=${reviewed_by}`);
    
    // Mock response if database not available
    if (!process.env.DATABASE_URL) {
      console.log('🧪 Using mock employee review (no database)');
      
      // Simulate processing delay
      await new Promise(resolve => setTimeout(resolve, 500));
      
      const mockEmployee = {
        id: req.params.id,
        full_name: 'Mock Employee',
        email: 'employee@test.com',
        department: 'IT',
        position: 'Developer',
        phone: '123-456-7890',
        status: status,
        approved_at: new Date().toISOString(),
        approved_by: reviewed_by,
        created_at: new Date().toISOString()
      };
      
      console.log(`✅ Mock employee review completed: ${mockEmployee.full_name} -> ${status}`);
      return res.json(mockEmployee);
    }
    
    // First, try to update the approved_by column as text (if it was migrated)
    try {
      const result = await query(
        `UPDATE employee_accounts
         SET status=$1, approved_by=$2,
             approved_at=NOW()
         WHERE id=$3
         RETURNING id, full_name, email, department, position, phone, status, approved_at, approved_by, created_at`,
        [status, reviewed_by, req.params.id]
      );
      
      if (result.rows.length > 0) {
        console.log(`✅ Employee review completed: ${result.rows[0].full_name} -> ${status} by ${reviewed_by}`);
        return res.json(result.rows[0]);
      }
      // UPDATE matched no row → the id doesn't exist. Without this the handler
      // falls through and never responds (request hangs until proxy timeout).
      return res.status(404).json({ error: 'Employee not found' });
    } catch (textErr) {
      // If text update fails, try with integer (old schema)
      console.log('⚠️ Text update failed, trying integer approach...');
      
      // Check if employee exists first
      const checkResult = await query('SELECT * FROM employee_accounts WHERE id = $1', [req.params.id]);
      if (checkResult.rows.length === 0) {
        console.log(`❌ Employee not found: ${req.params.id}`);
        return res.status(404).json({ error: 'Employee not found' });
      }
      
      console.log(`✅ Found employee: ${checkResult.rows[0].full_name}`);
      
      // For integer schema, use the current user's ID or a default value
      const reviewerId = req.user?.userId || 1;
      
      const result = await query(
        `UPDATE employee_accounts
         SET status=$1, approved_by=$2,
             approved_at=NOW()
         WHERE id=$3
         RETURNING id, full_name, email, department, position, phone, status, approved_at, approved_by, created_at`,
        [status, reviewerId, req.params.id]
      );
      
      console.log(`✅ Employee review completed: ${result.rows[0].full_name} -> ${status} by ID ${reviewerId}`);
      res.json(result.rows[0]);
    }
  } catch (err) {
    console.error('❌ Employee review error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Permanently delete an employee account. purchase_requests.employee_id is
// ON DELETE SET NULL (history survives via employee_name), but material_requests
// has a RESTRICT FK, so null those out first inside a transaction.
app.delete('/api/admin/employees/:id', requireAdmin, async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE material_requests SET employee_id = NULL WHERE employee_id = $1', [req.params.id]);
    const r = await client.query('DELETE FROM employee_accounts WHERE id = $1', [req.params.id]);
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Employee not found' });
    }
    await client.query('COMMIT');
    res.json({ message: 'Employee deleted', id: req.params.id });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('employee delete error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ===== Admin management of the portal account tables =====
// purchasing / warehouse / accounting / sales / logistics all have the identical shape
// (full_name, email, password_hash, phone, status, signature), so they share one mount
// instead of five copies. /api/admin/employees stays hand-written — it carries extra
// department/position fields.
// Table names are hardcoded literals per call, never user input.
function mountAccountAdminRoutes(path, table, label) {
  app.get(`/api/admin/${path}`, requireAdmin, async (req, res) => {
    try {
      const result = await query(
        `SELECT id, full_name, email, phone, status, (signature IS NOT NULL) AS has_signature, created_at
         FROM ${table} ORDER BY created_at DESC`
      );
      res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post(`/api/admin/${path}`, requireAdmin, async (req, res) => {
    try {
      const { full_name, email, password, phone } = req.body;
      if (!full_name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required' });
      if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
      const existing = await query(`SELECT id FROM ${table} WHERE LOWER(email) = LOWER($1)`, [email]);
      if (existing.rows.length > 0) return res.status(400).json({ error: 'Email already registered' });
      const hash = await bcrypt.hash(password, 10);
      const result = await query(
        `INSERT INTO ${table} (full_name, email, password_hash, phone, status)
         VALUES ($1,$2,$3,$4,'approved')
         RETURNING id, full_name, email, phone, status, created_at`,
        [full_name, email, hash, phone || null]
      );
      res.status(201).json(result.rows[0]);
    } catch (err) { console.error(`${path} create error:`, err); res.status(500).json({ error: err.message }); }
  });

  app.patch(`/api/admin/${path}/:id`, requireAdmin, async (req, res) => {
    try {
      const b = req.body;
      const cols = { full_name: b.full_name, email: b.email, phone: b.phone, status: b.status };
      const sets = []; const params = []; let i = 1;
      for (const [k, v] of Object.entries(cols)) { if (v !== undefined) { sets.push(`${k} = $${i++}`); params.push(v === '' ? null : v); } }
      if (b.password) {
        if (String(b.password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
        sets.push(`password_hash = $${i++}`); params.push(await bcrypt.hash(b.password, 10));
      }
      if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
      params.push(req.params.id);
      const r = await query(
        `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${params.length}
         RETURNING id, full_name, email, phone, status, created_at`,
        params
      );
      if (!r.rows[0]) return res.status(404).json({ error: `${label} account not found` });
      res.json(r.rows[0]);
    } catch (err) { console.error(`${path} update error:`, err); res.status(500).json({ error: err.message }); }
  });

  app.delete(`/api/admin/${path}/:id`, requireAdmin, async (req, res) => {
    try {
      const r = await query(`DELETE FROM ${table} WHERE id = $1`, [req.params.id]);
      if (!r.rowCount) return res.status(404).json({ error: `${label} account not found` });
      res.json({ message: `${label} account deleted`, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
mountAccountAdminRoutes('purchasing', 'purchasing_accounts', 'Purchasing');
mountAccountAdminRoutes('warehouse', 'warehouse_accounts', 'Warehouse');
mountAccountAdminRoutes('accounting', 'accounting_accounts', 'Accounting');
mountAccountAdminRoutes('sales', 'sales_accounts', 'Sales');
mountAccountAdminRoutes('logistics', 'logistics_accounts', 'Logistics');

// [removed] Driver-account admin routes (/api/admin/drivers*) and driver message
// file upload — Driver Portal feature removed.

// Serve uploaded files (retained for any legacy attachments)
app.use('/uploads', express.static(uploadDir));


// ----- Static Frontend Serving (Production Only) -----
if (process.env.NODE_ENV === 'production') {
  console.log('=== FRONTEND STATIC SERVING SETUP ===');
  console.log('Current working directory:', process.cwd());
  console.log('Server directory:', __dirname);
  
  // Check if build was run during deployment
  console.log('=== CHECKING IF FRONTEND WAS BUILT DURING DEPLOYMENT ===');
  const buildMarker = path.join(process.cwd(), 'dist', 'index.html');
  console.log('Looking for build marker at:', buildMarker);
  
  if (fs.existsSync(buildMarker)) {
    console.log('✅ Frontend build found - build command was executed');
    // Show when it was built
    const stats = fs.statSync(buildMarker);
    console.log('Build timestamp:', stats.mtime);
  } else {
    console.error('❌ Frontend build NOT found - build command was NOT executed');
    console.error('🔧 POSSIBLE FIXES:');
    console.error('1. Update Render dashboard Build Command to: npm install && npm run build');
    console.error('2. Check if vite command is available during build');
    console.error('3. Check for build errors in Render logs');
    
    // List what's in the current directory
    console.log('Current directory contents:');
    try {
      const files = fs.readdirSync(process.cwd());
      console.log(files.slice(0, 20)); // Show first 20 files
    } catch (err) {
      console.error('Cannot list directory:', err.message);
    }
  }
  
  // Search all possible frontend directories
  const rootDir = process.cwd();
  const possiblePaths = [
    path.join(rootDir, 'client', 'dist'),
    path.join(rootDir, 'frontend', 'dist'),
    path.join(rootDir, 'dist'),
    path.join(rootDir, 'client', 'build'),
    path.join(rootDir, 'frontend', 'build'),
    path.join(rootDir, 'build')
  ];
  
  let frontendDir = null;
  console.log('Searching for frontend build directory...');
  
  for (const testPath of possiblePaths) {
    console.log(`Testing: ${testPath}`);
    if (fs.existsSync(testPath)) {
      const indexPath = path.join(testPath, 'index.html');
      if (fs.existsSync(indexPath)) {
        frontendDir = testPath;
        console.log(`✅ Found frontend directory: ${frontendDir}`);
        break;
      } else {
        console.log(`  Directory exists but no index.html`);
      }
    }
  }
  
  if (!frontendDir) {
    console.error('❌ ERROR: Could not find frontend build directory with index.html!');
    console.error('Searched paths:', possiblePaths);
    
    // Add a simple fallback route for development/debugging
    app.get('/', (req, res) => {
      res.status(404).json({ 
        error: 'Frontend not built',
        message: 'Run "npm run build" to create the frontend',
        searchedPaths: possiblePaths
      });
    });
  } else {
    console.log(`📁 Chosen frontend directory: ${frontendDir}`);
    
    // Verify index.html and list files
    const indexPath = path.join(frontendDir, 'index.html');
    console.log(`📄 Index.html exists: ${fs.existsSync(indexPath)}`);
    
    try {
      const files = fs.readdirSync(frontendDir);
      console.log(`📋 Files in frontend directory:`, files.slice(0, 10));
      
      // Check if assets folder exists
      const assetsPath = path.join(frontendDir, 'assets');
      if (fs.existsSync(assetsPath)) {
        const assetFiles = fs.readdirSync(assetsPath);
              } else {
        console.error('❌ Assets folder NOT found at:', assetsPath);
      }
    } catch (err) {
      console.error('Error reading frontend directory:', err.message);
    }

    // Serve static files - FIXED VERSION
    const distDir = path.join(process.cwd(), "dist");
    console.log(`📁 Serving static files from: ${distDir}`);
    
    // Main static serving with cache headers
    app.use(express.static(distDir, {
      maxAge: '1h',
      etag: true,
      lastModified: true,
      setHeaders: (res, path) => {
        // No cache for HTML files - always fresh
        if (path.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
        // Immutable cache for hashed JS/CSS files
        else if (path.includes('.') && (path.endsWith('.js') || path.endsWith('.css'))) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
        // Moderate cache for other assets
        else {
          res.setHeader('Cache-Control', 'public, max-age=86400'); // 1 day
        }
      }
    }));
    
    // (Removed a redundant second express.static('/assets') block and a no-op
    // pass-through logger — the main express.static(distDir) above already serves
    // /assets with the correct immutable cache headers.)

    // Version endpoint for cache busting
    app.get('/version.txt', (req, res) => {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      res.sendFile(path.join(process.cwd(), 'public', 'version.txt'));
    });

    // NOTE: the SPA fallback (app.get(/.*/)) is intentionally registered at the VERY
    // END of this file — AFTER every /api route — because Express matches routes in
    // registration order. Registered here it would shadow the CRM / work-schedule /
    // staff routes defined below this block, making them return index.html in
    // production (the "failed to load" bug). See the bottom of this file.
  }
}

// ================================================================
// CRM + Sales Pipeline + Role-based modules
// (Suppliers, Customers, Inquiries/Quotations,
//  Work Schedule, Staff Accounts). All under the global requireAuth
//  registered earlier; writes gated per the permissions matrix.
// ================================================================

// ---------- helpers ----------
const newId = (prefix) => `${prefix}-${Date.now()}-${Math.floor((Date.now() % 1000))}`;
const orNull = (v) => (v === undefined || v === '' ? null : v);

// camelCase <-> snake_case row mappers
function mapSupplier(r) {
  if (!r) return r;
  const out = {
    id: r.id, name: r.name, type: r.type, productsSupplied: r.products_supplied,
    contactPerson: r.contact_person, phone: r.phone, email: r.email, location: r.location,
    paymentTerms: r.payment_terms, priceLevel: r.price_level, reliability: r.reliability,
    lastOrdered: r.last_ordered, notes: r.notes, tin: r.tin,
    certificateFilename: r.certificate_filename ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
  // The list query selects a has_certificate flag instead of the scan itself; single-row
  // reads (SELECT *) carry the column. Only surface what the row actually contains, so a
  // list response never drags a base64 document along.
  if (r.has_certificate !== undefined) out.hasCertificate = r.has_certificate;
  else if (r.certificate_of_registration !== undefined) out.hasCertificate = !!r.certificate_of_registration;
  return out;
}
function mapCustomer(r) {
  return r && {
    id: r.id, name: r.name, type: r.type, contactPerson: r.contact_person, phone: r.phone,
    email: r.email, location: r.location, whatTheyBuy: r.what_they_buy, source: r.source,
    status: r.status, lastContact: r.last_contact, notes: r.notes,
    // Billing-Invoice fields. `?? null` rather than a bare read so a row loaded before the
    // migration (or a SELECT that predates it) reports "not set" instead of undefined, which
    // would drop the key from the JSON entirely and make the form show a stale value.
    tin: r.tin ?? null, billingAddress: r.billing_address ?? null,
    defaultPaymentTerms: r.default_payment_terms ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
// A DATE column as 'YYYY-MM-DD'. node-postgres hands DATE back as a local-midnight Date, so the LOCAL parts are the
// calendar day (reading it as UTC shifts it by a day in Manila).
const dateOnly = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v).slice(0, 10);
};
const ymdOrNullBody = (v) => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const t = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t : false;   // a real calendar day
};
function mapProject(r) {
  return r && {
    id: r.id, name: r.name, description: r.description, status: r.status,
    client: r.client, location: r.location, startDate: r.start_date, endDate: r.end_date,
    budgetAllocation: r.budget_allocation === null ? 0 : parseFloat(r.budget_allocation),
    contractPrice: r.contract_price === null || r.contract_price === undefined ? null : parseFloat(r.contract_price),
    contractPriceVat: r.contract_price_vat ?? 'inclusive',
    netProfitPercent: r.net_profit_percent === null || r.net_profit_percent === undefined ? null : parseFloat(r.net_profit_percent),
    completedAt: r.completed_at ?? null, completedBy: r.completed_by ?? null,
    targetCompletionDate: dateOnly(r.target_completion_date),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function mapFacility(r) {
  return r && {
    id: r.id, name: r.name, description: r.description, status: r.status,
    location: r.location,
    budgetAllocation: r.budget_allocation === null ? 0 : parseFloat(r.budget_allocation),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
// What a purchase order was bought FOR, read off its purchase request -- the same COALESCE the PR
// screens use (project / facility name / project_label), extended with the trading deal's name.
// Derived on every read, nothing stored. Types: project | trading | facility | trading-general (the
// 'Trading' label with no specific deal) | personal (no allocation on the PR). A PO with no PR at all
// (hand-raised) has no allocation: type and name are null, which the screens show as a dash.
// allocationKey is what the list filter matches on: '<type>:<id>' for a named target, else the type.
const PO_ALLOC_COLS = `
         COALESCE(al_p.name, al_f.name, al_t.name, pr.project_label) AS alloc_name,
         CASE WHEN al_p.id IS NOT NULL THEN 'project'
              WHEN al_f.id IS NOT NULL THEN 'facility'
              WHEN al_t.id IS NOT NULL THEN 'trading'
              WHEN LOWER(TRIM(COALESCE(pr.project_label, ''))) = 'trading' THEN 'trading-general'
              WHEN pr.id IS NOT NULL THEN 'personal' END AS alloc_type,
         COALESCE(al_p.id, al_f.id, al_t.id) AS alloc_id`;
const PO_ALLOC_JOINS = `
    LEFT JOIN projects al_p ON al_p.id = pr.project_id
    LEFT JOIN facilities al_f ON al_f.id = pr.facility_id
    LEFT JOIN tradings al_t ON al_t.id = pr.trading_id`;
function mapPoAllocation(r) {
  const type = r.alloc_type ?? null;
  return {
    allocationType: type,
    allocationName: type === null ? null : type === 'personal' ? (r.alloc_name || 'Personal use') : type === 'trading-general' ? 'Trading' : r.alloc_name,
    allocationId: r.alloc_id ?? null,
    allocationKey: type === null ? null : r.alloc_id ? `${type}:${r.alloc_id}` : type,
  };
}
function mapPurchaseRequest(r) {
  if (!r) return r;
  return {
    id: r.id, prNumber: r.pr_number, employeeId: r.employee_id, employeeName: r.employee_name,
    // project_name is the joined projects.name (or facilities.name); on a create RETURNING (no join)
    // it's absent, so fall back to project_label — keeps the Trading label consistent on create too.
    projectId: r.project_id, projectName: r.project_name ?? r.project_label ?? null, projectLabel: r.project_label ?? null,
    // Internal-facility charge (mutually exclusive with projectId). facilityName comes from the join.
    facilityId: r.facility_id ?? null, facilityName: r.facility_name ?? null,
    // Trading-deal charge, the third mutually-exclusive target. tradingName comes from the join.
    tradingId: r.trading_id ?? null, tradingName: r.trading_name ?? null,
    neededBy: r.needed_by, supplier: r.supplier, notes: r.notes,
    items: Array.isArray(r.items) ? r.items : (r.items || []),
    total: r.total === null ? 0 : parseFloat(r.total),
    // The employee's estimate is `total`; `finalTotal` is what Purchasing actually priced it
    // at (null until they raise the order). Both are kept so the gap stays visible.
    finalTotal: r.final_total === null || r.final_total === undefined ? null : parseFloat(r.final_total),
    status: r.status, withdrawn: r.withdrawn,
    reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at,
    checkedBy: r.checked_by ?? null, checkedAt: r.checked_at ?? null,
    checkedSignature: r.checked_signature ?? null,
    verifiedBy: r.verified_by ?? null, verifiedAt: r.verified_at ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function mapWithdrawalRequest(r) {
  if (!r) return r;
  return {
    id: r.id, withdrawalNumber: r.withdrawal_number ?? null,
    inventoryId: r.inventory_id, itemName: r.item_name,
    // Multi-item batch: the JSONB `items` array is authoritative. Legacy single-item rows have
    // items='[]', so synthesize a one-line array from the single columns — every consumer (receipt,
    // review, list) can then just map `items` regardless of whether the row is old or new.
    items: (Array.isArray(r.items) && r.items.length)
      ? r.items
      : ((r.inventory_id || r.item_name)
          ? [{ inventoryId: r.inventory_id, itemName: r.item_name, quantity: r.quantity === null ? 0 : parseFloat(r.quantity), unit: r.unit ?? null }]
          : []),
    quantity: r.quantity === null ? 0 : parseFloat(r.quantity), reason: r.reason,
    requestedById: r.requested_by_id, requestedByName: r.requested_by_name,
    // Set when this withdrawal is one line of a purchase-request fulfilment; null for ad-hoc.
    purchaseRequestId: r.purchase_request_id ?? null,
    prNumber: r.pr_number ?? null,
    status: r.status, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at,
    // The warehouse's release — the first of the two approvals. reviewedBy/reviewedAt above
    // are the admin's, the second one, which is what actually moves stock.
    warehouseBy: r.warehouse_by ?? null, warehouseAt: r.warehouse_at ?? null,
    deductedAt: r.deducted_at, createdAt: r.created_at, updatedAt: r.updated_at,
    unit: r.unit ?? null,
    // Section D — #5/#15: present on a logistics-origin withdrawal; drives the auto-created delivery.
    destination: r.destination ?? null,
    // Optional Job Order # the requester typed; null when they left it blank.
    jobOrderNo: r.job_order_no ?? null,
  };
}
function mapInquiry(r) {
  if (!r) return r;
  const quote = r.quote_amount === null ? null : parseFloat(r.quote_amount);
  const supQuote = r.supplier_quote_amount === null ? null : parseFloat(r.supplier_quote_amount);
  return {
    id: r.id, inquiryDate: r.inquiry_date, customerId: r.customer_id, customerName: r.customer_name,
    contact: r.contact, whatTheyWant: r.what_they_want, line: r.line, source: r.source, status: r.status,
    quoteAmount: quote, supplierId: r.supplier_id, supplierName: r.supplier_name,
    supplierQuoteAmount: supQuote,
    margin: (quote !== null && supQuote !== null) ? quote - supQuote : null,
    followUpDate: r.follow_up_date, salesOrderId: r.sales_order_id, purchaseOrderId: r.purchase_order_id,
    notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// =========================== SUPPLIERS ===========================
// Read: any authenticated user that can see the module (UI gates visibility). Writes: owner/admin/purchasing.
app.get('/api/suppliers', async (req, res) => {
  try {
    const { search, type } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`(LOWER(name) LIKE $${i} OR LOWER(COALESCE(contact_person,'')) LIKE $${i} OR LOWER(COALESCE(products_supplied,'')) LIKE $${i})`); params.push(`%${String(search).toLowerCase()}%`); i++; }
    if (type) { where.push(`type = $${i++}`); params.push(type); }
    // Explicit columns, NOT `SELECT *`: certificate_of_registration holds a base64 scan and
    // would otherwise be dragged into every row of every list response. Callers get a flag
    // and fetch the document itself from /suppliers/:id/certificate when they need it.
    const r = await query(
      `SELECT id, name, type, products_supplied, contact_person, phone, email, location,
              payment_terms, price_level, reliability, last_ordered, notes, tin,
              certificate_filename, (certificate_of_registration IS NOT NULL) AS has_certificate,
              created_at, updated_at
       FROM suppliers WHERE ${where.join(' AND ')} ORDER BY name ASC`,
      params
    );
    res.json(r.rows.map(mapSupplier));
  } catch (err) { console.error('suppliers list error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/suppliers/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM suppliers WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Supplier not found' });
    res.json(mapSupplier(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---- Certificate of registration (scan held as a data-URL) ----
// Kept off POST/PATCH deliberately: the admin supplier form PATCHes its whole state, so a
// document living in that payload would re-upload on every unrelated edit.
app.get('/api/suppliers/:id/certificate', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const r = await query('SELECT certificate_of_registration, certificate_filename FROM suppliers WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ certificate: r.rows[0].certificate_of_registration || null, filename: r.rows[0].certificate_filename || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.put('/api/suppliers/:id/certificate', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const cert = req.body?.certificate;
    if (typeof cert !== 'string' || !/^data:(image\/(png|jpeg)|application\/pdf);base64,/.test(cert)) {
      return res.status(400).json({ error: 'A PNG, JPEG or PDF certificate is required' });
    }
    if (cert.length > 5_000_000) return res.status(400).json({ error: 'Certificate file is too large' });
    const r = await query(
      'UPDATE suppliers SET certificate_of_registration = $1, certificate_filename = $2, updated_at = NOW() WHERE id = $3 RETURNING id',
      [cert, orNull(req.body?.filename), req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ message: 'Certificate saved', filename: req.body?.filename || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/suppliers/:id/certificate', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const r = await query(
      'UPDATE suppliers SET certificate_of_registration = NULL, certificate_filename = NULL, updated_at = NOW() WHERE id = $1 RETURNING id',
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ message: 'Certificate removed' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/suppliers', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const b = req.body; const id = newId('SUP');
    const r = await query(
      `INSERT INTO suppliers (id,name,type,products_supplied,contact_person,phone,email,location,payment_terms,price_level,reliability,last_ordered,notes,tin)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [id, b.name, orNull(b.type), orNull(b.productsSupplied), orNull(b.contactPerson), orNull(b.phone), orNull(b.email), orNull(b.location), orNull(b.paymentTerms), orNull(b.priceLevel), orNull(b.reliability), orNull(b.lastOrdered), orNull(b.notes), orNull(b.tin)]
    );
    res.status(201).json(mapSupplier(r.rows[0]));
  } catch (err) { console.error('supplier create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/suppliers/:id', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const b = req.body;
    // certificate_of_registration is intentionally absent — it has its own route.
    const cols = { name:b.name, type:b.type, products_supplied:b.productsSupplied, contact_person:b.contactPerson, phone:b.phone, email:b.email, location:b.location, payment_terms:b.paymentTerms, price_level:b.priceLevel, reliability:b.reliability, last_ordered:b.lastOrdered, notes:b.notes, tin:b.tin };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) { if (v !== undefined) { sets.push(`${k} = $${i++}`); params.push(orNull(v)); } }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE suppliers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Supplier not found' });
    res.json(mapSupplier(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/suppliers/:id', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const r = await query('DELETE FROM suppliers WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ message: 'Supplier deleted', id: req.params.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ======================= DELIVERY RECEIPTS (client-facing BIR DR) =======================
// Accounting + admin throughout: the accountant issues the DR off the booklet, and admin covers.
const drRoles = ['owner', 'admin', 'accounting'];

// Internal reference, separate from the booklet number. Same shape as nextExpenseSerial.
async function nextDrSerial(client) {
  const year = new Date().getFullYear();
  const last = await client.query(
    `SELECT serial_no FROM delivery_receipts WHERE serial_no LIKE $1 ORDER BY serial_no DESC LIMIT 1`,
    [`CDR-${year}-%`]);
  let counter = 1;
  if (last.rows[0]) { const n = parseInt(last.rows[0].serial_no.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
  return `CDR-${year}-${String(counter).padStart(4, '0')}`;
}

function mapDeliveryReceipt(r) {
  return r && {
    id: Number(r.id), serialNo: r.serial_no, drNumber: r.dr_number,
    tradingId: r.trading_id ?? null, projectId: r.project_id ?? null,
    // Which thing this DR was issued against, resolved for display. One of the two is always set.
    sourceKind: r.trading_id ? 'trading' : 'project',
    sourceName: r.source_name ?? null,
    customerId: r.customer_id ?? null,
    deliveredTo: r.delivered_to, deliveredAddress: r.delivered_address ?? null,
    deliveredTin: r.delivered_tin ?? null,
    drDate: r.dr_date, terms: r.terms ?? null,
    crNo: r.c_r_no ?? null, refSalesInvoiceNo: r.ref_sales_invoice_no ?? null,
    items: Array.isArray(r.items) ? r.items : (r.items || []),
    createdBy: r.created_by ?? null, createdAt: r.created_at,
    // voidedAt doubles as the status flag — a DR is either live or voided, never deleted.
    voidedAt: r.voided_at ?? null, voidedBy: r.voided_by ?? null, voidReason: r.void_reason ?? null,
  };
}

const DR_SELECT = `
  SELECT dr.*, COALESCE(t.name, p.name) AS source_name
    FROM delivery_receipts dr
    LEFT JOIN tradings t ON t.id = dr.trading_id
    LEFT JOIN projects p ON p.id = dr.project_id`;

// The PULL. Every line item on every PR linked to one trading deal or project, merged into a
// single list in PR order — which is what stops anyone retyping a delivery note.
//
// Lines are NOT summed across PRs even when the description matches: two PRs for the same bar
// were requested at different times and may well be delivered separately, and collapsing them
// would hide that. sourcePr rides along per line so the form can show where each came from; it is
// not printed. Prices are deliberately not selected at all.
app.get('/api/delivery-receipts/source-items', requireRole(drRoles), async (req, res) => {
  const { tradingId, projectId } = req.query;
  const hasT = tradingId !== undefined && String(tradingId).trim() !== '';
  const hasP = projectId !== undefined && String(projectId).trim() !== '';
  if (hasT === hasP) return res.status(400).json({ error: 'Pass exactly one of tradingId or projectId' });
  try {
    const col = hasT ? 'trading_id' : 'project_id';
    const r = await query(`
      SELECT pr.pr_number,
             btrim(COALESCE(it->>'description', ''))                    AS description,
             COALESCE(NULLIF(btrim(COALESCE(it->>'unit', '')), ''), '')  AS unit,
             COALESCE(NULLIF(btrim(COALESCE(it->>'quantity', '')), ''), '0') AS quantity,
             it->>'loads' AS loads, it->>'cubicPerLoad' AS cubic_per_load, it->>'loadType' AS load_type, it->>'price_basis' AS price_basis
        FROM purchase_requests pr, jsonb_array_elements(pr.items) it
       WHERE pr.${col} = $1
         AND btrim(COALESCE(it->>'description', '')) <> ''
       ORDER BY pr.pr_number, COALESCE((it->>'no')::int, 0)`, [hasT ? tradingId : projectId]);
    res.json(r.rows.map(x => ({
      quantity: x.quantity, unit: x.unit, description: x.description, sourcePr: x.pr_number,
      // Cubic lines keep their breakdown so the DR (and the invoice after it) need no retyping.
      // The price basis rides along, the price never does (a DR carries no money).
      ...cubicKeys({ unit: x.unit, quantity: x.quantity, loads: x.loads, cubicPerLoad: x.cubic_per_load, loadType: x.load_type, price_basis: x.price_basis }),
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/delivery-receipts', requireRole(drRoles), async (req, res) => {
  try {
    const r = await query(`${DR_SELECT} ORDER BY dr.dr_date DESC, dr.id DESC`);
    res.json(r.rows.map(mapDeliveryReceipt));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/delivery-receipts/:id', requireRole(drRoles), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Delivery receipt not found' });
  try {
    const r = await query(`${DR_SELECT} WHERE dr.id = $1`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Delivery receipt not found' });
    res.json(mapDeliveryReceipt(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Validate + normalise the line items. Qty/unit/description only; anything else the client sends
// (a price, an inventoryId) is dropped rather than stored, so a DR row can never carry money.
function normalizeDrItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'A delivery receipt needs at least one line item' };
  if (raw.length > 100) return { error: 'Too many line items (100 max)' };
  const items = [];
  for (const it of raw) {
    const description = String((it && it.description) ?? '').trim();
    if (!description) return { error: 'Every line item needs a description' };
    if (description.length > 300) return { error: 'A line item description is too long (300 characters max)' };
    const qtyStr = String((it && it.quantity) ?? '').trim();
    // Up to 2 decimals so a part-delivery (1.5 gallons) is expressible, and > 0 because a DR
    // records goods that actually moved.
    if (!/^\d+(\.\d{1,2})?$/.test(qtyStr) || !(Number(qtyStr) > 0)) {
      return { error: `Quantity for "${description}" must be a number greater than zero` };
    }
    items.push({
      quantity: Number(qtyStr),
      unit: String((it && it.unit) ?? '').trim().slice(0, 30),
      description,
      sourcePr: (it && it.sourcePr) ? String(it.sourcePr).trim().slice(0, 40) : null,
      // Kept only while it still agrees with the quantity (an edited quantity drops the breakdown).
      ...cubicKeys({ unit: it.unit, quantity: Number(qtyStr), loads: it.loads, cubicPerLoad: it.cubicPerLoad, loadType: it.loadType, price_basis: it.price_basis }),
    });
  }
  return { items };
}

app.post('/api/delivery-receipts', requireRole(drRoles), async (req, res) => {
  const b = req.body || {};
  // The booklet number. Required and typed by hand — there is no generated fallback on purpose:
  // a DR with an invented number would not match the paper it was printed on.
  const drNumber = String(b.drNumber ?? '').trim();
  if (!drNumber) return res.status(400).json({ error: 'The official DR number from the booklet is required' });
  if (drNumber.length > 40) return res.status(400).json({ error: 'DR number is too long (40 characters max)' });

  const tradingId = b.tradingId ? String(b.tradingId).trim() : null;
  const projectId = b.projectId ? String(b.projectId).trim() : null;
  if (!!tradingId === !!projectId) {
    return res.status(400).json({ error: 'A delivery receipt must be for exactly one trading deal OR one project' });
  }

  const deliveredTo = String(b.deliveredTo ?? '').trim();
  if (!deliveredTo) return res.status(400).json({ error: 'Delivered-to name is required' });

  const drDate = String(b.drDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(drDate)) return res.status(400).json({ error: 'A valid delivery date (YYYY-MM-DD) is required' });

  const norm = normalizeDrItems(b.items);
  if (norm.error) return res.status(400).json({ error: norm.error });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    // Confirm the source exists before stamping a booklet number against it.
    const srcTbl = tradingId ? 'tradings' : 'projects';
    const src = await client.query(`SELECT id FROM ${srcTbl} WHERE id = $1`, [tradingId || projectId]);
    if (!src.rows[0]) { await client.query('ROLLBACK'); return res.status(400).json({ error: `That ${tradingId ? 'trading deal' : 'project'} does not exist` }); }

    const serial = await nextDrSerial(client);
    const r = await client.query(
      `INSERT INTO delivery_receipts
         (serial_no, dr_number, trading_id, project_id, customer_id, delivered_to, delivered_address,
          delivered_tin, dr_date, terms, c_r_no, ref_sales_invoice_no, items, created_by, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15) RETURNING *`,
      [serial, drNumber, tradingId, projectId, orNull(b.customerId), deliveredTo,
       orNull(b.deliveredAddress), orNull(b.deliveredTin), drDate, orNull(b.terms),
       orNull(b.crNo), orNull(b.refSalesInvoiceNo), JSON.stringify(norm.items),
       req.user?.name || null, req.user?.id != null ? String(req.user.id) : null]
    );
    await client.query('COMMIT');
    const full = await query(`${DR_SELECT} WHERE dr.id = $1`, [r.rows[0].id]);
    res.status(201).json(mapDeliveryReceipt(full.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // 23505 = unique violation. Surfaced as a plain sentence naming the number, because the
    // person is holding the booklet and needs to know THAT sheet is already recorded.
    if (err && err.code === '23505' && String(err.constraint || '').includes('dr_number')) {
      return res.status(409).json({ error: `DR No. ${drNumber} has already been issued — check the booklet, each sheet is recorded once` });
    }
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// VOID, never delete: the booklet sheet was used and spoiled, and that has to stay on the record.
// The number is NOT freed for reuse — the physical sheet is gone.
app.post('/api/delivery-receipts/:id/void', requireRole(drRoles), async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void a delivery receipt' });
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Delivery receipt not found' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT id, voided_at FROM delivery_receipts WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Delivery receipt not found' }); }
    if (cur.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This delivery receipt is already voided' }); }
    await client.query(
      `UPDATE delivery_receipts SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3, updated_at = NOW()
        WHERE id = $4`,
      [req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason.slice(0, 500), req.params.id]
    );
    await client.query('COMMIT');
    const full = await query(`${DR_SELECT} WHERE dr.id = $1`, [req.params.id]);
    res.json(mapDeliveryReceipt(full.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// ======================= BILLING INVOICES + RECEIVABLES =======================
// Same family as the delivery receipt above, and deliberately the same shape: accounting+admin,
// a hand-typed booklet number that is UNIQUE, void-never-delete, and a working-copy print.
//
// THE RULE: the invoice mirrors the client's purchase order. Every tax, discount and withholding
// figure is TYPED. Nothing here computes VAT, and nothing derives the total from the lines — the
// accountant copies the PO's own figures so the two documents agree to the centavo. The only
// arithmetic is qty x unit_price on a line (and a line sum shown as a cross-check).
const biRoles = ['owner', 'admin', 'accounting'];

// Internal reference, distinct from the booklet number. CBI- to the DR's CDR-.
async function nextBiSerial(client) {
  const year = new Date().getFullYear();
  const last = await client.query(
    `SELECT serial_no FROM billing_invoices WHERE serial_no LIKE $1 ORDER BY serial_no DESC LIMIT 1`,
    [`CBI-${year}-%`]);
  let counter = 1;
  if (last.rows[0]) { const n = parseInt(last.rows[0].serial_no.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
  return `CBI-${year}-${String(counter).padStart(4, '0')}`;
}

// A typed money figure, kept as a STRING so NUMERIC(14,2) stores exactly what was typed and no
// float ever rounds it. Absent/blank means the field was not on the PO, which is a null, not a 0 —
// a printed "0.00" on a VAT line says something different from a blank one.
function moneyField(v, label) {
  if (v === undefined || v === null || String(v).trim() === '') return { value: null };
  const s = String(v).trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: `${label} must be a number with at most 2 decimals` };
  if (Number(s) > 99999999999.99) return { error: `${label} is too large` };
  return { value: s };
}

const biRound2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Due date from the terms, only as a CONVENIENCE and only when the accountant did not type one.
// Recognises COD and the net-N family; anything else (50/50, "upon completion", a date the client
// dictated) returns null and is typed by hand, because guessing a collection date wrong is worse
// than leaving it blank.
function deriveDueDate(terms, biDate) {
  const t = String(terms || '').trim().toLowerCase();
  if (!t || !/^\d{4}-\d{2}-\d{2}$/.test(String(biDate || ''))) return null;
  if (/\b(cod|cash on delivery|cash)\b/.test(t)) return biDate;
  // "30 days", "net 30", "net-30", "30-day", "n/30"
  const m = /(?:^|\b)(?:net\s*[-/ ]?\s*)?(\d{1,3})\s*(?:days?|day)?(?:$|\b)/.exec(t);
  if (!m) return null;
  const days = Number(m[1]);
  if (!Number.isFinite(days) || days <= 0 || days > 365) return null;
  // Split terms are not a single net-N; let the accountant set both dates.
  if (/%|\bdp\b|down\s*payment|\bsplit\b/.test(t)) return null;
  const d = new Date(`${biDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Line items. description/quantity/unit carry over from the DR; unit_price is typed; amount is
// the one safe multiply (qty x unit_price), computed here rather than trusted from the client so
// a printed line can never disagree with its own numbers.
function normalizeBiItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'A billing invoice needs at least one line item' };
  if (raw.length > 100) return { error: 'Too many line items (100 max)' };
  const items = [];
  for (const it of raw) {
    const description = String((it && it.description) ?? '').trim();
    if (!description) return { error: 'Every line item needs a description' };
    if (description.length > 300) return { error: 'A line item description is too long (300 characters max)' };
    const qtyStr = String((it && it.quantity) ?? '').trim();
    if (!/^\d+(\.\d{1,3})?$/.test(qtyStr) || !(Number(qtyStr) > 0)) {
      return { error: `Quantity for "${description}" must be a number greater than zero` };
    }
    const cubicIn = { unit: it.unit, quantity: Number(qtyStr), loads: it.loads, cubicPerLoad: it.cubicPerLoad, loadType: it.loadType, price_basis: it.price_basis };
    // A cubic line priced PER LOAD: the typed price is the price per load and the amount is loads x that price,
    // exactly. Quantity stays the total cubic; unit_price is the derived per-cu.m. figure (the amount is authoritative).
    if (cubicIn.price_basis === 'load' && cubicKeys(cubicIn).loads !== undefined) {
      const ppl = moneyField(it.price_per_load ?? it.unit_price ?? it.unitPrice, `Price per load for "${description}"`);
      if (ppl.error) return { error: ppl.error };
      if (ppl.value === null) return { error: `Price per load for "${description}" is required` };
      const amount = perLoadAmount(cubicIn.loads, ppl.value);
      items.push({
        description,
        quantity: Number(qtyStr),
        unit: String((it && it.unit) ?? '').trim().slice(0, 30),
        unit_price: derivedUnitCost(amount, Number(qtyStr)),
        amount,
        ...cubicKeys({ ...cubicIn, price_per_load: Number(ppl.value) }),
      });
      continue;
    }
    const priceRaw = (it && (it.unit_price ?? it.unitPrice));
    const price = moneyField(priceRaw, `Unit price for "${description}"`);
    if (price.error) return { error: price.error };
    if (price.value === null) return { error: `Unit price for "${description}" is required` };
    items.push({
      description,
      quantity: Number(qtyStr),
      unit: String((it && it.unit) ?? '').trim().slice(0, 30),
      unit_price: Number(price.value),
      amount: biRound2(Number(qtyStr) * Number(price.value)),
      ...cubicKeys(cubicIn),
    });
  }
  return { items };
}

// paid_total sums only the NON-voided payments, so voiding a mistyped collection restores the
// balance with no second entry. `today` rides along from the server so "overdue" is decided on
// Manila's calendar rather than the browser's.
const BI_SELECT = `
  SELECT bi.*,
         to_char(bi.bi_date, 'YYYY-MM-DD')    AS bi_date_text,
         to_char(bi.due_date, 'YYYY-MM-DD')   AS due_date_text,
         to_char(bi.due_date_2, 'YYYY-MM-DD') AS due_date_2_text,
         to_char((NOW() AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD') AS today,
         dr.dr_number,
         to_char(dr.dr_date, 'YYYY-MM-DD') AS dr_date_text,
         COALESCE(t.name, p.name) AS source_name,
         COALESCE(pay.paid, 0)    AS paid_total,
         COALESCE(pay.n, 0)       AS payment_count
    FROM billing_invoices bi
    -- The DR is optional, so it is a LEFT JOIN and only supplies its number and date. What the invoice
    -- bills (trading_id / project_id, in bi.*) is the invoice's OWN link, never read through the DR.
    LEFT JOIN delivery_receipts dr ON dr.id = bi.delivery_receipt_id
    LEFT JOIN tradings t ON t.id = bi.trading_id
    LEFT JOIN projects p ON p.id = bi.project_id
    LEFT JOIN (SELECT billing_invoice_id, SUM(amount) AS paid, COUNT(*) AS n
                 FROM invoice_payments WHERE voided_at IS NULL
                GROUP BY billing_invoice_id) pay ON pay.billing_invoice_id = bi.id`;

function mapBillingInvoice(r) {
  if (!r) return r;
  const due = Number(r.total_amount_due ?? 0);
  const paid = Number(r.paid_total ?? 0);
  const balance = biRound2(due - paid);
  const d1 = r.due_date_text || null, d2 = r.due_date_2_text || null, today = r.today;
  const dpPercent = r.dp_percent === null || r.dp_percent === undefined ? null : Number(r.dp_percent);

  // How much SHOULD have been collected by today. For split terms only the down payment is due at
  // the first date, so a client who paid their 50% on time is not flagged while the balance still
  // has a month to run.
  let expectedByNow = 0;
  if (d1 && d1 <= today) expectedByNow = (dpPercent !== null && d2) ? biRound2(due * dpPercent / 100) : due;
  if (d2 && d2 <= today) expectedByNow = due;

  // Status is DERIVED, never stored. 'overpaid' is split out from 'paid': nothing is owed
  // either way, but a negative balance means more came in than was invoiced, which is almost
  // always a keying slip and must not read as a clean settlement. The payment itself is never
  // refused or capped — the collection happened, and the record says so.
  const status = r.voided_at ? 'voided'
    : balance < -0.004 ? 'overpaid'
    : balance <= 0.004 ? 'paid'
    : paid > 0.004 ? 'partial'
    : 'unpaid';
  const overdue = !r.voided_at && balance > 0.004 && paid + 0.004 < expectedByNow;

  return {
    id: Number(r.id), serialNo: r.serial_no, biNumber: r.bi_number,
    // null when the invoice was raised without a delivery receipt.
    deliveryReceiptId: r.delivery_receipt_id == null ? null : Number(r.delivery_receipt_id), drNumber: r.dr_number ?? null,
    drDate: r.dr_date_text ?? null,
    // What it bills: the invoice's own link. null/null when it is tied to no deal or project.
    sourceKind: r.trading_id ? 'trading' : r.project_id ? 'project' : null, sourceName: r.source_name ?? null,
    tradingId: r.trading_id ?? null, projectId: r.project_id ?? null,
    customerId: r.customer_id ?? null,
    billedTo: r.billed_to, billedAddress: r.billed_address ?? null, billedTin: r.billed_tin ?? null,
    saleType: r.sale_type, biDate: r.bi_date_text, paymentTerms: r.payment_terms ?? null,
    dueDate: d1, dueDate2: d2, dpPercent,
    items: Array.isArray(r.items) ? r.items : (r.items || []),
    // The typed figures, passed through exactly as stored. Nothing here is recomputed.
    vatableSales: r.vatable_sales, vatExemptSales: r.vat_exempt_sales, zeroRatedSales: r.zero_rated_sales,
    vatAmount: r.vat_amount, lessVat: r.less_vat, netOfVat: r.net_of_vat,
    lessDiscount: r.less_discount, lessWithholding: r.less_withholding,
    totalAmountDue: r.total_amount_due,
    // Receivable position.
    paidTotal: paid.toFixed(2), balance: balance.toFixed(2), paymentCount: Number(r.payment_count ?? 0),
    status, overdue, amountOverdue: overdue ? biRound2(expectedByNow - paid).toFixed(2) : '0.00',
    // How much MORE than the invoice was collected. Positive only when status is 'overpaid',
    // so the screens can label it without re-deriving the sign.
    overpaidAmount: balance < -0.004 ? biRound2(-balance).toFixed(2) : '0.00',
    createdBy: r.created_by ?? null, createdAt: r.created_at,
    voidedAt: r.voided_at ?? null, voidedBy: r.voided_by ?? null, voidReason: r.void_reason ?? null,
  };
}

function mapInvoicePayment(r) {
  return r && {
    id: Number(r.id), billingInvoiceId: Number(r.billing_invoice_id),
    amount: r.amount, paidOn: r.paid_on_text ?? null,
    orNumber: r.or_number ?? null, reference: r.reference ?? null, notes: r.notes ?? null,
    createdBy: r.created_by ?? null, createdAt: r.created_at,
    voidedAt: r.voided_at ?? null, voidedBy: r.voided_by ?? null, voidReason: r.void_reason ?? null,
  };
}

const PAYMENT_SELECT = `
  SELECT ip.*, to_char(ip.paid_on, 'YYYY-MM-DD') AS paid_on_text
    FROM invoice_payments ip`;

// The PRE-FILL. Everything an invoice needs that is already a fact: what was delivered, and to
// whom. Registered before /:id so Express does not read "source-dr" as an id.
app.get('/api/billing-invoices/source-dr/:drId', requireRole(biRoles), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.drId))) return res.status(404).json({ error: 'Delivery receipt not found' });
  try {
    const r = await query(`
      SELECT dr.*, to_char(dr.dr_date,'YYYY-MM-DD') AS dr_date_text,
             COALESCE(t.name, p.name) AS source_name,
             c.name AS customer_name, c.tin AS customer_tin,
             c.billing_address AS customer_billing_address, c.default_payment_terms AS customer_terms
        FROM delivery_receipts dr
        LEFT JOIN tradings t ON t.id = dr.trading_id
        LEFT JOIN projects p ON p.id = dr.project_id
        LEFT JOIN customers c ON c.id = dr.customer_id
       WHERE dr.id = $1`, [req.params.drId]);
    const dr = r.rows[0];
    if (!dr) return res.status(404).json({ error: 'Delivery receipt not found' });
    // A voided DR records goods that did not go out as written; billing from it would carry the
    // mistake onto an invoice.
    if (dr.voided_at) return res.status(400).json({ error: `DR No. ${dr.dr_number} is voided — it cannot be billed` });

    // Which invoices this DR already has. Not a block (a deal can be re-billed after a void), but
    // the form says so out loud, because two live invoices for one delivery is almost always wrong.
    const existing = await query(
      `SELECT id, bi_number, voided_at FROM billing_invoices WHERE delivery_receipt_id = $1 ORDER BY id`,
      [req.params.drId]);

    const items = (Array.isArray(dr.items) ? dr.items : []).map(it => ({
      description: String(it.description ?? ''),
      quantity: it.quantity,
      unit: it.unit ?? '',
      // Typed by the accountant from the PO — never guessed, and the DR has no prices to guess from.
      unit_price: '',
      amount: '',
      ...cubicKeys({ unit: it.unit, quantity: it.quantity, loads: it.loads, cubicPerLoad: it.cubicPerLoad, loadType: it.loadType, price_basis: it.price_basis }),
    }));
    res.json({
      drId: Number(dr.id), drNumber: dr.dr_number, drDate: dr.dr_date_text,
      sourceKind: dr.trading_id ? 'trading' : 'project', sourceName: dr.source_name ?? null,
      customerId: dr.customer_id ?? null,
      billedTo: dr.customer_name || dr.delivered_to || '',
      billedAddress: dr.customer_billing_address || dr.delivered_address || '',
      billedTin: dr.customer_tin || dr.delivered_tin || '',
      paymentTerms: dr.terms || dr.customer_terms || '',
      items,
      existingInvoices: existing.rows.map(x => ({ id: Number(x.id), biNumber: x.bi_number, voidedAt: x.voided_at })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The list doubles as the receivables ledger: every row carries its paid total, balance, derived
// status and whether it is overdue, so the Receivables screen needs no second endpoint.
app.get('/api/billing-invoices', requireRole(biRoles), async (req, res) => {
  try {
    const r = await query(`${BI_SELECT} ORDER BY bi.bi_date DESC, bi.id DESC`);
    let rows = r.rows.map(mapBillingInvoice);
    const status = String(req.query.status || '').trim().toLowerCase();
    if (status === 'overdue') rows = rows.filter(x => x.overdue);
    else if (['unpaid', 'partial', 'paid', 'overpaid', 'voided'].includes(status)) rows = rows.filter(x => x.status === status);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/billing-invoices/:id', requireRole(biRoles), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Billing invoice not found' });
  try {
    const r = await query(`${BI_SELECT} WHERE bi.id = $1`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Billing invoice not found' });
    const pays = await query(`${PAYMENT_SELECT} WHERE ip.billing_invoice_id = $1 ORDER BY ip.paid_on, ip.id`, [req.params.id]);
    res.json({ ...mapBillingInvoice(r.rows[0]), payments: pays.rows.map(mapInvoicePayment) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/billing-invoices', requireRole(biRoles), async (req, res) => {
  const b = req.body || {};
  const biNumber = String(b.biNumber ?? '').trim();
  if (!biNumber) return res.status(400).json({ error: 'The official BI number from the booklet is required' });
  if (biNumber.length > 40) return res.status(400).json({ error: 'BI number is too long (40 characters max)' });

  // FROM A DELIVERY RECEIPT, or WITHOUT one. With a DR, what the invoice bills is copied from the DR (the
  // body's tradingId/projectId are ignored). Without one, the invoice may name the trading deal OR the
  // project it bills -- at most one, and neither is required.
  const drRaw = String(b.deliveryReceiptId ?? '').trim();
  if (drRaw !== '' && !/^\d+$/.test(drRaw)) return res.status(400).json({ error: 'That delivery receipt does not exist' });
  const drId = drRaw === '' ? null : drRaw;
  let tradingId = drId ? null : (String(b.tradingId ?? '').trim() || null);
  let projectId = drId ? null : (String(b.projectId ?? '').trim() || null);
  if (tradingId && projectId) return res.status(400).json({ error: 'A billing invoice bills one trading deal OR one project, not both' });

  const billedTo = String(b.billedTo ?? '').trim();
  if (!billedTo) return res.status(400).json({ error: 'Billed-to name is required' });

  const saleType = String(b.saleType ?? 'charge').trim().toLowerCase();
  if (!['cash', 'charge'].includes(saleType)) return res.status(400).json({ error: "Sale type must be 'cash' or 'charge'" });

  const biDate = String(b.biDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(biDate)) return res.status(400).json({ error: 'A valid invoice date (YYYY-MM-DD) is required' });

  const isDateOrBlank = (v) => v === null || v === undefined || String(v).trim() === '' || /^\d{4}-\d{2}-\d{2}$/.test(String(v).trim());
  if (!isDateOrBlank(b.dueDate)) return res.status(400).json({ error: 'Due date must be YYYY-MM-DD' });
  if (!isDateOrBlank(b.dueDate2)) return res.status(400).json({ error: 'The second due date must be YYYY-MM-DD' });

  const norm = normalizeBiItems(b.items);
  if (norm.error) return res.status(400).json({ error: norm.error });

  // The typed totals. Stored exactly as given; the server does not recompute or cross-check them,
  // because the PO is the authority and an invoice that "corrects" the PO cannot be collected.
  const FIELDS = [
    ['vatableSales', 'vatable_sales', 'VATable sales'],
    ['vatExemptSales', 'vat_exempt_sales', 'VAT-exempt sales'],
    ['zeroRatedSales', 'zero_rated_sales', 'Zero-rated sales'],
    ['vatAmount', 'vat_amount', 'VAT amount'],
    ['lessVat', 'less_vat', 'Less VAT'],
    ['netOfVat', 'net_of_vat', 'Net of VAT'],
    ['lessDiscount', 'less_discount', 'Less discount'],
    ['lessWithholding', 'less_withholding', 'Less withholding'],
  ];
  const totals = {};
  for (const [key, col, label] of FIELDS) {
    const f = moneyField(b[key], label);
    if (f.error) return res.status(400).json({ error: f.error });
    totals[col] = f.value;
  }
  const totalDue = moneyField(b.totalAmountDue, 'Total amount due');
  if (totalDue.error) return res.status(400).json({ error: totalDue.error });
  if (totalDue.value === null) return res.status(400).json({ error: 'Total amount due is required — copy it from the client PO' });

  let dpPercent = null;
  if (b.dpPercent !== undefined && b.dpPercent !== null && String(b.dpPercent).trim() !== '') {
    const p = Number(String(b.dpPercent).trim());
    if (!Number.isFinite(p) || p <= 0 || p >= 100) return res.status(400).json({ error: 'Down-payment percent must be between 0 and 100' });
    dpPercent = p.toFixed(2);
  }

  const terms = orNull(b.paymentTerms ? String(b.paymentTerms).trim() : null);
  const typedDue = b.dueDate && String(b.dueDate).trim() ? String(b.dueDate).trim() : null;
  const dueDate = typedDue || deriveDueDate(terms, biDate);
  const dueDate2 = b.dueDate2 && String(b.dueDate2).trim() ? String(b.dueDate2).trim() : null;
  if (dueDate2 && !dueDate) return res.status(400).json({ error: 'A second due date needs a first due date' });
  if (dueDate2 && dueDate2 < dueDate) return res.status(400).json({ error: 'The second due date cannot fall before the first' });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    if (drId) {
      const dr = await client.query('SELECT id, dr_number, voided_at, trading_id, project_id FROM delivery_receipts WHERE id = $1', [drId]);
      if (!dr.rows[0]) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'That delivery receipt does not exist' }); }
      if (dr.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(400).json({ error: `DR No. ${dr.rows[0].dr_number} is voided — it cannot be billed` }); }
      // The invoice carries the same deal/project link its DR does, so it is found the same way as any other.
      tradingId = dr.rows[0].trading_id ?? null;
      projectId = dr.rows[0].project_id ?? null;
    } else {
      if (tradingId && !(await client.query('SELECT 1 FROM tradings WHERE id = $1', [tradingId])).rows[0]) {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'That trading deal does not exist' });
      }
      if (projectId && !(await client.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows[0]) {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'That project does not exist' });
      }
    }

    const serial = await nextBiSerial(client);
    const r = await client.query(
      `INSERT INTO billing_invoices
         (serial_no, bi_number, delivery_receipt_id, customer_id, billed_to, billed_address, billed_tin,
          sale_type, bi_date, payment_terms, due_date, due_date_2, dp_percent, items,
          vatable_sales, vat_exempt_sales, zero_rated_sales, vat_amount, less_vat, net_of_vat,
          less_discount, less_withholding, total_amount_due, created_by, created_by_id, trading_id, project_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,
               $15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       RETURNING id`,
      [serial, biNumber, drId, orNull(b.customerId), billedTo, orNull(b.billedAddress), orNull(b.billedTin),
       saleType, biDate, terms, dueDate, dueDate2, dpPercent, JSON.stringify(norm.items),
       totals.vatable_sales, totals.vat_exempt_sales, totals.zero_rated_sales, totals.vat_amount,
       totals.less_vat, totals.net_of_vat, totals.less_discount, totals.less_withholding,
       totalDue.value, req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, tradingId, projectId]
    );
    await client.query('COMMIT');
    const full = await query(`${BI_SELECT} WHERE bi.id = $1`, [r.rows[0].id]);
    res.status(201).json(mapBillingInvoice(full.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505' && String(err.constraint || '').includes('bi_number')) {
      return res.status(409).json({ error: `BI No. ${biNumber} has already been issued — check the booklet, each sheet is recorded once` });
    }
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// VOID, never delete. The booklet sheet is spent either way and the number is not freed.
const BI_VOID_BLOCKED_MSG = (n) => `This invoice has ${n} payment${n === 1 ? '' : 's'} recorded against it. Void ${n === 1 ? 'that payment' : 'those payments'} first (in Receivables), or record ${n === 1 ? 'it' : 'them'} again on the replacement invoice, then void this invoice.`;
app.post('/api/billing-invoices/:id/void', requireRole(biRoles), async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void a billing invoice' });
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Billing invoice not found' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT id, voided_at FROM billing_invoices WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Billing invoice not found' }); }
    if (cur.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This billing invoice is already voided' }); }
    // An invoice with collections on it cannot be voided out from under them: the money would stay on
    // file against a document that no longer counts. The payments have to be voided first (or, if the
    // invoice is being replaced, recorded again on the replacement). The row lock above is held, so a
    // payment cannot slip in between this check and the void.
    const live = await client.query('SELECT COUNT(*)::int AS n FROM invoice_payments WHERE billing_invoice_id = $1 AND voided_at IS NULL', [req.params.id]);
    if (live.rows[0].n > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: BI_VOID_BLOCKED_MSG(live.rows[0].n) });
    }
    await client.query(
      `UPDATE billing_invoices SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3, updated_at = NOW()
        WHERE id = $4`,
      [req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason.slice(0, 500), req.params.id]);
    await client.query('COMMIT');
    const full = await query(`${BI_SELECT} WHERE bi.id = $1`, [req.params.id]);
    res.json(mapBillingInvoice(full.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// ---- RECEIVABLES: log a collection against an invoice. Partial payments are the normal case.
app.post('/api/billing-invoices/:id/payments', requireRole(biRoles), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Billing invoice not found' });
  const b = req.body || {};
  const amount = moneyField(b.amount, 'Amount');
  if (amount.error) return res.status(400).json({ error: amount.error });
  if (amount.value === null || !(Number(amount.value) > 0)) return res.status(400).json({ error: 'A payment amount greater than zero is required' });
  const paidOn = String(b.paidOn ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return res.status(400).json({ error: 'A valid payment date (YYYY-MM-DD) is required' });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const bi = await client.query('SELECT id, bi_number, voided_at FROM billing_invoices WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!bi.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Billing invoice not found' }); }
    if (bi.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: `BI No. ${bi.rows[0].bi_number} is voided — no payment can be logged against it` }); }
    const r = await client.query(
      `INSERT INTO invoice_payments
         (billing_invoice_id, amount, paid_on, or_number, reference, notes, created_by, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.params.id, amount.value, paidOn, orNull(b.orNumber), orNull(b.reference), orNull(b.notes),
       req.user?.name || null, req.user?.id != null ? String(req.user.id) : null]);
    await client.query('COMMIT');
    const full = await query(`${BI_SELECT} WHERE bi.id = $1`, [req.params.id]);
    const pays = await query(`${PAYMENT_SELECT} WHERE ip.billing_invoice_id = $1 ORDER BY ip.paid_on, ip.id`, [req.params.id]);
    res.status(201).json({ ...mapBillingInvoice(full.rows[0]), payments: pays.rows.map(mapInvoicePayment), paymentId: Number(r.rows[0].id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Voiding a payment restores the balance by excluding it from the sum — the row stays, because a
// collection that was recorded and then reversed is part of the account's history.
app.post('/api/invoice-payments/:id/void', requireRole(biRoles), async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void a payment' });
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Payment not found' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT id, billing_invoice_id, voided_at FROM invoice_payments WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Payment not found' }); }
    if (cur.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This payment is already voided' }); }
    await client.query(
      `UPDATE invoice_payments SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3
        WHERE id = $4`,
      [req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason.slice(0, 500), req.params.id]);
    await client.query('COMMIT');
    const biId = cur.rows[0].billing_invoice_id;
    const full = await query(`${BI_SELECT} WHERE bi.id = $1`, [biId]);
    const pays = await query(`${PAYMENT_SELECT} WHERE ip.billing_invoice_id = $1 ORDER BY ip.paid_on, ip.id`, [biId]);
    res.json({ ...mapBillingInvoice(full.rows[0]), payments: pays.rows.map(mapInvoicePayment) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// =========================== CUSTOMERS ===========================
// Writes: owner/admin (bookkeeper view-only, purchasing hidden).
app.get('/api/customers', async (req, res) => {
  try {
    const { search, status, type } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`(LOWER(name) LIKE $${i} OR LOWER(COALESCE(contact_person,'')) LIKE $${i})`); params.push(`%${String(search).toLowerCase()}%`); i++; }
    if (status) { where.push(`status = $${i++}`); params.push(status); }
    if (type) { where.push(`type = $${i++}`); params.push(type); }
    const r = await query(`SELECT * FROM customers WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    res.json(r.rows.map(mapCustomer));
  } catch (err) { console.error('customers list error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/customers/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM customers WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Customer not found' });
    res.json(mapCustomer(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Accounting is added because it owns billing: the TIN and registered address usually reach the
// accountant (on the client's own PO or BIR paperwork) rather than the salesperson, so whoever
// holds the document must be able to file it. Sales and admin keep exactly the access they had.
app.post('/api/customers', requireRole(['owner','admin','sales','accounting']), async (req, res) => {
  try {
    const b = req.body; const id = newId('CUS');
    // Name is the only required field — everything else can arrive later. Trimmed so a
    // space-only name cannot pass the UI check and land as a blank client.
    if (!b || typeof b.name !== 'string' || !b.name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const r = await query(
      `INSERT INTO customers (id,name,type,contact_person,phone,email,location,what_they_buy,source,status,last_contact,notes,tin,billing_address,default_payment_terms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [id, b.name.trim(), orNull(b.type), orNull(b.contactPerson), orNull(b.phone), orNull(b.email), orNull(b.location), orNull(b.whatTheyBuy), orNull(b.source), orNull(b.status), orNull(b.lastContact), orNull(b.notes),
       orNull(b.tin), orNull(b.billingAddress), orNull(b.defaultPaymentTerms)]
    );
    res.status(201).json(mapCustomer(r.rows[0]));
  } catch (err) { console.error('customer create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/customers/:id', requireRole(['owner','admin','sales','accounting']), async (req, res) => {
  try {
    const b = req.body;
    // Only keys PRESENT in the body are written (the undefined filter below), so a form that
    // posts a subset cannot blank the fields it does not show.
    if (b && b.name !== undefined && !(typeof b.name === 'string' && b.name.trim())) {
      return res.status(400).json({ error: 'name cannot be blank' });
    }
    const cols = { name:b.name, type:b.type, contact_person:b.contactPerson, phone:b.phone, email:b.email, location:b.location, what_they_buy:b.whatTheyBuy, source:b.source, status:b.status, last_contact:b.lastContact, notes:b.notes,
                   tin:b.tin, billing_address:b.billingAddress, default_payment_terms:b.defaultPaymentTerms };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) { if (v !== undefined) { sets.push(`${k} = $${i++}`); params.push(orNull(v)); } }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE customers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Customer not found' });
    res.json(mapCustomer(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/customers/:id', requireRole(['owner','admin']), async (req, res) => {
  try {
    const r = await query('DELETE FROM customers WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Customer not found' });
    res.json({ message: 'Customer deleted', id: req.params.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ====================== PROJECTS ======================
// Read: any authenticated user (employees need it for the purchase-request project picker).
// Writes: owner/admin.
app.get('/api/projects', async (req, res) => {
  try {
    const { search, status, active } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`(LOWER(name) LIKE $${i} OR LOWER(COALESCE(client,'')) LIKE $${i})`); params.push(`%${String(search).toLowerCase()}%`); i++; }
    if (status) { where.push(`status = $${i++}`); params.push(status); }
    // ?active=1 -- what the NEW-ENTRY project pickers ask for: everything that isn't finished.
    // 'On Hold' is still live work, so it stays; only 'Completed' drops out. Opt-in, so the
    // management screens and the budget chart keep getting the full list unchanged.
    // IS DISTINCT FROM (not <>) so a legacy row with a NULL status is treated as not-completed.
    if (active === '1' || active === 'true') where.push(`status IS DISTINCT FROM 'Completed'`);
    const r = await query(`SELECT * FROM projects WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    res.json(r.rows.map(mapProject));
  } catch (err) { console.error('projects list error:', err); res.status(500).json({ error: err.message }); }
});
// ====================== PROJECT SPEND ======================
// THE one definition of committed spend. Every Spent / Remaining on screen comes from here — the
// browser never sums purchase requests itself any more. Spend figures deliberately stay OUT of
// GET /api/projects: that list is readable by any signed-in role (the employee's PR picker loads
// it), while these routes are owner/admin/accounting only.
//
// PR spend is the old browser rule, unchanged — a request in 'approved' or 'ordered' counts at
// COALESCE(final_total, total) — plus ONE extra condition: it must still have a VALID purchase
// order. A request's valid PO is any purchase order linked to it (purchase_request_id, not a sales
// order) whose status is not 'rejected'. That closes the hole where a request stayed 'ordered'
// after its PO was rejected or deleted and so counted as spend forever:
//   - PO rejected  → no valid PO → the request stops counting. Resubmitting the PO puts it back to
//     'pending', which is valid again, so it counts again.
//   - PO deleted   → the row is gone → no valid PO → stops counting.
//   - Re-PO (the rejected PO stays, a new correct PO is raised for the same request) → the new one
//     is valid, so the request counts — ONCE. The check is an EXISTS on the request's own row, so
//     the sum still walks purchase_requests one row per request; two POs can never add a request
//     twice. The amount is the request's final_total, which POST /api/purchase-orders overwrites
//     with the pricing of whichever PO was raised last — i.e. the current one, never the rejected.
// Every approved request at the time this shipped had exactly one PO, none rejected, so this
// changed no existing total.
//
// PRs and expenses are summed SEPARATELY and only then joined. Joining projects → PRs → expenses in
// one pass multiplies rows (3 PRs × 2 expenses = 6 rows) and inflates both sums.
// ====================== VAT BASIS → DUAL-BASIS MONEY ======================
// ONE definition of the rate and of how each basis converts. Every dual-basis figure below is
// derived through these helpers, so the rate lives in exactly one place on the server.
//
// 12% is the only rate in use: all 20 purchase orders on file are vat_type='vatable' and their
// stored VAT ties to 12.0000% of subtotal (the 11.9996–12.0013% spread in the data is rounding
// noise from computing net = gross/1.12 and VAT = gross − net at 2dp, not a different rate).
//
// VAT_BASES is the allowed tag set, matching the CHECK constraint on both price columns.
const VAT_RATE = 0.12;
const VAT_MULT = '1.12'; // SQL literal for 1 + VAT_RATE, written out so the generated SQL reads plainly
const VAT_BASES = ['inclusive', 'exclusive', 'exempt'];
const vatBasis = (v) => (v === undefined || v === null || v === '' ? null : (VAT_BASES.includes(String(v)) ? String(v) : undefined));

// An entered price plus its basis, resolved to each basis. 'exempt' is VAT-free so both sides are
// the entered number. The NULLIF(price, 0) guard is kept verbatim from the original margin columns:
// a price of 0 is "not priced yet" just as much as NULL is, and both must stay NULL so the UI can
// print "set selling price" instead of drawing a 100%-loss bar.
const revenueExVat = (price, basis) => `
         CASE WHEN NULLIF(${price}, 0) IS NULL THEN NULL
              WHEN ${basis} = 'inclusive' THEN ROUND(${price} / ${VAT_MULT}, 2)
              ELSE ${price} END`;
const revenueIncVat = (price, basis) => `
         CASE WHEN NULLIF(${price}, 0) IS NULL THEN NULL
              WHEN ${basis} = 'exclusive' THEN ROUND(${price} * ${VAT_MULT}, 2)
              ELSE ${price} END`;
// Profit and margin % on one basis. Both stay NULL while revenue is NULL, so an unpriced row shows
// blank rather than a loss equal to its whole cost.
const profitOn = (rev, cost) => `
         CASE WHEN ${rev} IS NULL THEN NULL ELSE ROUND(${rev} - ${cost}, 2) END`;
const marginPctOn = (rev, cost) => `
         CASE WHEN ${rev} IS NULL OR ${rev} = 0 THEN NULL
              ELSE ROUND(((${rev} - ${cost}) / ${rev}) * 100, 2) END`;

const SPEND_TARGET_COLUMN = { project: 'project_id', facility: 'facility_id', trading: 'trading_id' };
function prSpendCte(target) {
  const col = SPEND_TARGET_COLUMN[target];
  if (!col) throw new Error(`unknown spend target: ${target}`);
  // `amt` is the RAW figure every existing caller already reads and is byte-for-byte unchanged.
  // amt_ex / amt_inc are additive: the same money expressed on each VAT basis, so the dual-basis
  // profit view can compare revenue and cost like-for-like.
  //
  //  - final_total IS the PO's subtotal, i.e. already VAT-EXCLUSIVE (POST /api/purchase-orders
  //    writes it as subTotal). So amt_ex takes it as-is, which is what makes the ex-VAT cost
  //    reconcile to final_total exactly.
  //  - amt_inc adds VAT back ONLY where the PO that priced it actually charged VAT. A
  //    'non-vatable' PO's subtotal is already the whole amount payable (CreatePOModal returns 0
  //    VAT for it, and PurchasingPortal sets netOfVat = totalAmount), so inflating that by 12%
  //    would invent tax nobody paid. No such PO exists today; the form can raise one tomorrow.
  //  - The COALESCE fallback (no priced PO yet, so pr.total — the employee's own estimate) is
  //    VAT-INCLUSIVE by the convention PurchasingPortal states outright: "Entered unit prices are
  //    treated as VAT-INCLUSIVE". It is therefore divided down for the ex column and taken as-is
  //    for the inc column. Zero counted PRs have a NULL final_total today, so this branch changes
  //    no figure on screen — it is here so the first one that appears is not silently mislabelled.
  return `
    SELECT pr.${col} AS target_id, SUM(COALESCE(pr.final_total, pr.total)) AS amt,
           SUM(CASE WHEN pr.final_total IS NOT NULL THEN pr.final_total
                    ELSE ROUND(pr.total / ${VAT_MULT}, 2) END) AS amt_ex,
           SUM(CASE WHEN pr.final_total IS NULL THEN pr.total
                    WHEN COALESCE(vatpo.vat_type, 'vatable') = 'vatable' THEN ROUND(pr.final_total * ${VAT_MULT}, 2)
                    ELSE pr.final_total END) AS amt_inc
      FROM purchase_requests pr
      -- The request's own VALID purchase order — same predicate as the EXISTS below, so the row
      -- whose vat_type is read is the very row that qualified the request as spend. A re-PO leaves
      -- the rejected order in place, hence ORDER BY ... LIMIT 1 rather than a plain join: the
      -- newest valid order is the one that priced it.
      LEFT JOIN LATERAL (
        SELECT po2.vat_type FROM purchase_orders po2
         WHERE po2.purchase_request_id = pr.id
           AND COALESCE(po2.order_type, 'purchase') <> 'sales'
           AND po2.status <> 'rejected'
         ORDER BY po2.created_date DESC, po2.id DESC
         LIMIT 1) vatpo ON TRUE
     WHERE pr.${col} IS NOT NULL
       AND pr.status IN ('approved', 'ordered')
       AND EXISTS (SELECT 1 FROM purchase_orders po
                    WHERE po.purchase_request_id = pr.id
                      AND COALESCE(po.order_type, 'purchase') <> 'sales'
                      AND po.status <> 'rejected')
     GROUP BY pr.${col}`;
}
// Expense spend now comes from expense_allocations, not from one project_id on the expense itself,
// so a split receipt charges each target only its own share. Same target-column parameterisation as
// prSpendCte, and the same two-CTE discipline: this is summed on its own and joined afterwards,
// never in one pass with the PR sum. The join back to the parent is what makes a VOID reverse every
// line of a split at once.
function allocSpendCte(target) {
  const col = SPEND_TARGET_COLUMN[target];
  if (!col) throw new Error(`unknown spend target: ${target}`);
  // Same additive shape as prSpendCte: `amt` unchanged, the two basis columns new.
  //
  // An expense is the receipt as paid — VAT-INCLUDED, the basis documented on the expenses table
  // itself. There is no VAT field anywhere on expenses or on an allocation line, so there is no
  // per-receipt basis to read: amt_inc is the amount as recorded and amt_ex divides it down.
  // A genuinely VAT-exempt receipt (a sari-sari store with no official receipt, say) is therefore
  // shown slightly LOW on the ex-VAT side. Tagging each receipt is the follow-up if that matters;
  // guessing per receipt here would be worse than one stated convention.
  //
  // Rounded per line and then summed, not summed and then rounded, so a split receipt's ex-VAT
  // shares still add up to what each target is individually shown.
  return `
    SELECT ea.${col} AS target_id, SUM(ea.amount) AS amt,
           SUM(ROUND(ea.amount / ${VAT_MULT}, 2)) AS amt_ex,
           SUM(ea.amount) AS amt_inc
      FROM expense_allocations ea
      JOIN expenses e ON e.id = ea.expense_id
     WHERE ea.${col} IS NOT NULL
       AND e.voided_at IS NULL
     GROUP BY ea.${col}`;
}
// A project now reports PROFIT the way a trading deal always has, on both VAT bases, against its
// contract_price and that price's basis. budget / spent / remaining / over_budget are untouched:
// the budget view answers "is this overrunning its allowance", the profit view answers "did this
// make money", and they are different questions measured against different numbers.
const PROJECT_SPEND_SQL = `
  WITH pr AS (${prSpendCte('project')}),
       ex AS (${allocSpendCte('project')}),
  base AS (
  SELECT p.id, p.name, p.status, p.contract_price, p.contract_price_vat,
         COALESCE(p.budget_allocation, 0)                                        AS budget,
         COALESCE(pr.amt, 0)                                                     AS spent_prs,
         COALESCE(ex.amt, 0)                                                     AS spent_expenses,
         COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0)                               AS spent,
         GREATEST(COALESCE(p.budget_allocation, 0) - COALESCE(pr.amt, 0) - COALESCE(ex.amt, 0), 0) AS remaining,
         GREATEST(COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0) - COALESCE(p.budget_allocation, 0), 0) AS over_budget,
         COALESCE(pr.amt_ex, 0)                                                  AS cost_prs_ex,
         COALESCE(ex.amt_ex, 0)                                                  AS cost_expenses_ex,
         COALESCE(pr.amt_ex, 0) + COALESCE(ex.amt_ex, 0)                         AS cost_ex,
         COALESCE(pr.amt_inc, 0)                                                 AS cost_prs_inc,
         COALESCE(ex.amt_inc, 0)                                                 AS cost_expenses_inc,
         COALESCE(pr.amt_inc, 0) + COALESCE(ex.amt_inc, 0)                       AS cost_inc,${revenueExVat('p.contract_price', 'p.contract_price_vat')} AS revenue_ex,${revenueIncVat('p.contract_price', 'p.contract_price_vat')} AS revenue_inc
    FROM projects p
    LEFT JOIN pr ON pr.target_id = p.id
    LEFT JOIN ex ON ex.target_id = p.id
  )
  SELECT b.*,${profitOn('b.revenue_ex', 'b.cost_ex')} AS profit_ex,${marginPctOn('b.revenue_ex', 'b.cost_ex')} AS margin_ex_percent,${profitOn('b.revenue_inc', 'b.cost_inc')} AS profit_inc,${marginPctOn('b.revenue_inc', 'b.cost_inc')} AS margin_inc_percent
    FROM base b
   ORDER BY b.name ASC`;
// Tradings have no budget by design (margin is the question, not budget adherence), so this reports
// cost and — when a selling price is recorded — margin against it. Same two-CTE shape as projects.
const TRADING_SPEND_SQL = `
  WITH pr AS (${prSpendCte('trading')}),
       ex AS (${allocSpendCte('trading')}),
  base AS (
  SELECT t.id, t.name, t.client, t.status, t.selling_price, t.selling_price_vat, t.sales_order_id, t.created_at,
         COALESCE(pr.amt_ex, 0)                          AS cost_prs_ex,
         COALESCE(ex.amt_ex, 0)                          AS cost_expenses_ex,
         COALESCE(pr.amt_ex, 0) + COALESCE(ex.amt_ex, 0) AS cost_ex,
         COALESCE(pr.amt_inc, 0)                           AS cost_prs_inc,
         COALESCE(ex.amt_inc, 0)                           AS cost_expenses_inc,
         COALESCE(pr.amt_inc, 0) + COALESCE(ex.amt_inc, 0) AS cost_inc,${revenueExVat('t.selling_price', 't.selling_price_vat')} AS revenue_ex,${revenueIncVat('t.selling_price', 't.selling_price_vat')} AS revenue_inc,
         COALESCE(pr.amt, 0)                       AS spent_prs,
         COALESCE(ex.amt, 0)                       AS spent_expenses,
         COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0) AS spent,
         -- PROFIT and MARGIN %, both computed here so no caller does money math in a browser.
         --
         -- NULLIF(selling_price, 0) is doing real work: a price of 0 is "not priced yet" just as
         -- much as NULL is, and dividing by it would either divide by zero or report a 100% loss
         -- equal to the whole cost. Both answers would be inventions, so both cases return NULL and
         -- the UI prints "set selling price" rather than drawing a bar.
         CASE WHEN NULLIF(t.selling_price, 0) IS NULL THEN NULL
              ELSE t.selling_price - (COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0)) END AS margin,
         CASE WHEN NULLIF(t.selling_price, 0) IS NULL THEN NULL
              ELSE ROUND(((t.selling_price - (COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0)))
                          / t.selling_price) * 100, 2) END AS margin_percent
    FROM tradings t
    LEFT JOIN pr ON pr.target_id = t.id
    LEFT JOIN ex ON ex.target_id = t.id
  )
  -- margin / margin_percent above are the ORIGINAL single-basis figures and are deliberately left
  -- exactly as they were: the admin dashboard renders them and must not shift. The _ex / _inc pair
  -- below is the new like-for-like view. They disagree on purpose — the original compares a
  -- VAT-inclusive price against a mostly VAT-exclusive cost, which is the very confusion this adds
  -- the basis tag to resolve.
  SELECT b.*,${profitOn('b.revenue_ex', 'b.cost_ex')} AS profit_ex,${marginPctOn('b.revenue_ex', 'b.cost_ex')} AS margin_ex_percent,${profitOn('b.revenue_inc', 'b.cost_inc')} AS profit_inc,${marginPctOn('b.revenue_inc', 'b.cost_inc')} AS margin_inc_percent
    FROM base b
   ORDER BY b.created_at DESC, b.name ASC`;
// Facilities can now receive allocation lines too, so they are no longer the odd one out with
// PR-only spend. A facility with no allocations reports exactly what it reported before.
const FACILITY_SPEND_SQL = `
  WITH pr AS (${prSpendCte('facility')}),
       ex AS (${allocSpendCte('facility')})
  SELECT f.id, f.name,
         COALESCE(pr.amt, 0)                       AS spent_prs,
         COALESCE(ex.amt, 0)                       AS spent_expenses,
         COALESCE(pr.amt, 0) + COALESCE(ex.amt, 0) AS spent
    FROM facilities f
    LEFT JOIN pr ON pr.target_id = f.id
    LEFT JOIN ex ON ex.target_id = f.id
   ORDER BY f.name ASC`;
const money2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const money2n = (v) => (v === null || v === undefined ? null : money2(v));
// The two basis blocks a spend row carries, shaped once so tradings and projects cannot drift.
// revenue / profit / marginPercent are null for an unpriced row; cost is always a real number
// because cost accrues whether or not a price has been set yet.
const basisBlock = (row, k) => ({
  revenue: money2n(row[`revenue_${k}`]),
  cost: money2(row[`cost_${k}`]),
  costPrs: money2(row[`cost_prs_${k}`]),
  costExpenses: money2(row[`cost_expenses_${k}`]),
  profit: money2n(row[`profit_${k}`]),
  marginPercent: money2n(row[`margin_${k}_percent`]),
});

// GET /api/projects/spend — per project: budget, spentPrs, spentExpenses, spent, remaining (0 floor)
// and overBudget (0 floor). Registered before /api/projects/:id so "spend" isn't read as an id.
app.get('/api/projects/spend', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const r = await query(PROJECT_SPEND_SQL);
    res.json(r.rows.map(row => ({
      projectId: row.id, name: row.name, status: row.status,
      budget: money2(row.budget), spentPrs: money2(row.spent_prs), spentExpenses: money2(row.spent_expenses),
      spent: money2(row.spent), remaining: money2(row.remaining), overBudget: money2(row.over_budget),
      // Additive. Every field above is unchanged; the dashboard reads only those.
      contractPrice: money2n(row.contract_price), contractPriceVat: row.contract_price_vat,
      exVat: basisBlock(row, 'ex'), incVat: basisBlock(row, 'inc'),
    })));
  } catch (err) { console.error('project spend error:', err); res.status(500).json({ error: err.message }); }
});

// GET /api/profit-rollup — the all-projects and all-tradings totals on both bases, summed in SQL
// so the screen never adds money up itself.
//
// Only PRICED rows are in the totals. An unpriced row has no revenue, so including its cost would
// report a company-wide loss made entirely of deals nobody has priced yet — the same invention the
// per-row NULLIF guard exists to prevent. `priced` and `total` ride along so the screen can say
// plainly how many rows the total covers.
const ROLLUP_SQL = (inner) => `
  SELECT * FROM (
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE revenue_ex IS NOT NULL)::int AS priced,
           COALESCE(SUM(revenue_ex)  FILTER (WHERE revenue_ex  IS NOT NULL), 0) AS rev_ex,
           COALESCE(SUM(cost_ex)     FILTER (WHERE revenue_ex  IS NOT NULL), 0) AS cost_ex,
           COALESCE(SUM(revenue_inc) FILTER (WHERE revenue_inc IS NOT NULL), 0) AS rev_inc,
           COALESCE(SUM(cost_inc)    FILTER (WHERE revenue_inc IS NOT NULL), 0) AS cost_inc
      FROM (${inner}) s
  ) a,
  LATERAL (SELECT ROUND(a.rev_ex - a.cost_ex, 2) AS profit_ex,
                  ROUND(a.rev_inc - a.cost_inc, 2) AS profit_inc,
                  CASE WHEN a.rev_ex = 0 THEN NULL
                       ELSE ROUND(((a.rev_ex - a.cost_ex) / a.rev_ex) * 100, 2) END AS margin_ex_percent,
                  CASE WHEN a.rev_inc = 0 THEN NULL
                       ELSE ROUND(((a.rev_inc - a.cost_inc) / a.rev_inc) * 100, 2) END AS margin_inc_percent) d`;
app.get('/api/profit-rollup', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const shape = (r) => ({
      total: r.total, priced: r.priced,
      exVat: { revenue: money2(r.rev_ex), cost: money2(r.cost_ex), profit: money2(r.profit_ex), marginPercent: money2n(r.margin_ex_percent) },
      incVat: { revenue: money2(r.rev_inc), cost: money2(r.cost_inc), profit: money2(r.profit_inc), marginPercent: money2n(r.margin_inc_percent) },
    });
    const [p, t] = await Promise.all([
      query(ROLLUP_SQL(PROJECT_SPEND_SQL)),
      query(ROLLUP_SQL(TRADING_SPEND_SQL)),
    ]);
    res.json({ vatRate: VAT_RATE, projects: shape(p.rows[0]), tradings: shape(t.rows[0]) });
  } catch (err) { console.error('profit rollup error:', err); res.status(500).json({ error: err.message }); }
});

// ====================== EXPENSES (parent) + ALLOCATIONS ======================
// An expense is ONE receipt with ONE total, split across one or more allocation lines. A line
// charges exactly one target — a project, a trading, or a facility — and the lines must sum to the
// parent's amount. The sum is checked here AND by a deferred constraint trigger in the DB, so an
// unbalanced expense cannot exist even if it is written from outside this API.
//
// Listing is per target (voided rows included, struck through on screen), so the audit trail stays
// visible where the money was charged. A split expense therefore appears under every target it
// touches, each showing ITS OWN share in `amount` alongside the receipt's `expenseTotal`.
const TARGET_KEY = { project: 'project_id', trading: 'trading_id', facility: 'facility_id' };
const TARGET_TABLE = { project: 'projects', trading: 'tradings', facility: 'facilities' };

// One allocation line as the UI needs it: its own share, plus enough of the parent to render the
// receipt it came from and to show the other targets it was split with.
function mapAllocation(r) {
  return r && {
    allocationId: Number(r.allocation_id), expenseId: Number(r.expense_id), serialNo: r.serial_no ?? null,
    projectId: r.project_id, tradingId: r.trading_id, facilityId: r.facility_id,
    amount: money2(r.amount), expenseTotal: money2(r.expense_total),
    isSplit: Number(r.alloc_count) > 1, allocationCount: Number(r.alloc_count),
    // How many purchase orders this voucher also pays — voiding it from a target's list reverses those too.
    poPaymentCount: Number(r.po_payment_count ?? 0),
    targets: r.targets || null,
    description: r.description, expenseDate: r.expense_date, payee: r.payee, referenceNo: r.reference_no,
    createdBy: r.created_by, createdAt: r.created_at,
    voidedAt: r.voided_at, voidedBy: r.voided_by, voidReason: r.void_reason,
  };
}

// A human-readable summary of how one receipt was split ("Casadi 600.00 · Trading X 400.00"), built
// in SQL so the browser never has to fetch the sibling lines to explain a split — and never has to
// add the shares up itself. It is correlated on e.id, so every query using it must expose the
// parent expense under the alias e. Shared by the per-target lists and the Expenses History, so a split reads
// identically on every screen instead of drifting between two copies of this expression.
const ALLOC_TARGETS_SUMMARY = `
         (SELECT string_agg(COALESCE(p2.name, t2.name, f2.name, '?') || ' ' || to_char(a2.amount, 'FM999999999990.00'), ' · ' ORDER BY a2.id)
            FROM expense_allocations a2
            LEFT JOIN projects   p2 ON p2.id = a2.project_id
            LEFT JOIN tradings   t2 ON t2.id = a2.trading_id
            LEFT JOIN facilities f2 ON f2.id = a2.facility_id
           WHERE a2.expense_id = e.id) AS targets`;

const ALLOCATION_SELECT = `
  SELECT ea.id AS allocation_id, ea.expense_id, ea.project_id, ea.trading_id, ea.facility_id,
         ea.amount, e.amount AS expense_total, e.serial_no, e.description,
         to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date,
         e.payee, e.reference_no, e.created_by, e.created_at,
         e.voided_at, e.voided_by, e.void_reason,
         (SELECT COUNT(*) FROM expense_allocations a2 WHERE a2.expense_id = e.id) AS alloc_count,
         (SELECT COUNT(*) FROM voucher_po_payments v2 WHERE v2.expense_id = e.id) AS po_payment_count,
${ALLOC_TARGETS_SUMMARY}
    FROM expense_allocations ea
    JOIN expenses e ON e.id = ea.expense_id`;

// GET the allocation lines charged to one target. Mounted for all three target types so no target is
// a second-class citizen (facilities used to have no expenses at all).
function mountExpenseList(path, target) {
  app.get(path, requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
    try {
      const r = await query(
        `${ALLOCATION_SELECT} WHERE ea.${TARGET_KEY[target]} = $1
          ORDER BY e.expense_date DESC, e.id DESC, ea.id ASC`, [req.params.id]);
      res.json(r.rows.map(mapAllocation));
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
mountExpenseList('/api/projects/:id/expenses', 'project');
mountExpenseList('/api/tradings/:id/expenses', 'trading');
mountExpenseList('/api/facilities/:id/expenses', 'facility');

// EXP-YYYY-NNNN, the voucher number. The SAME recipe as pr_number (:8363), po_number,
// delivery_number and request_number, not a parallel mechanism: read the highest number already
// issued under THIS YEAR's prefix, add one, zero-pad to four.
//
// Two details in that recipe are load-bearing rather than cosmetic. The year in the LIKE is what
// makes the sequence reset every January — in a new year the pattern matches nothing, so counter
// falls back to 1. And the zero-padding is what lets ORDER BY work at all: these are TEXT columns,
// so without the padding '0010' would sort below '009' and the max would be wrong.
//
// Takes a client because it runs inside the create transaction, unlike the other four which are
// standalone inserts.
async function nextExpenseSerial(client) {
  const year = new Date().getFullYear();
  const last = await client.query(
    `SELECT serial_no FROM expenses WHERE serial_no LIKE $1 ORDER BY serial_no DESC LIMIT 1`,
    [`EXP-${year}-%`]);
  let counter = 1;
  if (last.rows[0]) { const n = parseInt(last.rows[0].serial_no.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
  return `EXP-${year}-${String(counter).padStart(4, '0')}`;
}

// Shared validation for the parent receipt. Kept verbatim from the single-target version so nothing
// about what counts as a valid amount or date has changed.
function validateExpenseParent(b) {
  const description = String(b.description ?? '').trim();
  if (!description) return { error: 'Description is required' };
  if (description.length > 500) return { error: 'Description is too long (500 characters max)' };

  // Receipt amount as-is (VAT included). Rejected rather than silently rounded if it has more
  // than 2 decimals, since NUMERIC(14,2) would otherwise quietly change what was typed.
  const amountStr = String(b.amount ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(amountStr)) return { error: 'Amount must be a peso amount with up to 2 decimals, e.g. 1250.50' };
  const amount = Number(amountStr);
  if (!(amount > 0)) return { error: 'Amount must be greater than zero' };
  if (amount >= 1e12) return { error: 'Amount is too large' };

  const expenseDate = String(b.expenseDate ?? '').trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(expenseDate) ? new Date(`${expenseDate}T00:00:00Z`) : null;
  if (!parsed || isNaN(parsed) || parsed.toISOString().slice(0, 10) !== expenseDate) {
    return { error: 'Expense date must be a valid date (YYYY-MM-DD)' };
  }
  const todayManila = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  if (expenseDate > todayManila) return { error: 'Expense date cannot be in the future' };

  const optional = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
  return { description, amountStr, amount, expenseDate, payee: optional(b.payee, 200), referenceNo: optional(b.referenceNo, 100) };
}

// Normalises the allocation lines and proves they balance. Money is compared in CENTAVOS as integers
// — summing 0.1-style floats and comparing to a total is exactly how a split silently fails to add
// up by a centavo.
// The per-line half of the split validation: shape, amount and exactly-one-target for each line.
// Split out of validateAllocations so a voucher that mixes expense lines with PO payments reads its
// expense lines through the SAME code, not a copy that could drift.
function parseAllocationLines(raw) {
  if (raw.length > 50) return { error: 'Too many allocation lines (50 max)' };
  const lines = [];
  let centavos = 0;
  for (const [i, a] of raw.entries()) {
    const n = i + 1;
    const amtStr = String(a?.amount ?? '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(amtStr)) return { error: `Line ${n}: amount must be a peso amount with up to 2 decimals` };
    if (!(Number(amtStr) > 0)) return { error: `Line ${n}: amount must be greater than zero` };
    const picked = ['project', 'trading', 'facility'].filter(k => {
      const v = a?.[`${k}Id`];
      return v !== undefined && v !== null && String(v).trim() !== '';
    });
    if (picked.length === 0) return { error: `Line ${n}: pick a project, trading or facility to charge` };
    if (picked.length > 1) return { error: `Line ${n}: a line can only charge ONE target, got ${picked.length}` };
    // Optional GL account (a gl_accounts id). Absent / blank = none.
    const glRaw = a?.glAccountId;
    let glAccountId = null;
    if (glRaw !== undefined && glRaw !== null && String(glRaw).trim() !== '') {
      if (!/^\d+$/.test(String(glRaw).trim())) return { error: `Line ${n}: invalid GL account` };
      glAccountId = Number(String(glRaw).trim());
    }
    lines.push({ kind: picked[0], targetId: String(a[`${picked[0]}Id`]).trim(), amountStr: amtStr, glAccountId });
    centavos += Math.round(Number(amtStr) * 100);
  }
  return { lines, centavos };
}

function validateAllocations(raw, totalStr) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'At least one allocation line is required' };
  const parsed = parseAllocationLines(raw);
  if (parsed.error) return parsed;
  const totalCentavos = Math.round(Number(totalStr) * 100);
  if (parsed.centavos !== totalCentavos) {
    return { error: `Allocations total ${(parsed.centavos / 100).toFixed(2)} but the expense is ${(totalCentavos / 100).toFixed(2)} — they must be equal` };
  }
  return { lines: parsed.lines };
}

// ---------------------------------------------------------------------------------------------------
// DISBURSEMENT VOUCHER additions. A voucher is the expense above; these validate the two things it
// gained — payment details on the header, and PO-payment lines beside the expense lines.
// ---------------------------------------------------------------------------------------------------
const PAYMENT_MODES = ['cash', 'check', 'bank_transfer', 'petty_cash'];

// Payment details. All optional (an expense-only voucher is valid exactly as it always was), but
// they hang together: a check number only means something on a check payment, and a check payment
// without its number is not a record anyone can reconcile against the bank.
function validateVoucherHeader(b) {
  const optional = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
  const paymentMode = optional(b.paymentMode, 20);
  if (paymentMode && !PAYMENT_MODES.includes(paymentMode)) {
    return { error: "Payment mode must be 'cash', 'check', 'bank_transfer' or 'petty_cash'" };
  }
  const checkNo = optional(b.checkNo, 50);
  const bank = optional(b.bank, 100);
  const checkDateRaw = String(b.checkDate ?? '').trim();
  let checkDate = null;
  if (checkDateRaw) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(checkDateRaw) ? new Date(`${checkDateRaw}T00:00:00Z`) : null;
    // A check date MAY be in the future: post-dated checks are ordinary. Only a real calendar date is required.
    if (!d || isNaN(d) || d.toISOString().slice(0, 10) !== checkDateRaw) return { error: 'Check date must be a valid date (YYYY-MM-DD)' };
    checkDate = checkDateRaw;
  }
  if (paymentMode !== 'check' && (checkNo || bank || checkDate)) {
    return { error: 'Check number, bank and check date only apply to a check payment' };
  }
  if (paymentMode === 'check' && !checkNo) return { error: 'A check payment needs the check number' };
  return { paymentMode, checkNo, bank, checkDate };
}

// The lines of a voucher: expense lines, PO-payment lines, or both, and at least one. With NO PO
// lines this is the original validation untouched, so an expense-only voucher is checked exactly as
// before. With PO lines, the two kinds together must equal the voucher total — in integer centavos,
// for the same reason the expense split always has been.
function validateVoucherLines(b, totalStr) {
  const rawP = b.poPayments;
  if (rawP !== undefined && rawP !== null && !Array.isArray(rawP)) return { error: 'poPayments must be a list' };
  if (!Array.isArray(rawP) || rawP.length === 0) {
    const r = validateAllocations(b.allocations, totalStr);
    return r.error ? r : { lines: r.lines, poLines: [] };
  }
  if (rawP.length > 50) return { error: 'Too many PO payment lines (50 max)' };

  const poLines = [];
  const seen = new Set();
  let poCentavos = 0;
  for (const [i, p] of rawP.entries()) {
    const n = i + 1;
    const id = String(p?.purchaseOrderId ?? '').trim();
    if (!id) return { error: `PO line ${n}: choose a purchase order` };
    // The same PO twice on one voucher is a slip, not a split: one voucher, one amount per PO.
    if (seen.has(id)) return { error: `PO line ${n}: that purchase order is already on this voucher — combine them into one line` };
    seen.add(id);
    const amtStr = String(p?.amount ?? '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(amtStr)) return { error: `PO line ${n}: amount must be a peso amount with up to 2 decimals` };
    if (!(Number(amtStr) > 0)) return { error: `PO line ${n}: amount must be greater than zero` };
    poLines.push({ purchaseOrderId: id, amountStr: amtStr });
    poCentavos += Math.round(Number(amtStr) * 100);
  }

  const rawA = b.allocations;
  if (rawA !== undefined && rawA !== null && !Array.isArray(rawA)) return { error: 'allocations must be a list' };
  let lines = [], allocCentavos = 0;
  if (Array.isArray(rawA) && rawA.length > 0) {
    const parsed = parseAllocationLines(rawA);
    if (parsed.error) return parsed;
    lines = parsed.lines; allocCentavos = parsed.centavos;
  }
  const totalCentavos = Math.round(Number(totalStr) * 100);
  if (poCentavos + allocCentavos !== totalCentavos) {
    return { error: `The lines total ${((poCentavos + allocCentavos) / 100).toFixed(2)} (PO payments ${(poCentavos / 100).toFixed(2)}, expenses ${(allocCentavos / 100).toFixed(2)}) but the voucher is ${(totalCentavos / 100).toFixed(2)} — they must be equal` };
  }
  return { lines, poLines };
}

// Statuses a purchase order can no longer be paid against. 'rejected' is the existing rule for a
// PO that does not count (prSpendCte). 'cancelled' is added here: a cancelled order owes the
// supplier nothing, so a NEW payment against it is refused and it drops out of the picker.
const UNPAYABLE_PO_STATUSES = ['rejected', 'cancelled'];

const PO_PAYMENT_SELECT = `
  SELECT vp.id, vp.expense_id, vp.purchase_order_id, vp.amount,
         po.po_number, po.status AS po_status, po.amount AS po_total,
         COALESCE(s.name, po.client) AS supplier
    FROM voucher_po_payments vp
    JOIN purchase_orders po ON po.id = vp.purchase_order_id
    LEFT JOIN suppliers s ON s.id = po.supplier_id`;

function mapPoPayment(r) {
  return r && {
    id: Number(r.id), expenseId: Number(r.expense_id), purchaseOrderId: r.purchase_order_id,
    poNumber: r.po_number, supplier: r.supplier ?? null,
    poTotal: money2(r.po_total), amount: money2(r.amount), poStatus: r.po_status,
  };
}

// Direct entry, no approval step (Accounting + Admin/owner). Who logged it comes from the login,
// never the body. Allowed on a Completed project too — receipts routinely arrive after the job ends.
//
// The whole receipt is one transaction: parent, then every line. The balance trigger is DEFERRED, so
// it fires once at COMMIT rather than rejecting the first line for not yet equalling the total.
app.post('/api/expenses', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  const b = req.body || {};
  const v = validateExpenseParent(b);
  if (v.error) return res.status(400).json({ error: v.error });
  const h = validateVoucherHeader(b);
  if (h.error) return res.status(400).json({ error: h.error });
  const a = validateVoucherLines(b, v.amountStr);
  if (a.error) return res.status(400).json({ error: a.error });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    // Every target must exist. Checked inside the transaction so a target deleted mid-request still
    // fails cleanly rather than relying on the FK error text.
    for (const l of a.lines) {
      const t = await client.query(`SELECT id FROM ${TARGET_TABLE[l.kind]} WHERE id = $1`, [l.targetId]);
      if (!t.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: `${l.kind} not found: ${l.targetId}` }); }
      if (l.glAccountId !== null) {
        const g = await client.query('SELECT id, name, active FROM gl_accounts WHERE id = $1', [l.glAccountId]);
        if (!g.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: `GL account not found: ${l.glAccountId}` }); }
        if (!g.rows[0].active) { await client.query('ROLLBACK'); return res.status(400).json({ error: `GL account "${g.rows[0].name}" is inactive — pick an active one` }); }
      }
    }
    // Every PO being paid must exist and be one a payment can still be made against. Overpaying is
    // NOT checked here on purpose: it is allowed, and shown as 'overpaid' on the payable instead.
    for (const l of a.poLines) {
      const po = await client.query(
        `SELECT id, po_number, status, COALESCE(order_type, 'purchase') AS order_type FROM purchase_orders WHERE id = $1`,
        [l.purchaseOrderId]);
      const row = po.rows[0];
      if (!row) { await client.query('ROLLBACK'); return res.status(404).json({ error: `purchase order not found: ${l.purchaseOrderId}` }); }
      if (row.order_type === 'sales') { await client.query('ROLLBACK'); return res.status(400).json({ error: `${row.po_number} is a sales order, not a purchase order` }); }
      if (UNPAYABLE_PO_STATUSES.includes(row.status)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `${row.po_number} is ${row.status} — nothing is payable against it` });
      }
    }
    // The voucher number, retried on collision. The read-then-increment recipe is inherently racy
    // and expenses_serial_no_key is what catches it — but here the insert is inside a transaction
    // carrying the allocation lines, so letting a 23505 escape would throw away the whole receipt
    // over a number we can simply re-read. The SAVEPOINT is what makes the retry possible at all:
    // an error aborts the transaction otherwise, and nothing further could run inside it.
    //
    // The balance trigger is DEFERRED, so rolling back to this savepoint does not trip it.
    let expenseId = null, serialNo = null;
    for (let attempt = 0; attempt < 5 && expenseId === null; attempt++) {
      serialNo = await nextExpenseSerial(client);
      await client.query('SAVEPOINT serial_try');
      try {
        const parent = await client.query(
          `INSERT INTO expenses (serial_no, description, amount, expense_date, payee, reference_no, created_by, created_by_id,
                                 payment_mode, check_no, bank, check_date)
           VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12::date) RETURNING id`,
          [serialNo, v.description, v.amountStr, v.expenseDate, v.payee, v.referenceNo,
           req.user?.name || null, req.user?.id != null ? String(req.user.id) : null,
           h.paymentMode, h.checkNo, h.bank, h.checkDate]
        );
        expenseId = parent.rows[0].id;
        await client.query('RELEASE SAVEPOINT serial_try');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT serial_try');
        if (e.code === '23505' && String(e.constraint || '').includes('serial_no')) continue;
        throw e;
      }
    }
    if (expenseId === null) {
      await client.query('ROLLBACK');
      return res.status(503).json({ error: 'Could not assign a voucher number — please try again' });
    }
    for (const l of a.lines) {
      await client.query(
        `INSERT INTO expense_allocations (expense_id, project_id, trading_id, facility_id, amount, gl_account_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [expenseId, l.kind === 'project' ? l.targetId : null, l.kind === 'trading' ? l.targetId : null,
         l.kind === 'facility' ? l.targetId : null, l.amountStr, l.glAccountId]
      );
    }
    for (const l of a.poLines) {
      await client.query(
        `INSERT INTO voucher_po_payments (expense_id, purchase_order_id, amount) VALUES ($1, $2, $3)`,
        [expenseId, l.purchaseOrderId, l.amountStr]);
    }
    await client.query('COMMIT');
    const r = await query(`${ALLOCATION_SELECT} WHERE ea.expense_id = $1 ORDER BY ea.id ASC`, [expenseId]);
    const pp = await query(`${PO_PAYMENT_SELECT} WHERE vp.expense_id = $1 ORDER BY vp.id ASC`, [expenseId]);
    res.status(201).json({ expenseId: Number(expenseId), serialNo, allocations: r.rows.map(mapAllocation), poPayments: pp.rows.map(mapPoPayment) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // A purchase order deleted between the check above and the insert.
    if (err.code === '23503') return res.status(409).json({ error: 'A purchase order on this voucher no longer exists — reload and try again' });
    // The deferred balance trigger and the one-target CHECK both surface as 23514.
    if (err.code === '23514') return res.status(400).json({ error: err.message });
    console.error('expense create error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// VOID, never delete: the rows stay for the audit trail and simply stop counting toward spend. One
// void takes the WHOLE receipt out — every allocation line of a split at once — because each spend
// CTE joins back to this parent and filters on voided_at.
app.post('/api/expenses/:id/void', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void an expense' });
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Expense not found' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT id, voided_at FROM expenses WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!cur.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Expense not found' }); }
    if (cur.rows[0].voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This expense is already voided' }); }
    await client.query(
      `UPDATE expenses SET voided_at = NOW(), voided_by = $1, voided_by_id = $2, void_reason = $3, updated_at = NOW()
        WHERE id = $4`,
      [req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason.slice(0, 500), req.params.id]
    );
    await client.query('COMMIT');
    const r = await query(`${ALLOCATION_SELECT} WHERE ea.expense_id = $1 ORDER BY ea.id ASC`, [req.params.id]);
    const pp = await query(`${PO_PAYMENT_SELECT} WHERE vp.expense_id = $1 ORDER BY vp.id ASC`, [req.params.id]);
    res.json({ expenseId: Number(req.params.id), allocations: r.rows.map(mapAllocation), poPayments: pp.rows.map(mapPoPayment) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// EDIT PAYMENT DETAILS of a saved voucher. Only the payment mode and its check details can change;
// lines, amounts, PO payments, Project For, GL accounts and the number still need void + re-entry.
// A mode change moves no spend and no payable (those read lines, never the mode); the one figure it
// does move is the Petty Cash Fund, whose Spent is the live petty_cash vouchers dated on/after its
// opening date -- so the effect on that balance is computed here and returned for the screen to show.
const MODE_NAME = { cash: 'Cash', check: 'Check', bank_transfer: 'Bank transfer', petty_cash: 'Petty cash' };
const VOUCHER_EDIT_FIELDS = [['payment_mode', 'paymentMode'], ['check_no', 'checkNo'], ['bank', 'bank'], ['check_date', 'checkDate']];

async function planPaymentEdit(db, id, body, lock) {
  const cur = (await db.query(
    `SELECT id, serial_no, amount, to_char(expense_date,'YYYY-MM-DD') AS expense_date, voided_at,
            payment_mode, check_no, bank, to_char(check_date,'YYYY-MM-DD') AS check_date
       FROM expenses WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!cur) return { status: 404, error: 'Voucher not found' };
  if (cur.voided_at) return { status: 409, error: 'A voided voucher cannot be edited' };
  const b = body || {};
  if (!PAYMENT_MODES.includes(String(b.paymentMode ?? '').trim())) return { status: 400, error: "Choose a payment mode: cash, check, bank transfer or petty cash" };
  // Leaving Check clears the check details instead of refusing them, so a stale check number can't linger.
  const isCheck = String(b.paymentMode).trim() === 'check';
  const h = validateVoucherHeader({ paymentMode: b.paymentMode, checkNo: isCheck ? b.checkNo : '', bank: isCheck ? b.bank : '', checkDate: isCheck ? b.checkDate : '' });
  if (h.error) return { status: 400, error: h.error };
  const next = { payment_mode: h.paymentMode, check_no: h.checkNo, bank: h.bank, check_date: h.checkDate };
  const changes = VOUCHER_EDIT_FIELDS.filter(([col]) => (cur[col] ?? null) !== (next[col] ?? null))
    .map(([col, key]) => ({ field: col, key, oldValue: cur[col] ?? null, newValue: next[col] ?? null }));
  if (!changes.length) return { status: 400, error: 'Nothing changed' };
  // PCF effect: into petty cash lowers the fund balance by the amount, out of it raises it -- but only
  // when the voucher is dated on/after the fund's opening date (earlier vouchers never counted).
  const wasPcf = cur.payment_mode === 'petty_cash', willPcf = next.payment_mode === 'petty_cash';
  let pcf = { direction: null, balanceChange: '0.00', counts: false };
  if (wasPcf !== willPcf) {
    const s = await pcfSettings();
    const counts = !!s && cur.expense_date >= s.openingDate;
    const c = counts ? Math.round(Number(cur.amount) * 100) : 0;
    pcf = { direction: willPcf ? 'in' : 'out', balanceChange: fromCents(willPcf ? -c : c), counts, amount: money2s(cur.amount) };
  }
  return { cur, next, changes, pcf };
}

app.post('/api/expenses/:id/payment/preview', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Voucher not found' });
  try {
    const p = await planPaymentEdit({ query }, req.params.id, req.body, false);
    if (p.error) return res.status(p.status).json({ error: p.error });
    res.json({ changes: p.changes, pcf: p.pcf });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/expenses/:id/payment', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Voucher not found' });
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500) || null;
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const p = await planPaymentEdit(client, req.params.id, req.body, true);
    if (p.error) { await client.query('ROLLBACK'); return res.status(p.status).json({ error: p.error }); }
    await client.query(
      `UPDATE expenses SET payment_mode = $1, check_no = $2, bank = $3, check_date = $4::date, updated_at = NOW() WHERE id = $5`,
      [p.next.payment_mode, p.next.check_no, p.next.bank, p.next.check_date, req.params.id]);
    for (const c of p.changes) {
      await client.query(
        `INSERT INTO voucher_edit_log (expense_id, field, old_value, new_value, edited_by, edited_by_id, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [req.params.id, c.field, c.oldValue, c.newValue, req.user?.name || null, req.user?.id != null ? String(req.user.id) : null, reason]);
    }
    await client.query('COMMIT');
    res.json({ expenseId: Number(req.params.id), serialNo: p.cur.serial_no, paymentMode: p.next.payment_mode, checkNo: p.next.check_no,
      bank: p.next.bank, checkDate: p.next.check_date, changes: p.changes, pcf: p.pcf });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('voucher payment edit error:', err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// The edit history shown at the bottom of a voucher's detail, newest first.
app.get('/api/expenses/:id/edits', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Voucher not found' });
  try {
    const r = await query(
      `SELECT id, field, old_value, new_value, edited_by, edited_at, reason FROM voucher_edit_log WHERE expense_id = $1 ORDER BY id DESC`,
      [req.params.id]);
    res.json({ edits: r.rows.map(x => ({ id: Number(x.id), field: x.field, oldValue: x.old_value, newValue: x.new_value,
      editedBy: x.edited_by, editedAt: x.edited_at, reason: x.reason })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ============================== EXPENSES HISTORY ==============================
// GET /api/expenses — every receipt, newest first, as a reconciliation surface: the voucher number
// to match against the physical paper, and what it was charged to.
//
// ONE ROW PER RECEIPT, not per allocation line. The per-target lists above deliberately do the
// opposite (a split expense appears under each target it touches, showing that target's share),
// because they answer "what was charged to this project". This answers "what vouchers exist", and
// there a split receipt must appear exactly once or the count of vouchers would not match the count
// of pieces of paper.
//
// Read-only on purpose: voiding stays on the per-target list, next to the share it affects, so an
// accidental void from a long history list is not even possible here.
//
// Every peso figure — each row's total, each share, and the summary totals — is produced by SQL.
// The browser renders what it is given and adds nothing up.
app.get('/api/expenses', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const q = req.query || {};
    const dateOrNull = (v) => { const t = String(v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null; };
    const from = dateOrNull(q.from), to = dateOrNull(q.to);
    if (from && to && from > to) return res.status(400).json({ error: 'The "from" date is after the "to" date' });

    // Anything unrecognised means 'all'. A filter that silently hid rows would be worse than no
    // filter at all on a surface whose job is to prove nothing is missing.
    const status = ['active', 'voided'].includes(String(q.status)) ? String(q.status) : 'all';

    // target=project:PRJ-123 — the kind resolves through TARGET_KEY, the same whitelist the spend
    // CTEs use, so the column name can never come from the request.
    let targetCol = null, targetParam = 0;
    const params = [], where = [];
    const rawTarget = String(q.target ?? '').trim();
    if (rawTarget) {
      const i = rawTarget.indexOf(':');
      const kind = i === -1 ? '' : rawTarget.slice(0, i);
      const id = i === -1 ? '' : rawTarget.slice(i + 1).trim();
      if (!TARGET_KEY[kind] || !id) return res.status(400).json({ error: 'target must be kind:id, e.g. project:PRJ-1' });
      targetCol = TARGET_KEY[kind];
      params.push(id); targetParam = params.length;
      // EXISTS, never a JOIN: joining the allocations in would return a split receipt once per
      // matching line and double its amount in the totals below.
      where.push(`EXISTS (SELECT 1 FROM expense_allocations a WHERE a.expense_id = e.id AND a.${targetCol} = $${targetParam})`);
    }
    if (from) { params.push(from); where.push(`e.expense_date >= $${params.length}::date`); }
    if (to)   { params.push(to);   where.push(`e.expense_date <= $${params.length}::date`); }
    if (status === 'active') where.push('e.voided_at IS NULL');
    if (status === 'voided') where.push('e.voided_at IS NOT NULL');
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // When a target filter is on, this is that target's share of each receipt — the figure that
    // actually ties to the project's spend, as opposed to the receipt's full face value.
    const hereJoin = targetCol ? `
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(a.amount), 0) AS amt FROM expense_allocations a
         WHERE a.expense_id = e.id AND a.${targetCol} = $${targetParam}
      ) h ON true` : '';

    // The summary describes the WHOLE filtered set, not the page, so paging cannot change a total.
    // Active and voided are summed separately and never added together: a voided voucher counts
    // toward nothing, and one grand total would quietly put it back.
    const sums = await query(`
      SELECT COUNT(*)::int                                                  AS count,
             COUNT(*) FILTER (WHERE e.voided_at IS NULL)::int               AS active_count,
             COUNT(*) FILTER (WHERE e.voided_at IS NOT NULL)::int           AS voided_count,
             COALESCE(SUM(e.amount) FILTER (WHERE e.voided_at IS NULL), 0)     AS active_total,
             COALESCE(SUM(e.amount) FILTER (WHERE e.voided_at IS NOT NULL), 0) AS voided_total
             ${targetCol ? ', COALESCE(SUM(h.amt) FILTER (WHERE e.voided_at IS NULL), 0) AS active_allocated_total' : ''}
        FROM expenses e${hereJoin}
       ${whereSql}`, params);

    const pg = pageClause(req, params.length + 1);
    const rows = await query(`
      SELECT e.id, e.serial_no, to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date,
             e.description, e.amount, e.payee, e.reference_no,
             e.payment_mode, e.check_no, e.bank, to_char(e.check_date, 'YYYY-MM-DD') AS check_date,
             e.created_by, e.created_at, e.voided_at, e.voided_by, e.void_reason,
             (SELECT COUNT(*) FROM expense_allocations a2 WHERE a2.expense_id = e.id) AS alloc_count,
      ${ALLOC_TARGETS_SUMMARY},
             (SELECT json_agg(json_build_object(
                        'kind', CASE WHEN a3.project_id IS NOT NULL THEN 'project'
                                     WHEN a3.trading_id IS NOT NULL THEN 'trading' ELSE 'facility' END,
                        'targetId', COALESCE(a3.project_id, a3.trading_id, a3.facility_id),
                        'name', COALESCE(p3.name, t3.name, f3.name),
                        'glAccount', g3.name,
                        'amount', a3.amount) ORDER BY a3.id)
                FROM expense_allocations a3
                LEFT JOIN projects   p3 ON p3.id = a3.project_id
                LEFT JOIN tradings   t3 ON t3.id = a3.trading_id
                LEFT JOIN facilities f3 ON f3.id = a3.facility_id
                LEFT JOIN gl_accounts g3 ON g3.id = a3.gl_account_id
               WHERE a3.expense_id = e.id) AS allocations,
             (SELECT json_agg(json_build_object(
                        'id', x.id, 'purchaseOrderId', x.purchase_order_id, 'poNumber', x.po_number,
                        'supplier', x.supplier, 'poTotal', x.po_total, 'amount', x.amount,
                        'allocName', x.alloc_name, 'allocType', x.alloc_type, 'allocId', x.alloc_id) ORDER BY x.id)
                FROM (SELECT v3.id, v3.purchase_order_id, v3.amount, po3.po_number, po3.amount AS po_total,
                             COALESCE(s3.name, po3.client) AS supplier, ${PO_ALLOC_COLS}
                        FROM voucher_po_payments v3
                        JOIN purchase_orders po3 ON po3.id = v3.purchase_order_id
                        LEFT JOIN suppliers s3 ON s3.id = po3.supplier_id
                        LEFT JOIN purchase_requests pr ON pr.id = po3.purchase_request_id
                        ${PO_ALLOC_JOINS}
                       WHERE v3.expense_id = e.id) x) AS po_payments
             ${targetCol ? ', h.amt AS allocated_here' : ''}
        FROM expenses e${hereJoin}
       ${whereSql}
       -- expense_date is the voucher's own date and is what a reconciliation reads down; id breaks
       -- ties so two receipts dated the same day keep a stable, repeatable order across pages.
       ORDER BY e.expense_date DESC, e.id DESC${pg.sql}`, [...params, ...pg.params]);

    const sm = sums.rows[0];
    res.json({
      expenses: rows.rows.map(r => ({
        expenseId: Number(r.id), serialNo: r.serial_no,
        expenseDate: r.expense_date, description: r.description,
        amount: money2(r.amount),
        allocatedHere: r.allocated_here === undefined ? null : money2(r.allocated_here),
        allocationCount: Number(r.alloc_count), isSplit: Number(r.alloc_count) > 1,
        targets: r.targets || null,
        allocations: (r.allocations || []).map(a => ({ ...a, amount: money2(a.amount) })),
        // Payment details and the PO-payment lines. Absent on an expense-only voucher, so those rows
        // read exactly as they always did, plus null/empty for the new fields.
        paymentMode: r.payment_mode ?? null, checkNo: r.check_no ?? null, bank: r.bank ?? null, checkDate: r.check_date ?? null,
        // Each PO line also says what that PO was bought for (the Disbursement Report's Project For column).
        poPayments: (r.po_payments || []).map(({ allocName, allocType, allocId, ...p }) => ({
          ...p, poTotal: money2(p.poTotal), amount: money2(p.amount),
          ...mapPoAllocation({ alloc_name: allocName, alloc_type: allocType, alloc_id: allocId }),
        })),
        poPaymentCount: (r.po_payments || []).length,
        payee: r.payee, referenceNo: r.reference_no,
        createdBy: r.created_by, createdAt: r.created_at,
        status: r.voided_at ? 'voided' : 'active',
        voidedAt: r.voided_at, voidedBy: r.voided_by, voidReason: r.void_reason,
      })),
      summary: {
        count: sm.count, activeCount: sm.active_count, voidedCount: sm.voided_count,
        activeTotal: money2(sm.active_total), voidedTotal: money2(sm.voided_total),
        activeAllocatedTotal: sm.active_allocated_total === undefined ? null : money2(sm.active_allocated_total),
      },
      filters: { from, to, status, target: rawTarget || null },
    });
  } catch (err) {
    console.error('expense history error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================== PAYABLES (derived on read) ==============================
// What Kimoel still owes each supplier, per purchase order. NOTHING here is stored: the amount owed
// is the PO's own amount, the paid figure is the sum of its non-voided voucher payments, and the
// balance and status fall out of those two on every read — so a voided voucher puts the balance
// back with no second write and nothing to drift.
//
// THE AMOUNT OWED is purchase_orders.amount. Reconciled against all 23 real POs, it is the
// VAT-INCLUSIVE grand total as printed on the PO: it equals the purchase request's ex-VAT
// final_total x 1.12 to the centavo on every one (KTCI-2026-0021: 9,200.00 ex -> 10,304.00). That
// is the right basis for "what the supplier will actually be paid", and deliberately NOT the
// ex-VAT figure the spend views use for cost.
//
// Same statuses and the same +/-0.004 tolerance as billing receivables, so the two read alike:
// unpaid, partial, paid, and 'overpaid' (more paid than owed — allowed, never refused, but shown so
// a keying slip is noticed).
const payablesRoles = ['owner', 'admin', 'accounting'];

// A due date, only when the terms genuinely state one. Anything else is null, because a guessed
// date would flag a payable overdue on no evidence.
//
// WHERE THE CLOCK STARTS matters. 21 of the 23 real POs say "30 days from receipt/acceptance":
// net 30 counted from when the goods were received, not from the PO date. Counting from the PO date
// would put the due date before the goods arrived and show an on-time payable as overdue. So when
// the terms name receipt/delivery/acceptance the clock starts at the received date (null if not yet
// received — nothing is due yet), and otherwise at the PO date.
function derivePoDueDate(terms, poDate, receivedDate) {
  const t = String(terms || '').trim().toLowerCase();
  if (!t) return null;
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  // Split or milestone terms ("50% downpayment, 50% balance upon completion") have no single due date.
  if (/%|\bdp\b|down\s*-?\s*payment|split|milestone|progress|upon\s+completion|balance/.test(t)) return null;
  const fromReceipt = /\b(from|after|upon|on)\b[^,;]*\b(receipt|receiving|received|delivery|acceptance|invoice)\b/.test(t);
  if (/\b(cod|cash on delivery)\b/.test(t)) return isDate(receivedDate) ? receivedDate : null;
  const m = /\b(\d{1,3})\s*(?:calendar\s+)?days?\b/.exec(t) || /\bnet\s*[-/ ]?\s*(\d{1,3})\b/.exec(t);
  if (!m) return null;
  const days = Number(m[1]);
  if (!Number.isFinite(days) || days <= 0 || days > 365) return null;
  const anchor = fromReceipt ? receivedDate : poDate;
  if (!isDate(anchor)) return null;
  const d = new Date(`${anchor}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const PAYABLE_SELECT = `
  SELECT po.id, po.po_number, po.status AS po_status, po.payment_terms, po.supplier_id, po.vat_type,
         COALESCE(s.name, po.client) AS supplier,
         po.amount AS po_total,
         to_char(COALESCE(po.doc_date, po.created_date), 'YYYY-MM-DD')      AS po_date,
         to_char(po.received_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD')   AS received_date,
         to_char((NOW() AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD')    AS today,
         COALESCE(paid.paid, 0) AS paid_total, COALESCE(paid.n, 0) AS payment_count,
         ${PO_ALLOC_COLS}
    FROM purchase_orders po
    LEFT JOIN purchase_requests pr ON pr.id = po.purchase_request_id
    ${PO_ALLOC_JOINS}
    LEFT JOIN suppliers s ON s.id = po.supplier_id
    LEFT JOIN (SELECT vp.purchase_order_id, SUM(vp.amount) AS paid, COUNT(*) AS n
                 FROM voucher_po_payments vp
                 JOIN expenses e ON e.id = vp.expense_id
                WHERE e.voided_at IS NULL
                GROUP BY vp.purchase_order_id) paid ON paid.purchase_order_id = po.id
   WHERE COALESCE(po.order_type, 'purchase') <> 'sales'`;

function mapPayable(r) {
  // A rejected or cancelled order owes nothing. If money has nevertheless gone out against it, the
  // 0 owed makes that read as an overpayment — which is exactly what it is.
  const unpayable = UNPAYABLE_PO_STATUSES.includes(r.po_status);
  const owed = unpayable ? 0 : Number(r.po_total ?? 0);
  const paid = Number(r.paid_total ?? 0);
  const balance = biRound2(owed - paid);
  const status = balance < -0.004 ? 'overpaid'
    : balance <= 0.004 ? 'paid'
    : paid > 0.004 ? 'partial'
    : 'unpaid';
  const dueDate = unpayable ? null : derivePoDueDate(r.payment_terms, r.po_date, r.received_date);
  const overdue = !unpayable && balance > 0.004 && !!dueDate && dueDate < r.today;
  return {
    id: r.id, poNumber: r.po_number, supplier: r.supplier ?? null, supplierId: r.supplier_id ?? null,
    poDate: r.po_date, receivedDate: r.received_date ?? null, poStatus: r.po_status, unpayable,
    paymentTerms: r.payment_terms ?? null,
    // The PO's own printed total, always. For a rejected/cancelled order the AMOUNT OWED is 0 (so the
    // balance reads as an overpayment if money went out) but the document still has its total.
    poTotal: Number(r.po_total ?? 0).toFixed(2),
    paidTotal: paid.toFixed(2), balance: balance.toFixed(2),
    overpaidAmount: balance < -0.004 ? biRound2(-balance).toFixed(2) : '0.00',
    paymentCount: Number(r.payment_count ?? 0),
    ...mapPoAllocation(r),
    status, overdue, dueDate,
    amountOverdue: overdue ? balance.toFixed(2) : '0.00',
    payments: [],
  };
}

app.get('/api/payables', requireRole(payablesRoles), async (req, res) => {
  try {
    const r = await query(`${PAYABLE_SELECT} ORDER BY COALESCE(po.doc_date, po.created_date) DESC, po.po_number DESC`);
    // An order that cannot be paid is listed only if money has already gone out against it, so a
    // payment to a cancelled order is never invisible.
    let rows = r.rows.map(mapPayable).filter(x => !x.unpayable || x.paymentCount > 0);

    const supplierId = String(req.query.supplierId || '').trim();
    if (supplierId) rows = rows.filter(x => x.supplierId === supplierId);
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q) rows = rows.filter(x => `${x.poNumber} ${x.supplier || ''}`.toLowerCase().includes(q));
    // The voucher form's picker: only orders a NEW payment may be made against.
    if (String(req.query.payable || '') === '1') rows = rows.filter(x => !x.unpayable);

    // The summary describes the set BEFORE the status filter, so the totals and the filter chips
    // stay put while someone narrows the table. Outstanding sums POSITIVE balances only: an overpaid
    // order owes nothing, and letting its negative balance net off another supplier's debt would
    // hide both.
    const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);
    const summary = {
      count: rows.length,
      outstanding: sum(rows, x => Math.max(Number(x.balance), 0)).toFixed(2),
      overdueCount: rows.filter(x => x.overdue).length,
      overdueAmount: sum(rows.filter(x => x.overdue), x => Number(x.balance)).toFixed(2),
      overpaidCount: rows.filter(x => x.status === 'overpaid').length,
      overpaidAmount: sum(rows, x => Number(x.overpaidAmount)).toFixed(2),
      unpaidCount: rows.filter(x => x.status === 'unpaid').length,
      partialCount: rows.filter(x => x.status === 'partial').length,
      paidCount: rows.filter(x => x.status === 'paid').length,
    };

    const status = String(req.query.status || '').trim().toLowerCase();
    if (status === 'overdue') rows = rows.filter(x => x.overdue);
    else if (['unpaid', 'partial', 'paid', 'overpaid'].includes(status)) rows = rows.filter(x => x.status === status);

    // Which vouchers paid each order — every line, voided ones included and flagged, so the history
    // shows a reversed payment instead of quietly omitting it.
    if (rows.length) {
      const pays = await query(
        `SELECT vp.purchase_order_id, vp.id AS payment_id, vp.amount, e.id AS voucher_id, e.serial_no,
                to_char(e.expense_date, 'YYYY-MM-DD') AS paid_on, e.payment_mode, e.check_no,
                e.voided_at, e.void_reason
           FROM voucher_po_payments vp JOIN expenses e ON e.id = vp.expense_id
          WHERE vp.purchase_order_id = ANY($1)
          ORDER BY e.expense_date, vp.id`, [rows.map(x => x.id)]);
      const by = new Map();
      for (const p of pays.rows) {
        if (!by.has(p.purchase_order_id)) by.set(p.purchase_order_id, []);
        by.get(p.purchase_order_id).push({
          paymentId: Number(p.payment_id), voucherId: Number(p.voucher_id), serialNo: p.serial_no,
          paidOn: p.paid_on, amount: Number(p.amount).toFixed(2), paymentMode: p.payment_mode ?? null,
          checkNo: p.check_no ?? null, voidedAt: p.voided_at ?? null, voidReason: p.void_reason ?? null,
        });
      }
      for (const x of rows) x.payments = by.get(x.id) || [];
    }
    res.json({ payables: rows, summary });
  } catch (err) {
    console.error('payables error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json(mapProject(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/projects', requireRole(['owner','admin','accounting']), async (req, res) => {
  try {
    const b = req.body;
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Project name is required' });
    const basis = vatBasis(b.contractPriceVat);
    if (basis === undefined) return res.status(400).json({ error: `Contract price VAT basis must be one of: ${VAT_BASES.join(', ')}` });
    const target = ymdOrNullBody(b.targetCompletionDate);
    if (target === false) return res.status(400).json({ error: 'Target completion date must be a valid date' });
    const id = newId('PRJ');
    const r = await query(
      `INSERT INTO projects (id,name,description,status,client,location,start_date,end_date,budget_allocation,contract_price,contract_price_vat,net_profit_percent,target_completion_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, b.name, orNull(b.description), orNull(b.status) || 'Active', orNull(b.client), orNull(b.location), orNull(b.startDate), orNull(b.endDate), Number(b.budgetAllocation) || 0,
       b.contractPrice === undefined || b.contractPrice === null || b.contractPrice === '' ? null : Number(b.contractPrice),
       basis || 'inclusive',
       b.netProfitPercent === undefined || b.netProfitPercent === null || b.netProfitPercent === '' ? null : Number(b.netProfitPercent), target ?? null]
    );
    res.status(201).json(mapProject(r.rows[0]));
  } catch (err) { console.error('project create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/projects/:id', requireRole(['owner','admin','accounting']), async (req, res) => {
  try {
    const b = req.body;
    const cols = { name:b.name, description:b.description, status:b.status, client:b.client, location:b.location, start_date:b.startDate, end_date:b.endDate, budget_allocation:b.budgetAllocation, contract_price:b.contractPrice, contract_price_vat:b.contractPriceVat, net_profit_percent:b.netProfitPercent, target_completion_date:b.targetCompletionDate };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) {
      if (v === undefined) continue;
      if (k === 'target_completion_date' && ymdOrNullBody(v) === false) return res.status(400).json({ error: 'Target completion date must be a valid date' });
      sets.push(`${k} = $${i++}`);
      if (k === 'budget_allocation') params.push(Number(v) || 0);
      else if (k === 'contract_price') params.push(v === null || v === '' ? null : Number(v));
      else if (k === 'contract_price_vat') {
        const basis = vatBasis(v);
        if (basis === undefined) return res.status(400).json({ error: `Contract price VAT basis must be one of: ${VAT_BASES.join(', ')}` });
        params.push(basis || 'inclusive');
      }
      else if (k === 'net_profit_percent') params.push(v === null || v === '' ? null : Number(v));
      else params.push(orNull(v));
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json(mapProject(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// SOFT ARCHIVE — mark a finished project complete. It drops out of the purchase-request project
// picker (which asks for ?active=1) but nothing is deleted: the row stays, purchase_requests.project_id
// still points at it, and the COALESCE(p.name, ...) join every list/print uses still resolves the
// name. Existing requests and orders are completely unaffected.
// ADMIN ONLY, unlike the generic PATCH above which also admits accounting. This is the only route to
// 'Completed' -- the value was removed from the Status dropdown in both edit modals -- so completed_by
// is always populated and the admin-only rule actually holds.
app.post('/api/projects/:id/complete', requireRole(['owner','admin']), async (req, res) => {
  try {
    const r = await query(
      `UPDATE projects SET status = 'Completed', completed_at = NOW(), completed_by = $1, updated_at = NOW()
        WHERE id = $2 RETURNING *`,
      [req.user?.name || 'Admin', req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json(mapProject(r.rows[0]));
  } catch (err) { console.error('project complete error:', err); res.status(500).json({ error: err.message }); }
});
// Undo the above — a mis-click, or a project that reopened. Back to 'Active' with the stamp cleared,
// so it returns to the picker. 'On Hold' is not restored: we don't record what the status was before,
// and inventing one would be worse than the honest default.
app.post('/api/projects/:id/reactivate', requireRole(['owner','admin']), async (req, res) => {
  try {
    const r = await query(
      `UPDATE projects SET status = 'Active', completed_at = NULL, completed_by = NULL, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json(mapProject(r.rows[0]));
  } catch (err) { console.error('project reactivate error:', err); res.status(500).json({ error: err.message }); }
});
app.delete('/api/projects/:id', requireRole(['owner','admin','accounting']), async (req, res) => {
  // expense_allocations.project_id is ON DELETE RESTRICT — voided rows included, since they are
  // audit records too. Counted as ALLOCATION LINES now rather than whole expenses: a split receipt
  // charging this project one line still has to block the delete. Checked up front for a clear
  // message; the 23503 catch covers an allocation logged between this check and the DELETE.
  const blocked = (n) => res.status(409).json({
    error: `This project has ${n} expense record${n === 1 ? '' : 's'}, so it can't be deleted — money records must keep their project. Use Mark as Complete to retire it instead.`,
  });
  try {
    const ex = await query('SELECT COUNT(*)::int AS n FROM expense_allocations WHERE project_id = $1', [req.params.id]);
    if (ex.rows[0].n > 0) return blocked(ex.rows[0].n);
    const r = await query('DELETE FROM projects WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Project not found' });
    res.json({ message: 'Project deleted', id: req.params.id });
  } catch (err) {
    if (err.code === '23503') {
      const ex = await query('SELECT COUNT(*)::int AS n FROM expense_allocations WHERE project_id = $1', [req.params.id]).catch(() => null);
      return blocked(ex?.rows[0]?.n || 1);
    }
    res.status(500).json({ error: err.message });
  }
});

// ====================== TRADINGS ======================
// Trading deals as cost centres, the third sibling beside projects and facilities. Reads are open to
// any signed-in user because the PR "For" picker needs them, exactly like projects and facilities;
// spend and writes are owner/admin/accounting.
//
// NOTE ON THE WORD "TRADING": this is a trading DEAL, a cost centre with an id. It is unrelated to
// the sales-line taxonomy ('Trading (electrical)', 'Trading (mechanical)') stored in
// sales_orders.line / inquiries.line. Same word, different concept — do not merge them.
function mapTrading(r) {
  return r && {
    id: r.id, name: r.name, client: r.client, status: r.status,
    sellingPrice: r.selling_price === null || r.selling_price === undefined ? null : parseFloat(r.selling_price),
    sellingPriceVat: r.selling_price_vat ?? 'inclusive',
    salesOrderId: r.sales_order_id ?? null,
    expectedDeliveryDate: dateOnly(r.expected_delivery_date),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
// Per trading: PR cost + expense-allocation cost, plus profit and margin % against selling_price
// when one is set. `margin` and `marginPercent` are both NULL until a non-zero selling price exists,
// which is what lets the UI say "set selling price" instead of drawing a meaningless bar.
//
// Every figure here is computed in SQL. Nothing downstream multiplies, divides or subtracts money —
// that invariant is why the Accounting table and the dashboard can never disagree.
// Registered before /api/tradings/:id so "spend" isn't read as an id.
app.get('/api/tradings/spend', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const r = await query(TRADING_SPEND_SQL);
    res.json(r.rows.map(row => ({
      tradingId: row.id, name: row.name, client: row.client, status: row.status,
      sellingPrice: row.selling_price === null ? null : money2(row.selling_price),
      salesOrderId: row.sales_order_id ?? null,
      spentPrs: money2(row.spent_prs), spentExpenses: money2(row.spent_expenses), spent: money2(row.spent),
      margin: row.margin === null ? null : money2(row.margin),
      marginPercent: row.margin_percent === null ? null : money2(row.margin_percent),
      // Additive. margin / marginPercent above keep their original single-basis meaning for the
      // dashboard; exVat / incVat are the like-for-like pair.
      sellingPriceVat: row.selling_price_vat,
      exVat: basisBlock(row, 'ex'), incVat: basisBlock(row, 'inc'),
    })));
  } catch (err) { console.error('trading spend error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/tradings', async (req, res) => {
  try {
    const { search, status } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`LOWER(name) LIKE $${i++}`); params.push(`%${String(search).toLowerCase()}%`); }
    if (status) { where.push(`status = $${i++}`); params.push(status); }
    const r = await query(`SELECT * FROM tradings WHERE ${where.join(' AND ')} ORDER BY created_at DESC, name ASC`, params);
    res.json(r.rows.map(mapTrading));
  } catch (err) { console.error('tradings list error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/tradings/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM tradings WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Trading not found' });
    res.json(mapTrading(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
const tradingPrice = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
app.post('/api/tradings', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Trading name is required' });
    const price = tradingPrice(b.sellingPrice);
    if (price !== null && (!isFinite(price) || price < 0)) return res.status(400).json({ error: 'Selling price must be a non-negative number or blank' });
    const basis = vatBasis(b.sellingPriceVat);
    if (basis === undefined) return res.status(400).json({ error: `Selling price VAT basis must be one of: ${VAT_BASES.join(', ')}` });
    const expected = ymdOrNullBody(b.expectedDeliveryDate);
    if (expected === false) return res.status(400).json({ error: 'Expected delivery date must be a valid date' });
    const r = await query(
      `INSERT INTO tradings (id, name, client, status, selling_price, selling_price_vat, sales_order_id, expected_delivery_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [newId('TRD'), String(b.name).trim(), orNull(b.client), orNull(b.status) || 'Active', price,
       basis || 'inclusive', orNull(b.salesOrderId), expected ?? null]
    );
    res.status(201).json(mapTrading(r.rows[0]));
  } catch (err) { console.error('trading create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/tradings/:id', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const b = req.body || {};
    const cols = { name: b.name, client: b.client, status: b.status, selling_price: b.sellingPrice,
                   selling_price_vat: b.sellingPriceVat, sales_order_id: b.salesOrderId, expected_delivery_date: b.expectedDeliveryDate };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) {
      if (v === undefined) continue;
      if (k === 'name' && !String(v ?? '').trim()) return res.status(400).json({ error: 'Trading name cannot be empty' });
      if (k === 'expected_delivery_date' && ymdOrNullBody(v) === false) return res.status(400).json({ error: 'Expected delivery date must be a valid date' });
      sets.push(`${k} = $${i++}`);
      if (k === 'selling_price') {
        const price = tradingPrice(v);
        if (price !== null && (!isFinite(price) || price < 0)) return res.status(400).json({ error: 'Selling price must be a non-negative number or blank' });
        params.push(price);
      } else if (k === 'selling_price_vat') {
        const basis = vatBasis(v);
        if (basis === undefined) return res.status(400).json({ error: `Selling price VAT basis must be one of: ${VAT_BASES.join(', ')}` });
        params.push(basis || 'inclusive');
      } else params.push(orNull(v));
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE tradings SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Trading not found' });
    res.json(mapTrading(r.rows[0]));
  } catch (err) { console.error('trading update error:', err); res.status(500).json({ error: err.message }); }
});
// Same protection projects have: a trading carrying money records can't be deleted out from under
// them. Both its PRs (ON DELETE RESTRICT) and its allocations (ON DELETE RESTRICT) block it.
app.delete('/api/tradings/:id', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const n = (await query(
      `SELECT (SELECT COUNT(*)::int FROM expense_allocations WHERE trading_id = $1)
            + (SELECT COUNT(*)::int FROM purchase_requests  WHERE trading_id = $1) AS n`,
      [req.params.id])).rows[0].n;
    if (n > 0) {
      return res.status(409).json({
        error: `This trading has ${n} money record${n === 1 ? '' : 's'} (purchase requests or expenses), so it can't be deleted. Set its status to Completed to retire it instead.`,
      });
    }
    const r = await query('DELETE FROM tradings WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Trading not found' });
    res.json({ message: 'Trading deleted', id: req.params.id });
  } catch (err) {
    if (err.code === '23503') return res.status(409).json({ error: "This trading has money records, so it can't be deleted." });
    res.status(500).json({ error: err.message });
  }
});

// ====================== FACILITIES ======================
// Internal company facilities (equipment/items used internally, not client projects). Mirrors
// PROJECTS: reads open to any authenticated user (the PR "For" picker needs them); writes are
// owner/admin/accounting. A facility carries a budget target; its spend comes from
// GET /api/facilities/spend — the same PR rule as projects (prSpendCte) and, since expense
// allocations landed, its share of any split receipt charged to it.
app.get('/api/facilities/spend', requireRole(['owner', 'admin', 'accounting']), async (req, res) => {
  try {
    const r = await query(FACILITY_SPEND_SQL);
    res.json(r.rows.map(row => ({
      facilityId: row.id, name: row.name, spentPrs: money2(row.spent_prs),
      spentExpenses: money2(row.spent_expenses), spent: money2(row.spent),
    })));
  } catch (err) { console.error('facility spend error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/facilities', async (req, res) => {
  try {
    const { search, status } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`LOWER(name) LIKE $${i++}`); params.push(`%${String(search).toLowerCase()}%`); }
    if (status) { where.push(`status = $${i++}`); params.push(status); }
    const r = await query(`SELECT * FROM facilities WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    res.json(r.rows.map(mapFacility));
  } catch (err) { console.error('facilities list error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/facilities/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM facilities WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Facility not found' });
    res.json(mapFacility(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/facilities', requireRole(['owner','admin','accounting']), async (req, res) => {
  try {
    const b = req.body;
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Facility name is required' });
    const id = newId('FAC');
    const r = await query(
      `INSERT INTO facilities (id,name,description,status,location,budget_allocation)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, b.name, orNull(b.description), orNull(b.status) || 'Active', orNull(b.location), Number(b.budgetAllocation) || 0]
    );
    res.status(201).json(mapFacility(r.rows[0]));
  } catch (err) { console.error('facility create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/facilities/:id', requireRole(['owner','admin','accounting']), async (req, res) => {
  try {
    const b = req.body;
    const cols = { name:b.name, description:b.description, status:b.status, location:b.location, budget_allocation:b.budgetAllocation };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) {
      if (v === undefined) continue;
      sets.push(`${k} = $${i++}`);
      if (k === 'budget_allocation') params.push(Number(v) || 0);
      else params.push(orNull(v));
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE facilities SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Facility not found' });
    res.json(mapFacility(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/facilities/:id', requireRole(['owner','admin','accounting']), async (req, res) => {
  try {
    const r = await query('DELETE FROM facilities WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Facility not found' });
    res.json({ message: 'Facility deleted', id: req.params.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ====================== PURCHASE REQUESTS ======================
// Employees file/read their own; admins list all + review. Inventory withdrawal below.
app.post('/api/purchase-requests', requireAuth, async (req, res) => {
  try {
    const b = req.body;
    const items = Array.isArray(b.items) ? b.items.filter((it) => it && String(it.description || '').trim() && Number(it.quantity) > 0) : [];
    if (items.length === 0) return res.status(400).json({ error: 'At least one item with a description and quantity is required' });
    // A cubic (cu.m.) line must agree with itself: quantity = loads x cubic per load.
    const cubicErr = items.map((it) => cubicLineError(it)).find(Boolean);
    if (cubicErr) return res.status(400).json({ error: cubicErr });
    items.forEach((it, i) => { items[i] = withCubicKeys(it); });
    // A per-load cubic line totals loads x price per load (authoritative); every other line is qty x unit cost as before.
    const total = items.reduce((t, it) => t + lineAmountOf(it), 0);

    // Requester identity comes from the token, never the client body. The PR form is shared across
    // portals (admin, warehouse, logistics, accounting, production), but purchase_requests.employee_id
    // is an FK to employee_accounts — where only Production accounts live. So keep the id ONLY when it
    // matches a real employee_accounts row (a Production employee); for any other filer store NULL and
    // rely on employee_name for attribution. This prevents the FK violation while still recording who
    // filed the request.
    const employeeName = req.user?.name || 'Unknown';
    let employeeId = null;
    const rawId = req.user?.id;
    if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '' && Number.isInteger(Number(rawId))) {
      const chk = await query('SELECT 1 FROM employee_accounts WHERE id = $1', [Number(rawId)]);
      if (chk.rows[0]) employeeId = Number(rawId);
    }

    // Generate PR-YYYY-#### from the current max.
    const year = new Date().getFullYear();
    const last = await query(`SELECT pr_number FROM purchase_requests WHERE pr_number LIKE $1 ORDER BY pr_number DESC LIMIT 1`, [`PR-${year}-%`]);
    let counter = 1;
    if (last.rows[0]) { const n = parseInt(last.rows[0].pr_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
    const prNumber = `PR-${year}-${String(counter).padStart(4, '0')}`;

    const id = newId('PR');
    const r = await query(
      `INSERT INTO purchase_requests (id, pr_number, employee_id, employee_name, project_id, facility_id, trading_id, project_label, needed_by, supplier, notes, items, total, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,'pending') RETURNING *`,
      [id, prNumber, employeeId, employeeName, orNull(b.projectId), orNull(b.facilityId), orNull(b.tradingId), orNull(b.projectLabel), orNull(b.neededBy), orNull(b.supplier), orNull(b.notes), JSON.stringify(items), total]
    );
    res.status(201).json(mapPurchaseRequest(r.rows[0]));
  } catch (err) { sendDbError(res, err, 'purchase-request create'); }
});
// A caller's OWN purchase requests. Two identity models share this route:
//  • Production employees (role 'employee') file with their employee_accounts id stamped onto
//    purchase_requests.employee_id, so they scope by that id — unchanged behaviour.
//  • Every OTHER portal (warehouse, logistics, sales, accounting…) files through the shared PR
//    form, which stores employee_id = NULL and records only employee_name (their token id comes
//    from a DIFFERENT table — warehouse_accounts etc. — whose SERIAL could COLLIDE with an
//    employee_accounts id). Matching those callers on id would leak a same-id employee's PRs, so
//    we deliberately match only the un-owned (employee_id IS NULL) rows, by the filer's name.
// This is what lets the Warehouse portal show "My Purchase Requests" it submitted.
app.get('/api/purchase-requests/mine', requireAuth, async (req, res) => {
  try {
    const byId = effectiveRole(req.user) === 'employee';
    const r = await query(
      `SELECT pr.*, COALESCE(p.name, f.name, t.name, pr.project_label) AS project_name,
              f.name AS facility_name, t.name AS trading_name FROM purchase_requests pr
       LEFT JOIN projects p ON p.id = pr.project_id
       LEFT JOIN facilities f ON f.id = pr.facility_id
       LEFT JOIN tradings t ON t.id = pr.trading_id
       WHERE ${byId ? 'pr.employee_id = $1' : '(pr.employee_id IS NULL AND pr.employee_name = $1)'}
       ORDER BY pr.created_at DESC, pr.pr_number DESC`,
      [byId ? (req.user?.id ?? null) : (req.user?.name ?? null)]
    );
    res.json(r.rows.map(mapPurchaseRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Shared by the admin dashboard (staff admin/owner) AND the purchasing portal (role 'purchasing').
app.get('/api/purchase-requests', requireRole(['admin', 'purchasing', 'accounting']), async (req, res) => {
  try {
    const { status } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (status) { where.push(`pr.status = $${i++}`); params.push(status); }
    // Purchasing only acts on requests Accounting has already checked, so a pending one is
    // not theirs to see. Enforced here rather than in the UI: hiding it client-side would
    // still ship the data. Admin and accounting are unaffected.
    if (effectiveRole(req.user) === 'purchasing') where.push(`pr.status <> 'pending'`);
    const pg = pageClause(req, params.length + 1);
    const r = await query(
      `SELECT pr.*, COALESCE(p.name, f.name, t.name, pr.project_label) AS project_name,
              f.name AS facility_name, t.name AS trading_name FROM purchase_requests pr
       LEFT JOIN projects p ON p.id = pr.project_id
       LEFT JOIN facilities f ON f.id = pr.facility_id
       LEFT JOIN tradings t ON t.id = pr.trading_id
       -- created_at is a real TIMESTAMPTZ so this is already newest-first; pr_number is a
       -- deterministic tiebreaker for the theoretical same-instant case, giving a total order.
       WHERE ${where.join(' AND ')} ORDER BY pr.created_at DESC, pr.pr_number DESC${pg.sql}`,
      [...params, ...pg.params]
    );
    res.json(r.rows.map(mapPurchaseRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin-only hard delete of a purchase request (#2) — lets the admin clear test rows without
// touching the DB by hand. A request that already has a purchase order raised against it is
// protected: deleting it would orphan the PO and the priced-line history mirrored back onto the
// request (see the PR↔PO link in POST /api/purchase-orders). Delete that order first if intended.
app.delete('/api/purchase-requests/:id', requireRole(['admin']), async (req, res) => {
  try {
    const existing = await query('SELECT id FROM purchase_requests WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Purchase request not found' });
    const linked = await query(
      `SELECT id FROM purchase_orders WHERE purchase_request_id = $1 AND COALESCE(order_type,'purchase') <> 'sales' LIMIT 1`,
      [req.params.id]
    );
    if (linked.rows[0]) {
      return res.status(400).json({ error: `Purchase order ${linked.rows[0].id} exists for this request — delete that order first.` });
    }
    await query('DELETE FROM purchase_requests WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// #3 — admin edit of a DISAPPROVED purchase request, so a rejected request can be corrected and
// re-submitted rather than re-filed from scratch. Only 'disapproved' is editable — a request in
// any live stage of the workflow is locked. A successful edit resets it to 'pending' so it
// re-enters the review pipeline from the top with the corrected lines.
app.patch('/api/purchase-requests/:id', requireRole(['admin']), async (req, res) => {
  try {
    const cur = (await query('SELECT status FROM purchase_requests WHERE id = $1', [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Purchase request not found' });
    if (cur.status !== 'disapproved') {
      return res.status(409).json({ error: 'Only a disapproved purchase request can be edited.' });
    }
    const b = req.body;
    const items = Array.isArray(b.items)
      ? b.items.filter((it) => it && String(it.description || '').trim() && Number(it.quantity) > 0)
      : null;
    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'At least one item with a description and quantity is required' });
    }
    const cubicErr = items.map((it) => cubicLineError(it)).find(Boolean);
    if (cubicErr) return res.status(400).json({ error: cubicErr });
    items.forEach((it, i) => { items[i] = withCubicKeys(it); });
    // A per-load cubic line totals loads x price per load (authoritative); every other line is qty x unit cost as before.
    const total = items.reduce((t, it) => t + lineAmountOf(it), 0);
    const r = await query(
      `UPDATE purchase_requests
          SET items = $1::jsonb, total = $2, needed_by = $3, project_id = $4, notes = $5,
              project_label = COALESCE($6, project_label), facility_id = $7, trading_id = $8,
              status = 'pending', updated_at = NOW()
        WHERE id = $9 RETURNING *`,
      [JSON.stringify(items), total, orNull(b.neededBy), orNull(b.projectId), orNull(b.notes), orNull(b.projectLabel), orNull(b.facilityId), orNull(b.tradingId), req.params.id]
    );
    res.json(mapPurchaseRequest(r.rows[0]));
  } catch (err) { console.error('purchase-request edit error:', err); res.status(500).json({ error: err.message }); }
});

// Signatures for ONE request, fetched on demand at print time.
//
// Deliberately not part of GET /api/purchase-requests: a signature is ~20KB of base64, so
// joining it onto the list would add ~20KB per row (see the same reasoning behind the explicit
// column list on /api/suppliers, which keeps certificate scans out of that list).
//
// The preparer's signature is read LIVE from their account rather than snapshotted onto the
// request, matching what the production portal already prints for its own Prepared By block
// (RequestsPage.tsx) — snapshotting here would make the two documents disagree for the same PR.
// checked_signature IS a snapshot, because it is proof of a review that happened at a moment.
// 'employee' is admitted so production can print its own request fully signed — but scoped
// below to requests they filed. Without that check any employee could pull the signature
// images off any request by id, which is precisely what the role guard exists to prevent.
app.get('/api/purchase-requests/:id/signatures', requireRole(['admin', 'accounting', 'purchasing', 'employee']), async (req, res) => {
  try {
    const r = await query(
      `SELECT pr.employee_id, pr.checked_signature, e.signature AS prepared_signature, a.signature AS approved_signature
         FROM purchase_requests pr
         LEFT JOIN employee_accounts e ON e.id = pr.employee_id
         LEFT JOIN users a ON a.id = pr.verified_by_id
        WHERE pr.id = $1`,
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Purchase request not found' });
    if (effectiveRole(req.user) === 'employee' && r.rows[0].employee_id !== (req.user?.id ?? null)) {
      return res.status(403).json({ error: 'You can only view signatures on your own purchase requests' });
    }
    res.json({
      preparedSignature: r.rows[0].prepared_signature || null,
      checkedSignature: r.rows[0].checked_signature || null,
      approvedSignature: r.rows[0].approved_signature || null,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The four signatures on a printed purchase order, fetched on demand at print time. Kept off
// GET /api/purchase-orders for the same reason as the request ones: ~20KB of base64 each would
// otherwise ride on every row of every list.
//
// Prepared / Processed / Approved resolve LIVE from their accounts by id, so saving a signature
// later completes documents already issued. Reviewed is the snapshot taken at accounting's
// review — that one is proof of a moment, not of a person.
//
// A hand-raised order (no purchase request) has no employee and no accounting review; those
// blocks come back null and print as blank ruled lines.
app.get('/api/purchase-orders/:id/signatures', requireRole(['admin', 'purchasing', 'accounting', 'warehouse', 'logistics']), async (req, res) => {
  try {
    // Section C — #12: the printed order has exactly THREE signees, in the order they act:
    //   Prepared By — the purchasing staffer who raised the order (processed_by_id)
    //   Reviewed By — the accounting staffer who reviewed it     (po_reviewed_by_id)
    //   Approved By — the admin who approved it                  (approved_by_id)
    // The old employee/request-verifier joins and the Supervised block are gone (#7).
    // Also resolve the signatory NAMES + DATES from the same id-joins. The printed order's
    // list payload reads the paired text/timestamp columns (processed_by/at, po_reviewed_by/at,
    // approved_by/at), but legacy rows have only the *_id column populated (no backfill), so the
    // name/date print blank while the signature resolves. Returning these lets the printout fall
    // back to the authoritative account name + the stored timestamps — no data migration needed.
    const r = await query(
      `SELECT pc.signature AS prepared_signature,
              ac.signature AS reviewed_signature,
              u.signature  AS approved_signature,
              pc.full_name AS prepared_by_name,
              ac.full_name AS reviewed_by_name,
              u.name       AS approved_by_name,
              po.processed_at, po.po_reviewed_at, po.approved_at
         FROM purchase_orders po
         LEFT JOIN purchasing_accounts pc ON pc.id = po.processed_by_id
         LEFT JOIN accounting_accounts ac ON ac.id = po.po_reviewed_by_id
         LEFT JOIN users u ON u.id = po.approved_by_id
        WHERE po.id = $1`,
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Purchase order not found' });
    res.json({
      preparedSignature: r.rows[0].prepared_signature || null,
      reviewedSignature: r.rows[0].reviewed_signature || null,
      approvedSignature: r.rows[0].approved_signature || null,
      preparedByName: r.rows[0].prepared_by_name || null,
      reviewedByName: r.rows[0].reviewed_by_name || null,
      approvedByName: r.rows[0].approved_by_name || null,
      preparedAt: r.rows[0].processed_at || null,
      reviewedAt: r.rows[0].po_reviewed_at || null,
      approvedAt: r.rows[0].approved_at || null,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---- Portal e-signatures --------------------------------------------------------------
// Six identical GET/PUT pairs (one per portal role) collapsed into one mount. The table name
// is a hardcoded literal per call, never user input. Behaviour is unchanged: role-scoped,
// keyed to req.user.id, data-URL validated, 2M-character cap.
function mountSignatureRoutes(path, table, role) {
  app.get(`/api/${path}/signature`, requireRole([role]), async (req, res) => {
    try {
      const r = await query(`SELECT signature FROM ${table} WHERE id = $1`, [req.user?.id]);
      res.json({ signature: r.rows[0]?.signature || null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
  app.put(`/api/${path}/signature`, requireRole([role]), async (req, res) => {
    try {
      const sig = req.body?.signature;
      if (typeof sig !== 'string' || !/^data:image\/(png|jpeg);base64,/.test(sig)) {
        return res.status(400).json({ error: 'A PNG or JPEG image signature is required' });
      }
      if (sig.length > 2_000_000) return res.status(400).json({ error: 'Signature image is too large' });
      const r = await query(`UPDATE ${table} SET signature = $1 WHERE id = $2`, [sig, req.user?.id]);
      // This route used to echo the signature back unconditionally. When req.user.id was
      // undefined the UPDATE matched zero rows, so it reported success and saved nothing —
      // the pad said "Signature saved" and the drawing vanished on reload. Never report a
      // write that did not happen.
      if (!r.rowCount) return res.status(404).json({ error: 'Your account could not be found — sign out and back in' });
      res.json({ signature: sig });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
mountSignatureRoutes('purchasing', 'purchasing_accounts', 'purchasing');
mountSignatureRoutes('accounting', 'accounting_accounts', 'accounting');
mountSignatureRoutes('employee', 'employee_accounts', 'employee');
mountSignatureRoutes('warehouse', 'warehouse_accounts', 'warehouse');
// The admin dashboard's own staff identity lives in `users`, not a portal accounts table.
// requireRole(['admin']) also admits 'owner', so a super-admin can sign too.
mountSignatureRoutes('admin', 'users', 'admin');
mountSignatureRoutes('sales', 'sales_accounts', 'sales');
mountSignatureRoutes('logistics', 'logistics_accounts', 'logistics');

// Accounting review — the FIRST gate. An accounting-portal account marks a pending request
// 'reviewed' (unlocking Purchasing to raise a PO) or rejects it. Plain admins CANNOT review;
// 'owner' is kept only as an emergency override. On 'reviewed' the accounting account's saved
// e-signature is snapshotted onto the request as proof of check.
// [replaced] /purchase-requests/:id/purchasing-review — Purchasing no longer checks PRs; they
// raise a purchase order against an already-reviewed request instead (POST /api/purchase-orders).
app.put('/api/purchase-requests/:id/accounting-review', requireRole(['accounting', 'owner']), async (req, res) => {
  try {
    const { action } = req.body;
    if (!['reviewed', 'rejected'].includes(action)) return res.status(400).json({ error: "action must be 'reviewed' or 'rejected'" });
    const cur = await query('SELECT status FROM purchase_requests WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Purchase request not found' });
    if (cur.rows[0].status !== 'pending') return res.status(400).json({ error: 'Only pending requests can be reviewed by Accounting' });
    if (action === 'reviewed') {
      // Snapshot the reviewer's signature (accounting accounts only; owner override has none).
      let signature = null;
      if (req.user?.role === 'accounting' && req.user?.id) {
        const sig = await query('SELECT signature FROM accounting_accounts WHERE id = $1', [req.user.id]);
        signature = sig.rows[0]?.signature || null;
      }
      const r = await query(
        `UPDATE purchase_requests SET status='reviewed', checked_by=$1, checked_at=NOW(), checked_signature=$2, updated_at=NOW() WHERE id=$3 RETURNING *`,
        [req.user?.name || 'Accounting', signature, req.params.id]
      );
      return res.json(mapPurchaseRequest(r.rows[0]));
    }
    const r = await query(
      `UPDATE purchase_requests SET status='disapproved', checked_by=$1, checked_at=NOW(), updated_at=NOW() WHERE id=$2 RETURNING *`,
      [req.user?.name || 'Accounting', req.params.id]
    );
    res.json(mapPurchaseRequest(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin verification — the SECOND gate, between Accounting's review and Purchasing's order.
// Only an already-'reviewed' request can be verified; verifying is what lets Purchasing assign
// a supplier (POST /api/purchase-orders requires status='verified'). This is distinct from the
// admin's LATER approval of the resulting purchase order, which is what approves the request.
app.put('/api/purchase-requests/:id/verify', requireRole(['admin']), async (req, res) => {
  try {
    const { action } = req.body;
    if (!['verified', 'rejected'].includes(action)) return res.status(400).json({ error: "action must be 'verified' or 'rejected'" });
    const cur = await query('SELECT status FROM purchase_requests WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Purchase request not found' });
    if (cur.rows[0].status !== 'reviewed') {
      return res.status(400).json({ error: 'Only requests already reviewed by Accounting can be verified' });
    }
    const status = action === 'verified' ? 'verified' : 'disapproved';
    // verified_by_id is what lets the printed "Approved By" block resolve this admin's
    // signature — verified_by alone is a display name and cannot be joined on.
    const r = await query(
      `UPDATE purchase_requests SET status=$1, verified_by=$2, verified_by_id=$3, verified_at=NOW(), updated_at=NOW() WHERE id=$4 RETURNING *`,
      [status, req.user?.name || 'Admin', req.user?.id ?? null, req.params.id]
    );
    res.json(mapPurchaseRequest(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// [removed] PUT /api/purchase-requests/:id/review — the admin no longer approves the PR
// directly. Approval now happens on the purchase order (PUT /api/purchase-orders/:id/approve),
// which flips its linked PR to approved/disapproved in the same transaction.
// [removed] PUT /api/purchase-requests/:id/withdrawn — see the note by the withdrawal routes.
// `withdrawn` is now set by PUT /api/inventory-withdrawals/:id/review, in the same transaction
// as the stock deduction, and only once every line of the request has been approved.

// Employee ad-hoc withdrawal — no longer deducts on the spot. Creates a PENDING
// withdrawal request that an admin must approve (approval performs the deduction).
app.post('/api/inventory/:id/withdraw', requireAuth, async (req, res) => {
  try {
    const qty = Number(req.body.quantity);
    if (!qty || qty <= 0) return res.status(400).json({ error: 'A positive quantity is required' });
    const item = await query('SELECT id, item_name, quantity, unit FROM inventory WHERE id = $1', [req.params.id]);
    if (!item.rows[0]) return res.status(404).json({ error: 'Inventory item not found' });
    // Advisory only — stock is re-checked against a locked row at approval time, which is the
    // check that counts. This one just fails fast on an obviously impossible request.
    if (qty > parseFloat(item.rows[0].quantity)) return res.status(400).json({ error: 'Cannot withdraw more than available stock' });

    // One live request per purchase-request line. Without this the production screen could
    // raise a second full set of withdrawals for the same PR — the button was gated only on
    // `withdrawn`, which doesn't flip until every line is approved — and approving both would
    // deduct the stock TWICE, each passing its own locked re-check. Enforced here rather than
    // in the UI for the same reason the deduct-fulfill hole was closed: a client-side check is
    // not a check. A rejected line stays re-requestable.
    if (req.body.purchaseRequestId) {
      const dupe = await query(
        `SELECT withdrawal_number, status FROM inventory_withdrawal_requests
          WHERE purchase_request_id = $1 AND inventory_id = $2 AND status <> 'rejected' LIMIT 1`,
        [req.body.purchaseRequestId, req.params.id]
      );
      if (dupe.rows[0]) {
        return res.status(409).json({
          error: `${item.rows[0].item_name} has already been requested on this purchase request (${dupe.rows[0].withdrawal_number}, ${dupe.rows[0].status})`,
        });
      }
    }

    // WD-YYYY-NNNN, same recipe as pr_number. Gives the receipt a number to cite.
    const year = new Date().getFullYear();
    const last = await query(`SELECT withdrawal_number FROM inventory_withdrawal_requests WHERE withdrawal_number LIKE $1 ORDER BY withdrawal_number DESC LIMIT 1`, [`WD-${year}-%`]);
    let counter = 1;
    if (last.rows[0]) { const n = parseInt(last.rows[0].withdrawal_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
    const withdrawalNumber = `WD-${year}-${String(counter).padStart(4, '0')}`;

    const id = newId('WDR');
    try {
      // Section D — #5/#15: an optional destination marks this as a logistics-origin withdrawal
      // that should become a delivery once an admin approves it. Production withdrawals omit it.
      await query(
        `INSERT INTO inventory_withdrawal_requests
           (id, withdrawal_number, inventory_id, item_name, quantity, reason, requested_by_id, requested_by_name, requested_by_role, purchase_request_id, destination, job_order_no, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending')`,
        // requested_by_role is the discriminator that later tells the signatures endpoint which
        // account table holds this requester's e-signature (their portal's own table).
        [id, withdrawalNumber, req.params.id, item.rows[0].item_name, qty, orNull(req.body.reason),
         req.user?.id ?? null, req.user?.name || 'Unknown', effectiveRole(req.user), orNull(req.body.purchaseRequestId), orNull(req.body.destination), orNull(req.body.jobOrderNo)]
      );
      // Re-read through the joined SELECT rather than using RETURNING *: a bare row has no
      // pr_number or unit, so the created object would differ in shape from the same row in
      // the list — the caller would silently lose them until the next refetch.
      const r = await query(`${WITHDRAWAL_SELECT} WHERE w.id = $1`, [id]);
      res.status(201).json(mapWithdrawalRequest(r.rows[0]));
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'That withdrawal number was just taken — try again' });
      throw e;
    }
  } catch (err) { sendDbError(res, err, 'inventory withdraw'); }
});

// BATCH (multi-item) withdrawal: one request + one receipt covering several inventory items.
// Body: { items: [{ inventoryId, quantity }], reason?, jobOrderNo?, destination? }. Mirrors the
// single-item endpoint above but stores an `items` JSONB array; the legacy single columns are
// populated from items[0] for back-compat. An optional `destination` marks a logistics-origin
// batch that spawns ONE delivery (all lines) on approval. NOT for PR-fulfilment — that keeps the
// single-item :id route (its completion check + dupe guard need one row per line). Stock is
// advisory-checked per line here and authoritatively re-checked (locked) per line at approval.
app.post('/api/inventory-withdrawals', requireAuth, async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const lines = [];
    for (const it of rawItems) {
      const qty = Number(it && it.quantity);
      if (!it || !it.inventoryId || !qty || qty <= 0) continue;
      lines.push({ inventoryId: String(it.inventoryId), quantity: qty });
    }
    if (!lines.length) return res.status(400).json({ error: 'At least one item with a positive quantity is required' });

    // Resolve each line to its inventory row (name + unit) and advisory-check stock.
    const items = [];
    for (const ln of lines) {
      const inv = await query('SELECT id, item_name, quantity, unit FROM inventory WHERE id = $1', [ln.inventoryId]);
      if (!inv.rows[0]) return res.status(404).json({ error: `Inventory item not found: ${ln.inventoryId}` });
      if (ln.quantity > parseFloat(inv.rows[0].quantity)) {
        return res.status(400).json({ error: `Cannot withdraw more than available stock for ${inv.rows[0].item_name} (have ${parseFloat(inv.rows[0].quantity)})` });
      }
      items.push({ inventoryId: inv.rows[0].id, itemName: inv.rows[0].item_name, quantity: ln.quantity, unit: inv.rows[0].unit || null });
    }

    const year = new Date().getFullYear();
    const last = await query(`SELECT withdrawal_number FROM inventory_withdrawal_requests WHERE withdrawal_number LIKE $1 ORDER BY withdrawal_number DESC LIMIT 1`, [`WD-${year}-%`]);
    let counter = 1;
    if (last.rows[0]) { const n = parseInt(last.rows[0].withdrawal_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
    const withdrawalNumber = `WD-${year}-${String(counter).padStart(4, '0')}`;

    const id = newId('WDR');
    const first = items[0];
    try {
      await query(
        `INSERT INTO inventory_withdrawal_requests
           (id, withdrawal_number, inventory_id, item_name, quantity, items, reason, requested_by_id, requested_by_name, requested_by_role, destination, job_order_no, status)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,'pending')`,
        // An optional destination marks this as a logistics-origin batch: on approval it spawns ONE
        // delivery listing every line (the approval path builds the delivery from the deducted[] array).
        [id, withdrawalNumber, first.inventoryId, first.itemName, first.quantity, JSON.stringify(items),
         orNull(req.body.reason), req.user?.id ?? null, req.user?.name || 'Unknown', effectiveRole(req.user), orNull(req.body.destination), orNull(req.body.jobOrderNo)]
      );
      const r = await query(`${WITHDRAWAL_SELECT} WHERE w.id = $1`, [id]);
      res.status(201).json(mapWithdrawalRequest(r.rows[0]));
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'That withdrawal number was just taken — try again' });
      throw e;
    }
  } catch (err) { sendDbError(res, err, 'inventory batch withdraw'); }
});

// [removed] POST /api/inventory/:id/deduct-fulfill — it deducted stock immediately when an
// employee "fulfilled" an approved purchase request, on the reasoning that the request had
// already been approved. But it was requireAuth-only, took no purchase-request id, and had no
// transaction or row lock: any authenticated caller could deduct any quantity of any item, and
// nothing tied a call to an approved request. Double-withdrawal was prevented only by a
// client-side `!req.withdrawn` check. Every withdrawal now goes through the approval queue
// above, which locks both rows and re-checks stock.
// [removed] PUT /api/purchase-requests/:id/withdrawn — the client asked the server to trust
// that it had finished deducting. `withdrawn` is now set by the review route, and only once
// every line of that request has actually been approved.

// ---- Inventory withdrawal requests (approval queue) ----
// Employee's own withdrawal requests.
// Joined so a row can render (and print) without a second fetch. Signatures are NOT joined —
// they are ~20KB each and would bloat every list row; see the /signatures route below.
const WITHDRAWAL_SELECT = `
  SELECT w.*, pr.pr_number, i.unit
    FROM inventory_withdrawal_requests w
    LEFT JOIN purchase_requests pr ON pr.id = w.purchase_request_id
    LEFT JOIN inventory i ON i.id = w.inventory_id`;

app.get('/api/inventory-withdrawals/mine', requireAuth, async (req, res) => {
  try {
    const r = await query(`${WITHDRAWAL_SELECT} WHERE w.requested_by_id = $1 ORDER BY w.created_at DESC`, [req.user?.id ?? null]);
    res.json(r.rows.map(mapWithdrawalRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin review list (optional ?status= filter).
// Both approvers share this queue; each portal filters by the stage it acts on.
app.get('/api/inventory-withdrawals', requireRole(['admin', 'warehouse']), async (req, res) => {
  try {
    const { status } = req.query;
    const where = []; const params = []; let i = 1;
    if (status) { where.push(`w.status = $${i++}`); params.push(status); }
    const pg = pageClause(req, params.length + 1);
    const sql = `${WITHDRAWAL_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY w.created_at DESC${pg.sql}`;
    const r = await query(sql, [...params, ...pg.params]);
    res.json(r.rows.map(mapWithdrawalRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin-only hard delete of a withdrawal request (#3). A logistics-origin withdrawal that was
// approved becomes a delivery (deliveries.withdrawal_id) in the same transaction — deleting the
// withdrawal would orphan that delivery, so refuse if one exists (cancel the delivery first).
// Otherwise the row is safe to remove (no table has an inbound FK to it).
app.delete('/api/inventory-withdrawals/:id', requireRole(['admin']), async (req, res) => {
  try {
    const existing = await query('SELECT id FROM inventory_withdrawal_requests WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Withdrawal request not found' });
    const del = await query('SELECT delivery_number FROM deliveries WHERE withdrawal_id = $1 LIMIT 1', [req.params.id]);
    if (del.rows[0]) {
      return res.status(400).json({ error: `A delivery (${del.rows[0].delivery_number || 'DR'}) was created from this withdrawal — cancel that delivery first.` });
    }
    await query('DELETE FROM inventory_withdrawal_requests WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Signatures for ONE withdrawal, fetched on demand at print time — kept off the list for the
// same reason as the purchase-request ones: ~20KB of base64 per row.
// Requester and approver are both resolved LIVE from their accounts (by id), so saving a
// signature later retroactively completes receipts already issued.
// The warehouse's release joins on a TEXT column, so cast the SERIAL id to match rather than
// the other way round — warehouse_by_id also holds a users.id when an admin releases it.
app.get('/api/inventory-withdrawals/:id/signatures', requireAuth, async (req, res) => {
  try {
    // H2 — the "requested" signature lives in whichever account table the requester's PORTAL uses,
    // keyed by requested_by_role (the discriminator captured at create time). All account tables
    // expose it as column `signature`. requested_by_id is now TEXT, so cast each SERIAL id to TEXT
    // to join; users.id is already TEXT. Legacy rows (role backfilled to 'employee', or any stray
    // NULL) fall through to employee_accounts — the only table the old join ever read. The
    // released/approved blocks are unchanged (they already resolved correctly).
    const r = await query(
      `SELECT w.requested_by_id, w.requested_by_role,
              COALESCE(
                CASE w.requested_by_role
                  WHEN 'sales'      THEN sa.signature
                  WHEN 'accounting' THEN aa.signature
                  WHEN 'purchasing' THEN pa.signature
                  WHEN 'logistics'  THEN la.signature
                  WHEN 'warehouse'  THEN wha.signature
                  WHEN 'admin'      THEN au.signature
                  WHEN 'owner'      THEN au.signature
                  ELSE e.signature
                END,
                e.signature
              ) AS requested_signature,
              COALESCE(wa.signature, wu.signature) AS released_signature,
              u.signature AS approved_signature
         FROM inventory_withdrawal_requests w
         LEFT JOIN employee_accounts   e   ON e.id::TEXT   = w.requested_by_id
         LEFT JOIN sales_accounts      sa  ON sa.id::TEXT  = w.requested_by_id
         LEFT JOIN accounting_accounts aa  ON aa.id::TEXT  = w.requested_by_id
         LEFT JOIN purchasing_accounts pa  ON pa.id::TEXT  = w.requested_by_id
         LEFT JOIN logistics_accounts  la  ON la.id::TEXT  = w.requested_by_id
         LEFT JOIN warehouse_accounts  wha ON wha.id::TEXT = w.requested_by_id
         LEFT JOIN users               au  ON au.id        = w.requested_by_id
         LEFT JOIN warehouse_accounts  wa  ON wa.id::TEXT  = w.warehouse_by_id
         LEFT JOIN users               wu  ON wu.id        = w.warehouse_by_id
         LEFT JOIN users               u   ON u.id         = w.reviewed_by_id
        WHERE w.id = $1`,
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Withdrawal request not found' });
    // H1 — the signature images are forgeable evidence, so don't hand them to any logged-in user.
    // Allow the verification roles (admin/owner, and warehouse who release the stock), or the
    // requester viewing their OWN record (same id AND same role — mirrors the ownership scope on
    // the PR signatures route). Everyone else is Forbidden.
    const role = effectiveRole(req.user);
    const isVerifier = role === 'admin' || role === 'owner' || role === 'warehouse';
    const isOwnRequest = r.rows[0].requested_by_id != null
      && String(r.rows[0].requested_by_id) === String(req.user?.id ?? '')
      && r.rows[0].requested_by_role === role;
    if (!isVerifier && !isOwnRequest) {
      return res.status(403).json({ error: 'You can only view signatures on your own withdrawal requests' });
    }
    res.json({
      requestedSignature: r.rows[0].requested_signature || null,
      releasedSignature: r.rows[0].released_signature || null,
      approvedSignature: r.rows[0].approved_signature || null,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Two-stage approval, in order:
//   pending            → the WAREHOUSE confirms the stock is physically on the shelf
//   warehouse-approved → the ADMIN authorises, and only THAT deducts the stock
// Stock moves once, at the end, so a rejection never has to put anything back — which is why
// the admin is last even though the warehouse is the one holding the goods. Either stage can
// reject, and rejection is terminal.
app.put('/api/inventory-withdrawals/:id/review', requireRole(['admin', 'warehouse']), async (req, res) => {
  const { status } = req.body;
  if (!['warehouse-approved', 'approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: "status must be 'warehouse-approved', 'approved' or 'rejected'" });
  }
  const role = effectiveRole(req.user);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const wr = await client.query(`SELECT * FROM inventory_withdrawal_requests WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!wr.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Withdrawal request not found' }); }
    const from = wr.rows[0].status;
    if (from === 'approved' || from === 'rejected') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Already reviewed' }); }

    // Stage gates. An admin must not be able to skip the warehouse: the warehouse check is
    // what establishes the stock is really there, and the admin's screen can't see the shelf.
    if (status === 'warehouse-approved' && from !== 'pending') {
      await client.query('ROLLBACK'); return res.status(400).json({ error: 'The warehouse has already released this request' });
    }
    if (status === 'approved') {
      if (role === 'warehouse') {
        await client.query('ROLLBACK'); return res.status(403).json({ error: 'The warehouse releases a request; only an admin approves it' });
      }
      if (from !== 'warehouse-approved') {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'The warehouse must release this request before it can be approved' });
      }
    }

    // The warehouse's release — no stock moves here, only the record of who confirmed it.
    if (status === 'warehouse-approved') {
      await client.query(
        `UPDATE inventory_withdrawal_requests SET status='warehouse-approved', warehouse_by=$1, warehouse_by_id=$2, warehouse_at=NOW(), updated_at=NOW() WHERE id=$3`,
        [req.user?.name || 'Warehouse', req.user?.id ?? null, req.params.id]
      );
      const upd = await client.query(`${WITHDRAWAL_SELECT} WHERE w.id = $1`, [req.params.id]);
      await client.query('COMMIT');
      return res.json(mapWithdrawalRequest(upd.rows[0]));
    }

    if (status === 'approved') {
      // Deduct EACH line. New multi-item rows carry an `items` JSONB array; legacy single-item rows
      // have items='[]', so fall back to the single inventory_id/quantity. Each line locks its
      // inventory row and re-checks stock — any short line rolls back the WHOLE approval (the
      // transaction is all-or-nothing), so a batch never half-releases.
      const rawItems = Array.isArray(wr.rows[0].items) ? wr.rows[0].items : [];
      const lines = rawItems.length
        ? rawItems.map(it => ({ inventoryId: it.inventoryId, quantity: parseFloat(it.quantity) || 0, itemName: it.itemName, unit: it.unit || null }))
        : [{ inventoryId: wr.rows[0].inventory_id, quantity: parseFloat(wr.rows[0].quantity) || 0, itemName: wr.rows[0].item_name, unit: null }];
      const deducted = [];
      for (const ln of lines) {
        if (!ln.inventoryId || !(ln.quantity > 0)) continue;
        const item = await client.query('SELECT item_name, quantity, unit FROM inventory WHERE id = $1 FOR UPDATE', [ln.inventoryId]);
        if (!item.rows[0]) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Inventory item no longer exists: ${ln.itemName || ln.inventoryId}` }); }
        if (ln.quantity > parseFloat(item.rows[0].quantity)) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Cannot approve — ${item.rows[0].item_name} exceeds available stock` }); }
        await client.query('UPDATE inventory SET quantity = quantity - $1, updated_at = NOW() WHERE id = $2', [ln.quantity, ln.inventoryId]);
        deducted.push({ itemName: ln.itemName || item.rows[0].item_name, quantity: ln.quantity, unit: ln.unit || item.rows[0].unit || null });
      }
      await client.query(
        `UPDATE inventory_withdrawal_requests SET status='approved', reviewed_by=$1, reviewed_by_id=$2, reviewed_at=NOW(), deducted_at=NOW(), updated_at=NOW() WHERE id=$3`,
        [req.user?.name || 'Admin', req.user?.id ?? null, req.params.id]
      );
      // Re-read joined, not RETURNING *: the admin screen merges this response over the row it
      // already has, so a bare row would null out pr_number/unit on screen the moment you approve.
      const upd = await client.query(`${WITHDRAWAL_SELECT} WHERE w.id = $1`, [req.params.id]);

      // A purchase-request withdrawal raises one request per line. The request counts as
      // withdrawn only when every one of its lines has actually been approved — a partial
      // approval must not unlock it. Set here, in the same transaction as the deduction:
      // the old client-side PUT /withdrawn asked the server to take its word for it.
      const prId = wr.rows[0].purchase_request_id;
      if (prId) {
        const left = await client.query(
          `SELECT COUNT(*)::int AS n FROM inventory_withdrawal_requests WHERE purchase_request_id = $1 AND status <> 'approved'`,
          [prId]
        );
        if (left.rows[0].n === 0) {
          await client.query(`UPDATE purchase_requests SET withdrawn=true, updated_at=NOW() WHERE id=$1`, [prId]);
        }
      }

      // Section D — #15: a logistics-origin withdrawal (one with a destination) becomes a
      // delivery the moment it's approved and the stock is deducted — in THIS transaction, so a
      // deducted withdrawal can never exist without its delivery. It lands in Logistics' "for
      // delivery" tab (a deliveries row with no sales_order_id). Production withdrawals skip this.
      const destination = wr.rows[0].destination;
      if (destination) {
        const year = new Date().getFullYear();
        const last = await client.query(`SELECT delivery_number FROM deliveries WHERE delivery_number LIKE $1 ORDER BY delivery_number DESC LIMIT 1 FOR UPDATE`, [`DR-${year}-%`]);
        let counter = 1;
        if (last.rows[0]) { const n = parseInt(last.rows[0].delivery_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
        const deliveryNumber = `DR-${year}-${String(counter).padStart(4, '0')}`;
        // The delivery carries every line that was just deducted (one for a single-item logistics
        // withdrawal, or all of them for a batch).
        const items = JSON.stringify(deducted);
        await client.query(
          `INSERT INTO deliveries (id, delivery_number, sales_order_id, withdrawal_id, destination, items, status, notes)
           VALUES ($1,$2,NULL,$3,$4,$5::jsonb,'pending',$6)`,
          [`DEL-${req.params.id}`, deliveryNumber, req.params.id, destination, items, orNull(wr.rows[0].reason)]
        );
      }
      await client.query('COMMIT');
      return res.json(mapWithdrawalRequest(upd.rows[0]));
    }

    // Rejection, from either stage — terminal, and moves no stock. Recorded in reviewed_* even
    // when the warehouse is the one refusing, so "who ended this and when" has one home.
    await client.query(
      `UPDATE inventory_withdrawal_requests SET status='rejected', reviewed_by=$1, reviewed_by_id=$2, reviewed_at=NOW(), updated_at=NOW() WHERE id=$3`,
      [req.user?.name || (role === 'warehouse' ? 'Warehouse' : 'Admin'), req.user?.id ?? null, req.params.id]
    );
    const upd = await client.query(`${WITHDRAWAL_SELECT} WHERE w.id = $1`, [req.params.id]);
    await client.query('COMMIT');
    res.json(mapWithdrawalRequest(upd.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('withdrawal review error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ---- New-item requests (production → warehouse) ---------------------------------------
// The purchase-request item picker only offers items that already exist in inventory, so
// production had no way to ask for one that doesn't. This queue is that path: they request,
// the warehouse creates the item, and it becomes selectable like any other.
//
// Joined so a row can render without a second fetch — item_code is what production needs to
// see once the request lands, and it lives on the created inventory row, not here.
const ITEM_REQUEST_SELECT = `
  SELECT r.*, i.item_code
    FROM inventory_item_requests r
    LEFT JOIN inventory i ON i.id = r.inventory_id`;

const mapItemRequest = (r) => ({
  id: r.id,
  requestNumber: r.request_number ?? null,
  itemName: r.item_name,
  description: r.description ?? null,
  unit: r.unit ?? null,
  reason: r.reason ?? null,
  requestedById: r.requested_by_id ?? null,
  requestedByName: r.requested_by_name ?? null,
  status: r.status,
  reviewedBy: r.reviewed_by ?? null,
  reviewedAt: r.reviewed_at ?? null,
  inventoryId: r.inventory_id ?? null,
  itemCode: r.item_code ?? null,
  createdAt: r.created_at,
});

// Anyone signed in may ask for an item; only the warehouse (or an admin) may create it.
app.post('/api/item-requests', requireAuth, async (req, res) => {
  try {
    const itemName = String(req.body.itemName || '').trim();
    if (!itemName) return res.status(400).json({ error: 'An item name is required' });

    // The picker matches on name, so a duplicate would be indistinguishable from the real
    // item and split its stock across two rows. Point them at the one that already exists.
    const dupe = await query(`SELECT item_code FROM inventory WHERE LOWER(item_name) = LOWER($1) LIMIT 1`, [itemName]);
    if (dupe.rows[0]) {
      return res.status(409).json({ error: `"${itemName}" is already in inventory as ${dupe.rows[0].item_code} — pick it from the list instead` });
    }
    // Likewise, don't let the same item be asked for twice while the first ask is still open.
    const open = await query(
      `SELECT request_number FROM inventory_item_requests WHERE LOWER(item_name) = LOWER($1) AND status = 'pending' LIMIT 1`, [itemName]);
    if (open.rows[0]) {
      return res.status(409).json({ error: `"${itemName}" has already been requested (${open.rows[0].request_number}) and is awaiting the warehouse` });
    }

    // IR-YYYY-NNNN — the same recipe as PR-, WD- and ITM-.
    const year = new Date().getFullYear();
    const last = await query(
      `SELECT request_number FROM inventory_item_requests WHERE request_number LIKE $1 ORDER BY request_number DESC LIMIT 1`,
      [`IR-${year}-%`]
    );
    let counter = 1;
    if (last.rows[0]) { const n = parseInt(last.rows[0].request_number.split('-')[2], 10); if (!isNaN(n)) counter = n + 1; }
    const requestNumber = `IR-${year}-${String(counter).padStart(4, '0')}`;

    const id = newId('ITR');
    try {
      await query(
        `INSERT INTO inventory_item_requests
           (id, request_number, item_name, description, unit, reason, requested_by_id, requested_by_name, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending')`,
        [id, requestNumber, itemName, orNull(req.body.description), req.body.unit || 'pcs', orNull(req.body.reason),
         req.user?.id ?? null, req.user?.name || 'Unknown']
      );
      const r = await query(`${ITEM_REQUEST_SELECT} WHERE r.id = $1`, [id]);
      res.status(201).json(mapItemRequest(r.rows[0]));
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'That request number was just taken — try again' });
      throw e;
    }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The requester's own asks — how they learn the item has landed.
app.get('/api/item-requests/mine', requireAuth, async (req, res) => {
  try {
    const r = await query(`${ITEM_REQUEST_SELECT} WHERE r.requested_by_id = $1 ORDER BY r.created_at DESC`, [req.user?.id ?? null]);
    res.json(r.rows.map(mapItemRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The warehouse queue (optional ?status= filter).
app.get('/api/item-requests', requireRole(['admin', 'warehouse']), async (req, res) => {
  try {
    const { status } = req.query;
    const where = []; const params = []; let i = 1;
    if (status) { where.push(`r.status = $${i++}`); params.push(status); }
    const sql = `${ITEM_REQUEST_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.created_at DESC`;
    const r = await query(sql, params);
    res.json(r.rows.map(mapItemRequest));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Warehouse accept/decline. Accepting CREATES the inventory item, here, in the same
// transaction that marks the request approved — rather than having the client call
// POST /inventory and then flip the request. Two calls would strand an item whenever the
// second failed, and the retry would create a second one.
app.put('/api/item-requests/:id/review', requireRole(['admin', 'warehouse']), async (req, res) => {
  const { status } = req.body;
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'status must be approved or rejected' });
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const rr = await client.query(`SELECT * FROM inventory_item_requests WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!rr.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Item request not found' }); }
    if (rr.rows[0].status !== 'pending') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Already reviewed' }); }

    if (status === 'approved') {
      // The warehouse may correct what production typed before it becomes a permanent row.
      const itemName = String(req.body.itemName || rr.rows[0].item_name || '').trim();
      if (!itemName) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'An item name is required' }); }
      const unit = req.body.unit || rr.rows[0].unit || 'pcs';
      const quantity = Number(req.body.quantity) || 0;
      if (quantity < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Starting quantity cannot be negative' }); }

      // Re-check under the transaction: the name was free when the request was raised, but
      // the warehouse may have added it by hand in the meantime.
      const dupe = await client.query(`SELECT item_code FROM inventory WHERE LOWER(item_name) = LOWER($1) LIMIT 1`, [itemName]);
      if (dupe.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `"${itemName}" already exists as ${dupe.rows[0].item_code}` });
      }

      const itemCode = await nextItemCode((sql, params) => client.query(sql, params));
      const invId = `INV-${Date.now()}`;
      try {
        await client.query(
          `INSERT INTO inventory (id, item_code, item_name, description, quantity, unit, reorder_level, unit_cost)
           VALUES ($1,$2,$3,$4,$5,$6,10,0)`,
          [invId, itemCode, itemName, orNull(rr.rows[0].description), quantity, unit]
        );
      } catch (e) {
        await client.query('ROLLBACK');
        if (e.code === '23505') return res.status(409).json({ error: `Item code ${itemCode} was just taken — try again` });
        throw e;
      }
      await client.query(
        `UPDATE inventory_item_requests
            SET status='approved', item_name=$1, unit=$2, inventory_id=$3,
                reviewed_by=$4, reviewed_by_id=$5, reviewed_at=NOW(), updated_at=NOW()
          WHERE id=$6`,
        [itemName, unit, invId, req.user?.name || 'Warehouse', req.user?.id ?? null, req.params.id]
      );
      // Re-read joined, not RETURNING *: the queue merges this over the row it already holds,
      // and a bare row carries no item_code — the one thing the requester is waiting for.
      const upd = await client.query(`${ITEM_REQUEST_SELECT} WHERE r.id = $1`, [req.params.id]);
      await client.query('COMMIT');
      return res.json(mapItemRequest(upd.rows[0]));
    }

    await client.query(
      `UPDATE inventory_item_requests SET status='rejected', reviewed_by=$1, reviewed_by_id=$2, reviewed_at=NOW(), updated_at=NOW() WHERE id=$3`,
      [req.user?.name || 'Warehouse', req.user?.id ?? null, req.params.id]
    );
    const upd = await client.query(`${ITEM_REQUEST_SELECT} WHERE r.id = $1`, [req.params.id]);
    await client.query('COMMIT');
    res.json(mapItemRequest(upd.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('item request review error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ====================== INQUIRIES / QUOTATIONS ======================
// Writes: owner/admin/purchasing.
app.get('/api/inquiries', async (req, res) => {
  try {
    const { search, status, source } = req.query;
    const where = ['1=1']; const params = []; let i = 1;
    if (search) { where.push(`(LOWER(COALESCE(customer_name,'')) LIKE $${i} OR LOWER(COALESCE(what_they_want,'')) LIKE $${i} OR LOWER(COALESCE(supplier_name,'')) LIKE $${i})`); params.push(`%${String(search).toLowerCase()}%`); i++; }
    if (status) { where.push(`status = $${i++}`); params.push(status); }
    if (source) { where.push(`source = $${i++}`); params.push(source); }
    const r = await query(`SELECT * FROM inquiries WHERE ${where.join(' AND ')} ORDER BY inquiry_date DESC, created_at DESC`, params);
    res.json(r.rows.map(mapInquiry));
  } catch (err) { console.error('inquiries list error:', err); res.status(500).json({ error: err.message }); }
});
app.get('/api/inquiries/:id', async (req, res) => {
  try {
    const r = await query('SELECT * FROM inquiries WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Inquiry not found' });
    res.json(mapInquiry(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/inquiries', requireRole(['owner','admin','purchasing','office_admin','sales']), async (req, res) => {
  try {
    const b = req.body; const id = newId('INQ');
    const r = await query(
      `INSERT INTO inquiries (id,inquiry_date,customer_id,customer_name,contact,what_they_want,line,source,status,quote_amount,supplier_id,supplier_name,supplier_quote_amount,follow_up_date,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [id, b.inquiryDate || new Date().toISOString().split('T')[0], orNull(b.customerId), orNull(b.customerName), orNull(b.contact), orNull(b.whatTheyWant), orNull(b.line), orNull(b.source), orNull(b.status) || 'New', orNull(b.quoteAmount), orNull(b.supplierId), orNull(b.supplierName), orNull(b.supplierQuoteAmount), orNull(b.followUpDate), orNull(b.notes)]
    );
    res.status(201).json(mapInquiry(r.rows[0]));
  } catch (err) { console.error('inquiry create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/inquiries/:id', requireRole(['owner','admin','purchasing','office_admin','sales']), async (req, res) => {
  try {
    const b = req.body;
    const cols = { inquiry_date:b.inquiryDate, customer_id:b.customerId, customer_name:b.customerName, contact:b.contact, what_they_want:b.whatTheyWant, line:b.line, source:b.source, status:b.status, quote_amount:b.quoteAmount, supplier_id:b.supplierId, supplier_name:b.supplierName, supplier_quote_amount:b.supplierQuoteAmount, follow_up_date:b.followUpDate, notes:b.notes };
    const sets = []; const params = []; let i = 1;
    for (const [k, v] of Object.entries(cols)) { if (v !== undefined) { sets.push(`${k} = $${i++}`); params.push(orNull(v)); } }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()'); params.push(req.params.id);
    const r = await query(`UPDATE inquiries SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Inquiry not found' });
    res.json(mapInquiry(r.rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/inquiries/:id', requireRole(['owner','admin','purchasing','office_admin']), async (req, res) => {
  try {
    const r = await query('DELETE FROM inquiries WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Inquiry not found' });
    res.json({ message: 'Inquiry deleted', id: req.params.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Convert a won quotation -> Sales Order (client) + optional Purchase Order (supplier).
// raisePurchaseOrder (bool) controls the buying side. Cost (supplier quote) is stored on the
// SO as cost_amount for per-order margin; the raised PO is the cost on the financial dashboard.
app.post('/api/inquiries/:id/convert', requireRole(['owner','admin','purchasing','office_admin','sales']), async (req, res) => {
  try {
    const { raisePurchaseOrder = true } = req.body || {};
    const inqRes = await query('SELECT * FROM inquiries WHERE id = $1', [req.params.id]);
    const inq = inqRes.rows[0];
    if (!inq) return res.status(404).json({ error: 'Inquiry not found' });
    if (inq.sales_order_id) return res.status(400).json({ error: 'Inquiry already converted', salesOrderId: inq.sales_order_id });

    // Resolve client name + address/contact for the SO (customer record wins, else free-text)
    let clientName = inq.customer_name;
    let customerAddress = null, customerContact = null;
    if (inq.customer_id) {
      const c = await query('SELECT name, location, contact_person, phone FROM customers WHERE id = $1', [inq.customer_id]);
      if (c.rows[0]) {
        clientName = c.rows[0].name;
        customerAddress = c.rows[0].location || null;
        customerContact = c.rows[0].phone || c.rows[0].contact_person || null;
      }
    }
    clientName = clientName || 'Walk-in customer';

    // PDF header fields pre-filled on conversion (all editable afterward):
    // doc_date = today, prepared_by = default 'Kim Karen D. Tagle', payment terms default — handled by createSalesOrder/createPurchaseOrder.
    const so = await createSalesOrder({
      client: clientName,
      customerId: inq.customer_id || null,
      description: inq.what_they_want || `Converted from quotation ${inq.id}`,
      amount: inq.quote_amount || 0,
      line: inq.line || null,
      source: inq.source || null,
      inquiryId: inq.id,
      costAmount: inq.supplier_quote_amount || null,
      customerAddress,
      customerContact: customerContact || inq.contact || null,
    });

    // Resolve supplier name + address/contact for the PO
    let supplierName = inq.supplier_name;
    let supplierAddress = null, supplierContact = null;
    if (inq.supplier_id) {
      const s = await query('SELECT name, location, contact_person, phone FROM suppliers WHERE id = $1', [inq.supplier_id]);
      if (s.rows[0]) {
        supplierName = s.rows[0].name;
        supplierAddress = s.rows[0].location || null;
        supplierContact = s.rows[0].phone || s.rows[0].contact_person || null;
      }
    }

    let po = null;
    const wantPO = raisePurchaseOrder && (inq.supplier_id || inq.supplier_name) && inq.supplier_quote_amount != null;
    if (wantPO) {
      po = await createPurchaseOrder({
        client: supplierName || 'Supplier',
        description: inq.what_they_want || `Supply for quotation ${inq.id}`,
        amount: inq.supplier_quote_amount || 0,
        supplierId: inq.supplier_id || null,
        inquiryId: inq.id,
        supplierAddress,
        supplierContact,
      });
    }

    const upd = await query(
      `UPDATE inquiries SET status='Won', sales_order_id=$1, purchase_order_id=$2, updated_at=NOW() WHERE id=$3 RETURNING *`,
      [so.id, po ? po.id : inq.purchase_order_id, inq.id]
    );

    res.status(201).json({
      message: 'Quotation converted',
      inquiry: mapInquiry(upd.rows[0]),
      salesOrder: { id: so.id, soNumber: so.so_number, client: so.client, amount: parseFloat(so.amount), costAmount: so.cost_amount === null ? null : parseFloat(so.cost_amount), status: so.status },
      purchaseOrder: po ? { id: po.id, poNumber: po.po_number, client: po.client, amount: parseFloat(po.amount), status: po.status } : null,
    });
  } catch (err) { console.error('inquiry convert error:', err); res.status(500).json({ error: err.message }); }
});

// ========================= STAFF ACCOUNTS =========================
// Owner-only. Create/list/deactivate admin-login accounts (admin|bookkeeper|purchasing).
app.get('/api/staff', requireSuperAdmin, async (req, res) => {
  try {
    const r = await query(`SELECT id,email,name,role,is_super_admin,is_active,created_at FROM users WHERE role IN ('admin','bookkeeper','purchasing','office_admin') ORDER BY created_at DESC`);
    res.json(r.rows.map(u => ({ id:u.id, email:u.email, name:u.name, role:u.role, isSuperAdmin:u.is_super_admin, isActive:u.is_active, createdAt:u.created_at })));
  } catch (err) { console.error('staff list error:', err); res.status(500).json({ error: err.message }); }
});
app.post('/api/staff', requireSuperAdmin, async (req, res) => {
  try {
    const { email, name, password, role } = req.body;
    if (!email || !name || !password || !role) return res.status(400).json({ error: 'email, name, password, role are required' });
    if (!['admin','bookkeeper','office_admin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
    const exists = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (exists.rows[0]) return res.status(409).json({ error: 'An account with that email already exists' });
    const id = `staff-${Date.now()}`;
    const hash = await hashPassword(password);
    const r = await query(
      `INSERT INTO users (id,email,password_hash,name,role,is_super_admin,is_active,created_at)
       VALUES ($1,$2,$3,$4,$5,false,true,NOW()) RETURNING id,email,name,role,is_active,created_at`,
      [id, email.toLowerCase(), hash, name, role]
    );
    const u = r.rows[0];
    res.status(201).json({ id:u.id, email:u.email, name:u.name, role:u.role, isActive:u.is_active, createdAt:u.created_at });
  } catch (err) { console.error('staff create error:', err); res.status(500).json({ error: err.message }); }
});
app.patch('/api/staff/:id', requireSuperAdmin, async (req, res) => {
  try {
    const { name, role, password, isActive } = req.body;
    const sets = []; const params = []; let i = 1;
    if (name !== undefined) { sets.push(`name = $${i++}`); params.push(name); }
    if (role !== undefined) {
      if (!['admin','bookkeeper','office_admin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
      sets.push(`role = $${i++}`); params.push(role);
    }
    if (isActive !== undefined) { sets.push(`is_active = $${i++}`); params.push(!!isActive); }
    if (password) { sets.push(`password_hash = $${i++}`); params.push(await hashPassword(password)); }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    const r = await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} AND is_super_admin = false RETURNING id,email,name,role,is_active`, params);
    if (!r.rows[0]) return res.status(404).json({ error: 'Staff account not found (or is a super admin)' });
    const u = r.rows[0];
    res.json({ id:u.id, email:u.email, name:u.name, role:u.role, isActive:u.is_active });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Permanently delete a staff account. Super admins are protected (is_super_admin = false
// guard). admin_approval_requests.decided_by is a RESTRICT FK, so null it first.
app.delete('/api/staff/:id', requireSuperAdmin, async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE admin_approval_requests SET decided_by = NULL WHERE decided_by = $1', [req.params.id]);
    const r = await client.query('DELETE FROM users WHERE id = $1 AND is_super_admin = false', [req.params.id]);
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Staff account not found (or is a super admin)' });
    }
    await client.query('COMMIT');
    res.json({ message: 'Staff account deleted', id: req.params.id });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('staff delete error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ============================================================================
// GL ACCOUNTS -- the labels an expense line may carry (gl_accounts, see the table setup). Managed by
// accounting / admin / owner: add, rename, deactivate / reactivate. An account that any line uses can
// never be deleted (409, and the FK is RESTRICT as the backstop): deactivate it instead, which keeps the
// history readable and only stops it being offered on new lines.
// ============================================================================
// "Paid to" options for the Disbursement Voucher: NAMES ONLY. /api/persons is admin-only and carries rates, so
// accounting gets just the active roster names plus the payees used on vouchers in the last 90 days.
app.get('/api/voucher-payees', requireRole(reportRoles), async (req, res) => {
  try {
    const emp = await query(`SELECT full_name FROM persons WHERE status = 'active' AND BTRIM(COALESCE(full_name,'')) <> '' ORDER BY LOWER(full_name)`);
    const rec = await query(
      `SELECT payee FROM (
         SELECT BTRIM(payee) AS payee, MAX(expense_date) AS last_used FROM expenses
          WHERE voided_at IS NULL AND BTRIM(COALESCE(payee,'')) <> '' AND expense_date >= (NOW() AT TIME ZONE 'Asia/Manila')::date - 90
          GROUP BY BTRIM(payee)) x ORDER BY LOWER(payee)`);
    res.json({ employees: emp.rows.map(r => r.full_name), recent: rec.rows.map(r => r.payee) });
  } catch (err) { console.error('voucher payees error:', err); res.status(500).json({ error: err.message }); }
});

const glName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
const glRow = (r) => ({ id: Number(r.id), name: r.name, active: !!r.active, linesUsing: Number(r.lines_using ?? 0), createdBy: r.created_by ?? null, createdAt: r.created_at });
const GL_SELECT = `SELECT g.id, g.name, g.active, g.created_by, g.created_at,
         (SELECT COUNT(*) FROM expense_allocations a WHERE a.gl_account_id = g.id) AS lines_using FROM gl_accounts g`;

app.get('/api/gl-accounts', requireRole(reportRoles), async (req, res) => {
  try {
    const activeOnly = String(req.query.active || '') === '1';
    const r = await query(`${GL_SELECT} ${activeOnly ? 'WHERE g.active' : ''} ORDER BY LOWER(g.name)`);
    res.json(r.rows.map(glRow));
  } catch (err) { console.error('gl accounts list error:', err); res.status(500).json({ error: err.message }); }
});

app.post('/api/gl-accounts', requireRole(reportRoles), async (req, res) => {
  try {
    const name = glName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Enter a name for the GL account' });
    const dup = await query('SELECT 1 FROM gl_accounts WHERE LOWER(BTRIM(name)) = LOWER($1)', [name]);
    if (dup.rows[0] && req.body?.reuse) {
      // Inline "+ Add new GL account" on the voucher form: a name that already exists (any case) is returned, not duplicated.
      const ex = (await query(`${GL_SELECT} WHERE LOWER(BTRIM(g.name)) = LOWER($1)`, [name])).rows[0];
      if (!ex.active) return res.status(409).json({ error: `"${ex.name}" already exists but is inactive — reactivate it in GL Accounts` });
      return res.status(200).json(glRow(ex));
    }
    if (dup.rows[0]) return res.status(409).json({ error: `There is already a GL account called "${name}"` });
    const r = await query('INSERT INTO gl_accounts (name, created_by) VALUES ($1, $2) RETURNING id', [name, req.user?.name || null]);
    const row = await query(`${GL_SELECT} WHERE g.id = $1`, [r.rows[0].id]);
    res.status(201).json(glRow(row.rows[0]));
  } catch (err) { console.error('gl account create error:', err); res.status(500).json({ error: err.message }); }
});

// Rename and / or (de)activate. Lines already coded to the account follow a rename (they point at the id).
app.patch('/api/gl-accounts/:id', requireRole(reportRoles), async (req, res) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'GL account not found' });
    const b = req.body || {};
    const sets = [], params = [];
    if (b.name !== undefined) {
      const name = glName(b.name);
      if (!name) return res.status(400).json({ error: 'Enter a name for the GL account' });
      const dup = await query('SELECT 1 FROM gl_accounts WHERE LOWER(BTRIM(name)) = LOWER($1) AND id <> $2', [name, req.params.id]);
      if (dup.rows[0]) return res.status(409).json({ error: `There is already a GL account called "${name}"` });
      params.push(name); sets.push(`name = $${params.length}`);
    }
    if (b.active !== undefined) { params.push(!!b.active); sets.push(`active = $${params.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });
    params.push(req.user?.name || null); sets.push(`updated_by = $${params.length}`, 'updated_at = NOW()');
    params.push(req.params.id);
    const u = await query(`UPDATE gl_accounts SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id`, params);
    if (!u.rows[0]) return res.status(404).json({ error: 'GL account not found' });
    const row = await query(`${GL_SELECT} WHERE g.id = $1`, [req.params.id]);
    res.json(glRow(row.rows[0]));
  } catch (err) { console.error('gl account update error:', err); res.status(500).json({ error: err.message }); }
});

app.delete('/api/gl-accounts/:id', requireRole(reportRoles), async (req, res) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'GL account not found' });
    const cur = (await query(`${GL_SELECT} WHERE g.id = $1`, [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'GL account not found' });
    if (Number(cur.lines_using) > 0) {
      return res.status(409).json({ error: `"${cur.name}" is used by ${cur.lines_using} expense line${Number(cur.lines_using) === 1 ? '' : 's'} and cannot be deleted — deactivate it instead` });
    }
    await query('DELETE FROM gl_accounts WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    // A line started using it between the check and the delete: the RESTRICT FK says no.
    if (err.code === '23503') return res.status(409).json({ error: 'That GL account is now in use and cannot be deleted — deactivate it instead' });
    console.error('gl account delete error:', err); res.status(500).json({ error: err.message });
  }
});

// "Export to Excel" for the Accounting list screens (server/listExports.js). Registered here, after every
// const it reads has been initialised.
registerListExports(app, {
  query, requireRole, effectiveRole, reportRoles, biRoles, drRoles, payablesRoles, attendanceReviewRoles,
  BI_SELECT, mapBillingInvoice, PAYABLE_SELECT, mapPayable, PO_ALLOC_COLS, PO_ALLOC_JOINS, mapPoAllocation,
  PROJECT_SPEND_SQL, TRADING_SPEND_SQL, FACILITY_SPEND_SQL, attendanceSheetData,
});
// The Accounting Overview screen's data (server/accountingOverview.js): cards, alerts, calendar, charts.
registerAccountingOverview(app, {
  query, requireRole, reportRoles, BI_SELECT, mapBillingInvoice, PAYABLE_SELECT, mapPayable,
  collectionsWhere, pcfData, backToWorkdayYMD, revenueIncVat,
});

// Create new tables before starting server
const startServer = async () => {
  // Skip database connection for testing if DATABASE_URL not set
  if (!process.env.DATABASE_URL) {
    console.log('⚠️ DATABASE_URL not set - starting server without database (login will be limited)');
  } else {
    // Wait for the database before listening, so a boot-before-network start (Pi Wi-Fi not up yet)
    // recovers on its own instead of coming up DB-less and needing a manual restart.
    await waitForDbReady();
    try {
      await createNewTables();
      console.log('✅ Database connection established');
    } catch (err) {
      console.log('❌ Database connection failed, starting server without database');
      console.log('   Error:', err.message);
      // do NOT rethrow — let the server keep running
    }
  }
  
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`API server running at http://0.0.0.0:${PORT}`);
    console.log(`Using PORT from environment: ${PORT}`);
  });

  // ----- HTTPS server for phone GPS tracker (geolocation requires HTTPS) -----
  // Skip HTTPS server on Render (only run locally)
  let httpsSrv = null;
  if (!process.env.RENDER && process.env.ENABLE_HTTPS === "true") {
    try {
      const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
      const certPath = path.join(__dirname, 'cert.pem');
      const keyPath = path.join(__dirname, 'cert.key');
      const publicDir = path.join(__dirname, '..', 'public');

      if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
        httpsSrv = https.createServer(
          { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
          (req, res) => {
            // Serve static files from public/
            let filePath = path.join(publicDir, req.url === '/' ? 'tracker.html' : req.url);
            // Strip query string
            filePath = filePath.split('?')[0];
            if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
              const ext = path.extname(filePath);
              const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' }[ext] || 'text/plain';
              res.writeHead(200, { 'Content-Type': mime });
              fs.createReadStream(filePath).pipe(res);
            } else {
              // Forward API calls to the express app
              app(req, res);
            }
          }
        );
        httpsSrv.listen(HTTPS_PORT, '0.0.0.0', () => {
          console.log(`HTTPS server running at https://localhost:${HTTPS_PORT}`);
          console.log(`Phone tracker: https://192.168.254.108:${HTTPS_PORT}/tracker.html`);
        });
      } else {
        console.log('HTTPS certificates not found, skipping HTTPS server');
      }
    } catch (err) {
      console.error('❌ HTTPS server failed to start (non-fatal):', err.message);
      // do NOT rethrow — let the HTTP server keep running
    }
  }

  return httpServer;
};

// SPA fallback — registered LAST, after every /api route, so it only catches
// client-side (non-API) paths in production. Registering it earlier shadowed the
// CRM / work-schedule / staff routes, which then returned index.html and made those
// admin pages fail to load in production while working locally (dev skips this block).
if (process.env.NODE_ENV === 'production') {
  const distDir = path.join(process.cwd(), 'dist');
  app.get(/.*/, (req, res) => {
    // Defense-in-depth: never answer an /api request with HTML. If an API route is
    // genuinely missing, return a JSON 404 (not the SPA shell) so the client gets a
    // real error instead of a JSON.parse crash.
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found', path: req.path });
    }
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.sendFile(path.join(distDir, 'index.html'), { cacheControl: false });
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  // do NOT call process.exit() — let Render keep the process alive for debugging
});

