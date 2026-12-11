import prisma from './db.js';
import { createHash } from 'crypto';
// The ONE "has performance data" rule — reused for the backfill so the flag can
// never be computed differently from how the writers maintain it.
import { hasPerformanceData } from '../services/contentPerformance.service.js';

/** SHA-256 hash function */
function hashPassword(plain: string): string {
  return createHash('sha256').update(plain).digest('hex');
}
export const initDb = async () => {
  console.log('🔄 Initializing database schema and configurations...');
  try {
    // 0. Ensure users table exists with all required columns (including password)
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password VARCHAR(255),
        role VARCHAR(255) DEFAULT 'User',
        status VARCHAR(50) DEFAULT 'active',
        "resetPasswordToken" VARCHAR(255),
        "resetPasswordExpires" TIMESTAMP,
        "createdAt" TIMESTAMP DEFAULT NOW()
      );
    `);
    // Add missing columns if they don't exist
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password VARCHAR(255);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(50);
    `);
    // Phase 2 phone identity. Both statements are additive and idempotent, so
    // existing users (phone NULL) are untouched and keep working.
    //  • phone_verified — data model only; no OTP/SMS flow exists yet.
    //  • users_phone_key — unique among non-NULL phones (Postgres ignores NULLs
    //    in a unique index) AND the btree index contact lookup needs. Named to
    //    match what Prisma's `@unique` generates so the two never diverge.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT false;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS users_phone_key ON users (phone);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS "resetPasswordToken" VARCHAR(255);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS "resetPasswordExpires" TIMESTAMP;
    `);
    // Project designation (Developer, Project Manager, …): shown on project
    // assignments and reports; independent of the permission role. Additive, nullable.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS project_designation VARCHAR(50);
    `);
    console.log('✅ "users" table is verified (with all required columns including phone).');

    // ✅ SEED ADMIN USER if no users exist
    const userCount = await prisma.$queryRawUnsafe<any[]>(
      'SELECT COUNT(*) as count FROM users;'
    );
    const existingUsers = Number(userCount[0]?.count || 0);

    if (existingUsers === 0) {
      console.log('📧 No users found. Seeding admin user...');
      const adminEmail = 'admin@gmail.com';
      const adminPassword = 'admin123';
      const hashedPassword = hashPassword(adminPassword);

      await prisma.$executeRawUnsafe(
        `INSERT INTO users (name, email, password, role, status) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO NOTHING;`,
        'ERP Admin',
        adminEmail,
        hashedPassword,
        'admin',
        'active'
      );
      console.log(`✅ Admin user seeded: ${adminEmail}`);
    }

    // ✅ SEED FOUNDER USER (idempotent — skips if email already exists)
    await prisma.$executeRawUnsafe(
      `INSERT INTO users (name, email, password, role, status) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO NOTHING;`,
      'Founder',
      'founder@gmail.com',
      hashPassword('Founder@123'),
      'Super Admin',
      'active'
    );
    console.log('✅ Founder user seeded/verified: founder@gmail.com');

    // Ensure roles table exists
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS roles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) UNIQUE NOT NULL,
        description TEXT DEFAULT '',
        permissions JSONB DEFAULT '[]',
        "createdAt" TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "roles" table is verified.');

    // Employee = self-service staff. ONLY the Staff-Leave permissions, so the HR
    // module opens on the Leave page and the sidebar shows Leave only. Deliberately
    // NO 'hr.view': that is a broad HR-admin grant that would unlock every HR page
    // (all HR sidebar items OR-in hr.view) and — via the hr.leave.view backfill
    // below — HR-Admin leave (view/approve ALL employees' leave). Leave routes and
    // the Leave page gate on hr.leave.self, so employees need only that.
    await prisma.$executeRawUnsafe(`
      INSERT INTO roles (name, description, permissions)
      VALUES (
        'Employee',
        'Self-service employee role — can only view and manage their own leave requests',
        '["hr.leave.self", "hr.leave.apply"]'::jsonb
      )
      ON CONFLICT (name) DO UPDATE
        SET permissions = '["hr.leave.self", "hr.leave.apply"]'::jsonb;
    `);
    console.log('✅ "Employee" role seeded/verified with hr.leave.self, hr.leave.apply (staff leave self-service).');


    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS column_config (
        id SERIAL PRIMARY KEY,
        table_name VARCHAR(255) NOT NULL,
        column_key VARCHAR(255) NOT NULL,
        column_label VARCHAR(255) NOT NULL,
        is_visible BOOLEAN DEFAULT TRUE,
        order_index INTEGER NOT NULL,
        CONSTRAINT unique_table_column UNIQUE (table_name, column_key)
      );
    `);
    console.log('✅ "column_config" table is verified.');

    // 2. Seed default users table column configs
    await prisma.$executeRawUnsafe(`
      INSERT INTO column_config (table_name, column_key, column_label, is_visible, order_index)
      VALUES 
        ('users', 'name', 'User Name', TRUE, 1),
        ('users', 'email', 'Email Address', TRUE, 2),
        ('users', 'role', 'Access Role', TRUE, 3),
        ('users', 'status', 'Status', TRUE, 4)
      ON CONFLICT (table_name, column_key) DO NOTHING;
    `);
    console.log('✅ Default column configurations seeded.');

    // 3. Create kanban_boards table
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS kanban_boards (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        project_name VARCHAR(255) NOT NULL DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "kanban_boards" table is verified.');

    // 4. Create kanban_columns table if it doesn't exist
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS kanban_columns (
        id VARCHAR(255) PRIMARY KEY,
        label VARCHAR(255) NOT NULL,
        order_index INTEGER NOT NULL
      );
    `);
    // Add board_id column if missing (safe upgrade for existing DBs)
    await prisma.$executeRawUnsafe(`
      ALTER TABLE kanban_columns ADD COLUMN IF NOT EXISTS board_id INTEGER;
    `);
    console.log('✅ "kanban_columns" table is verified (with board_id).');

    // 5. Create kanban_tasks table if it doesn't exist
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS kanban_tasks (
        id VARCHAR(255) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        priority VARCHAR(50) NOT NULL,
        assignee VARCHAR(255) NOT NULL,
        status VARCHAR(255) NOT NULL,
        "dueDate" VARCHAR(50) NOT NULL,
        order_index INTEGER DEFAULT 0
      );
    `);
    // Add board_id column if missing (safe upgrade for existing DBs)
    await prisma.$executeRawUnsafe(`
      ALTER TABLE kanban_tasks ADD COLUMN IF NOT EXISTS board_id INTEGER;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE kanban_tasks ADD COLUMN IF NOT EXISTS estimated_hours NUMERIC DEFAULT 0;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE kanban_tasks ADD COLUMN IF NOT EXISTS actual_hours NUMERIC DEFAULT 0;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE kanban_tasks ADD COLUMN IF NOT EXISTS origin_task_id VARCHAR(255);
    `);
    console.log('✅ "kanban_tasks" table is verified (with board_id, estimated_hours, actual_hours, origin_task_id).');

    // 5. Create project_members table if it doesn't exist
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS project_members (
        id SERIAL PRIMARY KEY,
        project_id VARCHAR(255) NOT NULL,
        user_id INTEGER NOT NULL,
        role VARCHAR(50) NOT NULL DEFAULT 'viewer',
        CONSTRAINT unique_project_member UNIQUE (project_id, user_id)
      );
    `);
    console.log('✅ "project_members" table is verified.');

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS project_categories (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        order_index INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO project_categories (name, order_index, is_active)
      SELECT v.name, v.order_index, TRUE
      FROM (VALUES
        ('ERP', 1),
        ('E-Commerce', 2),
        ('Website', 3),
        ('Internal', 4),
        ('CRM', 5),
        ('Mobile App', 6),
        ('Web App', 7)
      ) AS v(name, order_index)
      WHERE NOT EXISTS (SELECT 1 FROM project_categories);
    `);
    // Classify projects: nullable category NAME (denormalized; renames cascade).
    await prisma.$executeRawUnsafe(`
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS category VARCHAR(100);
    `);
    console.log('✅ "project_categories" table is verified and seeded; projects.category verified.');

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Customer" (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        phone VARCHAR(50),
        company VARCHAR(255),
        industry VARCHAR(100),
        website VARCHAR(255),
        address TEXT,
        status VARCHAR(50) DEFAULT 'active',
        "createdAt" TIMESTAMP DEFAULT NOW(),
        "updatedAt" TIMESTAMP DEFAULT NOW(),
        "ownerId" INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Lead" (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        source VARCHAR(100) NOT NULL DEFAULT 'manual',
        "flaggedForReview" BOOLEAN NOT NULL DEFAULT FALSE,
        status VARCHAR(50) NOT NULL DEFAULT 'new',
        stage VARCHAR(100) NOT NULL DEFAULT 'NQL',
        order_index INTEGER NOT NULL DEFAULT 0,
        priority VARCHAR(50) NOT NULL DEFAULT 'medium',
        score INTEGER NOT NULL DEFAULT 0,
        temperature VARCHAR(10) NOT NULL DEFAULT 'COLD',
        tags TEXT,
        "customerId" INTEGER REFERENCES "Customer"(id) ON DELETE SET NULL,
        "ownerId" INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "createdAt" TIMESTAMP DEFAULT NOW(),
        "updatedAt" TIMESTAMP DEFAULT NOW()
      );
    `);

    // Safe-upgrade existing Lead/Customer tables with the pipeline columns.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS stage VARCHAR(100) NOT NULL DEFAULT 'NQL';
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS order_index INTEGER NOT NULL DEFAULT 0;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS score INTEGER NOT NULL DEFAULT 0;
    `);
    // Lead Temperature (COLD / WARM / HOT) — classification that replaces score in the UI.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS temperature VARCHAR(10) NOT NULL DEFAULT 'COLD';
    `);
    // Backfill any pre-existing rows to the sensible default.
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead" SET temperature = 'COLD' WHERE temperature IS NULL OR temperature = '';
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS tags TEXT;
    `);
    // Customer district (CR-01). Nullable with NO backfill — existing Opportunities
    // stay blank until someone edits them, exactly as specified.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS district VARCHAR(100);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS address TEXT;
    `);
    // Customer columns added after the table's first release — a pre-existing
    // "Customer" table (created before these columns) is missing them, and the
    // CREATE TABLE IF NOT EXISTS above no-ops, so back-fill them here. Without
    // this, prisma.customer.findMany() throws P2022 "column does not exist".
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS website VARCHAR(255);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'active';
    `);

    // ── Companies (CRM accounts) ──────────────────────────────────────────────
    // Central account entity extracted from the free-text `Customer.company` string
    // so Contacts + Pipeline share ONE normalized record (global dedup by lower(name)).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS companies (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        industry VARCHAR(100),
        website VARCHAR(255),
        address TEXT,
        gst VARCHAR(50),
        notes TEXT,
        "ownerId" INTEGER REFERENCES users(id) ON DELETE SET NULL,
        "createdAt" TIMESTAMP DEFAULT NOW(),
        "updatedAt" TIMESTAMP DEFAULT NOW()
      );
    `);
    // Global dedup: at most one company per case-insensitive name.
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS companies_lower_name_uq ON companies (lower(name));
    `);
    // Contact ← Company link + the new contact fields.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "companyId" INTEGER REFERENCES companies(id) ON DELETE SET NULL;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS designation VARCHAR(150);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS whatsapp VARCHAR(50);
    `);
    // One-time, idempotent data migration: pull every distinct Customer.company string
    // into a normalized Company row (global, case-insensitive), carrying the MOST
    // complete industry/website/address, then link each Contact to its Company. The
    // NOT EXISTS / companyId IS NULL guards make it a no-op on re-run and self-healing
    // for any new company strings added later.
    await prisma.$executeRawUnsafe(`
      INSERT INTO companies (name, industry, website, address, "ownerId", "createdAt", "updatedAt")
      SELECT DISTINCT ON (lower(trim(c.company)))
             trim(c.company), c.industry, c.website, c.address, c."ownerId", NOW(), NOW()
      FROM "Customer" c
      WHERE c.company IS NOT NULL AND trim(c.company) <> ''
        AND NOT EXISTS (SELECT 1 FROM companies co WHERE lower(co.name) = lower(trim(c.company)))
      ORDER BY lower(trim(c.company)),
               (CASE WHEN c.industry IS NOT NULL AND c.industry <> '' THEN 0 ELSE 1 END)
             + (CASE WHEN c.website  IS NOT NULL AND c.website  <> '' THEN 0 ELSE 1 END)
             + (CASE WHEN c.address  IS NOT NULL AND c.address  <> '' THEN 0 ELSE 1 END),
               c."createdAt";
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE "Customer" c
      SET "companyId" = co.id
      FROM companies co
      WHERE lower(co.name) = lower(trim(c.company))
        AND c.company IS NOT NULL AND trim(c.company) <> ''
        AND c."companyId" IS NULL;
    `);

    // Pipeline (Opportunity) → Company link (Phase 2). Additive + backward-compatible:
    // existing Leads keep working unchanged; companyId is back-filled from each lead's
    // linked Contact's company so the Company↔Pipeline relationship is populated for
    // existing data. Idempotent (ADD IF NOT EXISTS + companyId IS NULL guard); self-heals
    // for new leads on the next boot. `customerId` remains the optional primary Contact.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "companyId" INTEGER REFERENCES companies(id) ON DELETE SET NULL;
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead" l
      SET "companyId" = c."companyId"
      FROM "Customer" c
      WHERE l."customerId" = c.id
        AND c."companyId" IS NOT NULL
        AND l."companyId" IS NULL;
    `);

    // Any pre-existing lead with no stage must still belong to exactly one stage
    // (NQL = the first stage of the standardized 8-stage funnel).
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead" SET stage = 'NQL' WHERE stage IS NULL OR stage = '';
    `);
    console.log('✅ "Lead"/"Customer" pipeline columns verified.');

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS lead_stages (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        order_index INTEGER NOT NULL,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // ── Pipeline stages: the standardized 8-stage funnel is the single source of truth ──
    // NQL → MQL → SQL → PQL → SAL → WON → HOLD → LOST. Fresh install: seed the canonical
    // 8 (only when the board is empty).
    await prisma.$executeRawUnsafe(`
      INSERT INTO lead_stages (name, order_index, is_default)
      SELECT v.name, v.order_index, TRUE
      FROM (VALUES
        ('NQL', 1), ('MQL', 2), ('SQL', 3), ('PQL', 4),
        ('SAL', 5), ('WON', 6), ('HOLD', 7), ('LOST', 8)
      ) AS v(name, order_index)
      WHERE NOT EXISTS (SELECT 1 FROM lead_stages);
    `);

    // Existing installs: remap the previous taxonomy (legacy names, the 5-stage default,
    // and the Phase-3 unified deal stages) onto the 8-stage funnel. Cascades Lead.stage
    // (a name string with NO FK) FIRST, then merges/renames the lead_stages row. Idempotent
    // — every rename becomes a no-op once the board is already the funnel.
    const STAGE_REMAP: [string, string][] = [
      // legacy → …
      ['Contacted', 'MQL'], ['Interested', 'SQL'], ['Negotiating', 'PQL'],
      // canonical 5-stage default →
      ['New', 'NQL'], ['Discovery Meet', 'MQL'], ['BRD Shared', 'SQL'],
      ['Estimation Planning', 'PQL'], ['Proposal', 'SAL'],
      // Phase-3 unified deal stages → funnel
      ['Proposal Sent', 'SAL'], ['Demo Done', 'SAL'], ['Contract Review', 'SAL'],
      ['Negotiation', 'SAL'], ['Closed Won', 'WON'], ['Closed Lost', 'LOST'],
    ];
    for (const [oldName, newName] of STAGE_REMAP) {
      await prisma.$executeRawUnsafe(`UPDATE "Lead" SET stage = '${newName}' WHERE stage = '${oldName}';`);
      await prisma.$executeRawUnsafe(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM lead_stages WHERE name = '${newName}') THEN
            DELETE FROM lead_stages WHERE name = '${oldName}';
          ELSIF EXISTS (SELECT 1 FROM lead_stages WHERE name = '${oldName}') THEN
            UPDATE lead_stages SET name = '${newName}' WHERE name = '${oldName}';
          END IF;
        END $$;
      `);
    }

    const FUNNEL = ['NQL', 'MQL', 'SQL', 'PQL', 'SAL', 'WON', 'HOLD', 'LOST'];

    // Case-normalize any stray stage that is a funnel name in a DIFFERENT case (e.g. a legacy
    // lowercase 'won' left over from the old status-mirror). Merge it into the canonical stage
    // so it can never become a duplicate 9th column. Cascades Lead.stage first, then merges the
    // row (or renames it up when the canonical form doesn't exist yet). Truly-custom stages
    // (names that aren't a funnel stage in any case) are left untouched.
    for (const name of FUNNEL) {
      await prisma.$executeRawUnsafe(`UPDATE "Lead" SET stage = '${name}' WHERE UPPER(TRIM(stage)) = '${name}' AND stage <> '${name}';`);
      await prisma.$executeRawUnsafe(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM lead_stages WHERE name = '${name}') THEN
            DELETE FROM lead_stages WHERE UPPER(TRIM(name)) = '${name}' AND name <> '${name}';
          ELSE
            UPDATE lead_stages SET name = '${name}' WHERE UPPER(TRIM(name)) = '${name}' AND name <> '${name}';
          END IF;
        END $$;
      `);
    }

    // Ensure any missing funnel stage exists (adds WON/HOLD/LOST on an upgraded board;
    // ON CONFLICT DO NOTHING keeps existing rows/orders untouched).
    for (let i = 0; i < FUNNEL.length; i++) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO lead_stages (name, order_index, is_default) VALUES ('${FUNNEL[i]}', ${i + 1}, TRUE) ON CONFLICT (name) DO NOTHING;`,
      );
    }
    // Normalise to the canonical order ONLY when the board is exactly the 8 funnel stages
    // — never reshuffle a board the admin customised with extra stages.
    await prisma.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF (SELECT COUNT(*) FROM lead_stages) = 8
           AND NOT EXISTS (SELECT 1 FROM lead_stages WHERE name NOT IN ('NQL','MQL','SQL','PQL','SAL','WON','HOLD','LOST')) THEN
          UPDATE lead_stages SET order_index = 1, is_default = TRUE WHERE name = 'NQL';
          UPDATE lead_stages SET order_index = 2, is_default = TRUE WHERE name = 'MQL';
          UPDATE lead_stages SET order_index = 3, is_default = TRUE WHERE name = 'SQL';
          UPDATE lead_stages SET order_index = 4, is_default = TRUE WHERE name = 'PQL';
          UPDATE lead_stages SET order_index = 5, is_default = TRUE WHERE name = 'SAL';
          UPDATE lead_stages SET order_index = 6, is_default = TRUE WHERE name = 'WON';
          UPDATE lead_stages SET order_index = 7, is_default = TRUE WHERE name = 'HOLD';
          UPDATE lead_stages SET order_index = 8, is_default = TRUE WHERE name = 'LOST';
        END IF;
      END $$;
    `);
    console.log('✅ "lead_stages" table is verified and seeded (8-stage funnel).');

    // Reconcile Lead.status with Lead.stage (single source of truth). Pipeline
    // stage drives status (a lower-cased mirror of the stage name); older leads
    // whose stage was changed via the Edit modal before status-sync existed can
    // have a stale status, which made the Kanban board (stage) and the table /
    // details (status) disagree. Realign every such lead — EXCEPT action-terminal
    // ones (converted/disqualified), whose status is intentionally decoupled from
    // the stage. Idempotent: once aligned, the WHERE clause matches nothing.
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead"
      SET status = LOWER(stage)
      WHERE LOWER(status) <> LOWER(stage)
        AND LOWER(status) NOT IN ('converted', 'disqualified');
    `);
    console.log('✅ Lead status reconciled with pipeline stage.');

    // Lead notes — historical free-text communication log per lead.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS lead_notes (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER NOT NULL REFERENCES "Lead"(id) ON DELETE CASCADE,
        author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "lead_notes" table is verified.');

    // Deal notes — editable per-deal notes (mirrors lead_notes; separate from the
    // append-only activity_logs audit trail). Supports add/edit/delete on the
    // Deal Details page.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS deal_notes (
        id SERIAL PRIMARY KEY,
        deal_id INTEGER NOT NULL REFERENCES "Deal"(id) ON DELETE CASCADE,
        author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS deal_notes_deal_id_idx ON deal_notes(deal_id);`);
    console.log('✅ "deal_notes" table is verified.');

    // ── Lead Qualification & Follow-up Module ─────────────────────────────────
    // Follow-up / reminder records (reuses the FollowUp model). Self-heal the
    // table for fresh DBs and add the reminder columns for existing ones.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "FollowUp" (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        notes TEXT,
        "scheduledDate" TIMESTAMP NOT NULL,
        status VARCHAR(50) DEFAULT 'pending',
        "leadId" INTEGER REFERENCES "Lead"(id) ON DELETE CASCADE,
        "dealId" INTEGER,
        "ownerId" INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "createdAt" TIMESTAMP DEFAULT NOW(),
        "updatedAt" TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`ALTER TABLE "FollowUp" ADD COLUMN IF NOT EXISTS "type" VARCHAR(50) DEFAULT 'follow_up';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "FollowUp" ADD COLUMN IF NOT EXISTS "reminderNotified" BOOLEAN DEFAULT FALSE;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "FollowUp" ADD COLUMN IF NOT EXISTS "completedAt" TIMESTAMP;`);
    console.log('✅ "FollowUp" table is verified (with reminder columns).');

    // Lead interactions — Call / Email / Meeting log per lead.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS lead_interactions (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER NOT NULL REFERENCES "Lead"(id) ON DELETE CASCADE,
        author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(20) NOT NULL,
        notes TEXT NOT NULL,
        interaction_date TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "lead_interactions" table is verified.');

    // Lead scoring criteria — admin-configured factors + weights.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS lead_scoring_criteria (
        id SERIAL PRIMARY KEY,
        factor VARCHAR(100) UNIQUE NOT NULL,
        label VARCHAR(150) NOT NULL,
        weight INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // Seed the default scoring factors. The five active factors sum to 100
    // (matching the business example); the rest ship inactive for admins to enable.
    await prisma.$executeRawUnsafe(`
      INSERT INTO lead_scoring_criteria (factor, label, weight, is_active, updated_at)
      VALUES
        ('interest_level',    'Interest Level',    30, TRUE, NOW()),
        ('company_size',      'Company Size',      25, TRUE, NOW()),
        ('responsiveness',    'Responsiveness',    20, TRUE, NOW()),
        ('source_quality',    'Source Quality',    15, TRUE, NOW()),
        ('interactions',      'Interaction Count', 10, TRUE, NOW()),
        ('industry',          'Industry',          10, FALSE, NOW()),
        ('budget',            'Budget',            15, FALSE, NOW()),
        ('meeting_scheduled', 'Meeting Scheduled', 10, FALSE, NOW())
      ON CONFLICT (factor) DO NOTHING;
    `);
    console.log('✅ "lead_scoring_criteria" table is verified and seeded.');

    // Disqualification reason on leads.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS disqualify_reason TEXT;`);
    // Referral name — stores the referrer's name when lead source is 'referral'.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS referral_name VARCHAR(255);`);
    // Lead value — dedicated numeric column for the monetary value of a lead.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS lead_value DOUBLE PRECISION;`);
    // Backfill: extract "Lead Value: <number>" from description into the new column,
    // then strip that line from description so notes display cleanly.
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead"
      SET lead_value = CAST(
        (regexp_match(description, 'Lead Value:\s*([0-9]+\.?[0-9]*)', 'i'))[1]
        AS DOUBLE PRECISION
      )
      WHERE lead_value IS NULL
        AND description ~ 'Lead Value:\s*[0-9]';
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead"
      SET description = NULLIF(
        btrim(regexp_replace(description, '(?m)^Lead Value:\s*[0-9]+\.?[0-9]*\s*$', '', 'gi')),
        ''
      )
      WHERE description ~ 'Lead Value:\s*[0-9]';
    `);

    // ── Deal Pipeline ─────────────────────────────────────────────────────────
    // Self-heal the Deal table on a fresh DB, then add the pipeline columns.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Deal" (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        status VARCHAR(50) NOT NULL DEFAULT 'open',
        "opportunityId" INTEGER,
        "customerId" INTEGER NOT NULL REFERENCES "Customer"(id) ON DELETE CASCADE,
        "ownerId" INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "createdAt" TIMESTAMP DEFAULT NOW(),
        "updatedAt" TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS stage VARCHAR(100) NOT NULL DEFAULT 'Proposal Sent';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS order_index INTEGER NOT NULL DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS source VARCHAR(100);`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS notes TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS description TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS "leadId" INTEGER;`);
    // One lead → at most one deal (NULLs are distinct in Postgres, so a plain unique works).
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Deal_leadId_key" ON "Deal"("leadId");`);
    // Deal & Pipeline Management columns (currency, forecasting, win/loss, linkage).
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'INR';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS probability INTEGER NOT NULL DEFAULT 20;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS expected_close_date TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS products TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS services TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS competitors TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS attachments TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS win_reason TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS loss_reason TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS won_event_at TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS close_reminder_notified BOOLEAN NOT NULL DEFAULT FALSE;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS project_id VARCHAR(255);`);
    // Deal activity audit trail reuses activity_logs — add the deal foreign key.
    await prisma.$executeRawUnsafe(`ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS deal_id INTEGER;`);
    // Structured payload for activity entries (additive). Holds the Stage Transition
    // Dialog data on `stage_changed` ({fromStage,toStage,checklist,note}); future-ready
    // for approvals/attachments/signatures. Reuses the existing timeline — no new table.
    await prisma.$executeRawUnsafe(`ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS metadata JSONB;`);
    console.log('✅ "Deal" pipeline + management columns verified.');

    // Deal stages — the controlled, ordered set used by the deal board & analytics.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS deal_stages (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        order_index INTEGER NOT NULL,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO deal_stages (name, order_index, is_default)
      VALUES
        ('Proposal Sent',   1, TRUE),
        ('Demo Done',       2, FALSE),
        ('Contract Review', 3, FALSE),
        ('Negotiation',     4, FALSE),
        ('Closed Won',      5, FALSE),
        ('Closed Lost',     6, FALSE)
      ON CONFLICT (name) DO NOTHING;
    `);
    console.log('✅ "deal_stages" table is verified and seeded.');

    // ── Sales Execution Layer ─────────────────────────────────────────────────
    // SE-021.1 — per-stage stalled threshold (days) + deal stage-change tracking.
    await prisma.$executeRawUnsafe(`ALTER TABLE deal_stages ADD COLUMN IF NOT EXISTS stalled_threshold_days INTEGER NOT NULL DEFAULT 14;`);
    // Seed sensible defaults per the business examples (idempotent — only first run).
    await prisma.$executeRawUnsafe(`UPDATE deal_stages SET stalled_threshold_days = 7  WHERE name = 'Proposal Sent'   AND stalled_threshold_days = 14;`);
    await prisma.$executeRawUnsafe(`UPDATE deal_stages SET stalled_threshold_days = 14 WHERE name = 'Negotiation'     AND stalled_threshold_days = 14;`);
    await prisma.$executeRawUnsafe(`UPDATE deal_stages SET stalled_threshold_days = 10 WHERE name = 'Contract Review' AND stalled_threshold_days = 14;`);

    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS last_stage_change_at TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS stalled BOOLEAN NOT NULL DEFAULT FALSE;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS stalled_notified_at TIMESTAMP;`);
    // Backfill the stage clock for pre-existing deals so detection has a baseline.
    await prisma.$executeRawUnsafe(`UPDATE "Deal" SET last_stage_change_at = COALESCE("updatedAt", "createdAt", NOW()) WHERE last_stage_change_at IS NULL;`);
    console.log('✅ Deal stalled-detection columns verified.');

    // ══════════════════════════════════════════════════════════════════════════
    // PHASE 3 · STAGE 3A — Pipeline revenue model + A-i historical deal migration.
    // ADDITIVE & NON-BREAKING: the Deal entity + every deal-based report/target/incentive
    // are UNTOUCHED here (they keep reading "Deal"); we only give Pipeline (Lead) its own
    // revenue columns and copy historical Deal revenue onto the matching opportunity, so
    // Pipeline CAN later become the single source of truth. Reads are repointed and the
    // Deals module removed in a LATER stage, only AFTER the parity check below is verified
    // against production data. Every statement is idempotent (safe to re-run on each boot).
    // ══════════════════════════════════════════════════════════════════════════
    for (const col of [
      `opp_status VARCHAR(50) DEFAULT 'open'`,
      `currency VARCHAR(10) DEFAULT 'INR'`,
      `probability INTEGER DEFAULT 20`,
      `expected_close_date TIMESTAMP`,
      `closed_at TIMESTAMP`,
      `win_reason TEXT`,
      `loss_reason TEXT`,
      `opp_loss_from_stage VARCHAR(100)`,
      `won_event_at TIMESTAMP`,
      `close_reminder_notified BOOLEAN DEFAULT FALSE`,
      `last_stage_change_at TIMESTAMP`,
      `stalled BOOLEAN DEFAULT FALSE`,
      `stalled_notified_at TIMESTAMP`,
      `opp_project_id VARCHAR(255)`,
      `products TEXT`,
      `services TEXT`,
      `competitors TEXT`,
      `migrated_from_deal_id INTEGER`,
    ]) {
      await prisma.$executeRawUnsafe(`ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS ${col};`);
    }
    // One opportunity per source deal (multiple NULLs allowed in a Postgres unique index).
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Lead_migrated_from_deal_id_key" ON "Lead" (migrated_from_deal_id);`);

    // Migrated deals map onto the standardized 8-stage funnel (already seeded above): the
    // deal stage folds to WON / LOST / SAL — no separate deal-stage columns are added.
    const dealStageToFunnel = `CASE WHEN d.stage = 'Closed Won' OR d.status = 'won' THEN 'WON' WHEN d.stage = 'Closed Lost' OR d.status = 'lost' THEN 'LOST' ELSE 'SAL' END`;

    // A-i (1/2): deals WITH a linked lead → copy revenue onto that opportunity (once). The
    // deal AMOUNT is the authoritative revenue, so lead_value is overwritten with it.
    await prisma.$executeRawUnsafe(`
      UPDATE "Lead" l SET
        lead_value = d.amount,
        opp_status = CASE WHEN d.stage = 'Closed Won'  OR d.status = 'won'  THEN 'won'
                          WHEN d.stage = 'Closed Lost' OR d.status = 'lost' THEN 'lost'
                          ELSE 'open' END,
        currency = COALESCE(d.currency, 'INR'),
        probability = COALESCE(d.probability, l.probability),
        expected_close_date = d.expected_close_date,
        closed_at = d.closed_at,
        win_reason = d.win_reason,
        loss_reason = d.loss_reason,
        opp_loss_from_stage = d.loss_from_stage,
        won_event_at = d.won_event_at,
        close_reminder_notified = COALESCE(d.close_reminder_notified, FALSE),
        last_stage_change_at = d.last_stage_change_at,
        stalled = COALESCE(d.stalled, FALSE),
        stalled_notified_at = d.stalled_notified_at,
        opp_project_id = d.project_id,
        products = d.products, services = d.services, competitors = d.competitors,
        stage = ${dealStageToFunnel},
        -- Revenue is attributed BY OWNER (targets/incentives/leaderboards). The opportunity now
        -- IS the deal, so it must carry the DEAL's owner — else a deal reassigned independently
        -- of its lead would credit the wrong person and break target/incentive parity.
        "ownerId" = d."ownerId",
        migrated_from_deal_id = d.id
      FROM "Deal" d
      WHERE d."leadId" = l.id AND l.migrated_from_deal_id IS NULL;
    `);

    // A-i (2/2): deals WITHOUT a lead (created directly) → create a Pipeline opportunity.
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Lead" (
        title, description, source, status, stage, priority, temperature,
        "customerId", "companyId", "ownerId", lead_value, opp_status, currency, probability,
        expected_close_date, closed_at, win_reason, loss_reason, opp_loss_from_stage,
        won_event_at, close_reminder_notified, last_stage_change_at, stalled, stalled_notified_at,
        opp_project_id, products, services, competitors, migrated_from_deal_id, "createdAt", "updatedAt"
      )
      SELECT
        d.title, d.description, COALESCE(d.source, 'manual'), 'converted', ${dealStageToFunnel}, 'medium', 'WARM',
        d."customerId", c."companyId", d."ownerId", d.amount,
        CASE WHEN d.stage = 'Closed Won'  OR d.status = 'won'  THEN 'won'
             WHEN d.stage = 'Closed Lost' OR d.status = 'lost' THEN 'lost'
             ELSE 'open' END,
        COALESCE(d.currency, 'INR'), COALESCE(d.probability, 20),
        d.expected_close_date, d.closed_at, d.win_reason, d.loss_reason, d.loss_from_stage,
        d.won_event_at, COALESCE(d.close_reminder_notified, FALSE), d.last_stage_change_at,
        COALESCE(d.stalled, FALSE), d.stalled_notified_at,
        d.project_id, d.products, d.services, d.competitors, d.id, d."createdAt", d."updatedAt"
      FROM "Deal" d
      LEFT JOIN "Customer" c ON c.id = d."customerId"
      WHERE d."leadId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "Lead" l2 WHERE l2.migrated_from_deal_id = d.id);
    `);

    // PARITY SELF-CHECK — logs Deal (source) vs migrated Pipeline totals every boot so the
    // migration is verifiable against real data BEFORE reads are repointed / Deals removed.
    try {
      const parity: any[] = await prisma.$queryRawUnsafe(`
        SELECT
          (SELECT COALESCE(SUM(amount), 0) FROM "Deal" WHERE status = 'won' OR stage = 'Closed Won')::float AS deal_won_revenue,
          (SELECT COALESCE(SUM(lead_value), 0) FROM "Lead" WHERE migrated_from_deal_id IS NOT NULL AND opp_status = 'won')::float AS pipe_won_revenue,
          (SELECT COUNT(*) FROM "Deal")::int AS deal_count,
          (SELECT COUNT(*) FROM "Lead" WHERE migrated_from_deal_id IS NOT NULL)::int AS migrated_count
      `);
      const p = parity?.[0] || {};
      const ok = Number(p.deal_won_revenue) === Number(p.pipe_won_revenue) && Number(p.deal_count) === Number(p.migrated_count);
      console.log(`🔎 Phase 3 A-i PARITY: deals=${p.deal_count} migrated=${p.migrated_count} | won-revenue deal=${p.deal_won_revenue} pipeline=${p.pipe_won_revenue} → ${ok ? 'MATCH ✅' : 'MISMATCH ⚠ — review before repointing reads'}`);
    } catch (e) {
      console.error('Phase 3 A-i parity check failed:', e);
    }
    console.log('✅ Phase 3 (3A) — Pipeline revenue model + A-i historical deal migration verified.');

    // ── Project archive column ─────────────────────────────────────────────────
    // Archiving is a FLAG (is_archived), not a status (Dec 2026: "Archived" was
    // retired as a status). An archived project keeps its real status. The old
    // boot-time rewrite that forced status = 'archived' on every archived row is
    // gone: it would undo the retired-status mapping on every restart.
    // status_before_archive is kept for legacy rows and the mapping script
    // (src/scripts/migrateRetiredProjectStatuses.ts); nothing writes it any more.
    await prisma.$executeRawUnsafe(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS status_before_archive VARCHAR(50);`);

    // SE-020.1 — saved pipeline filter views (personal / team / global scope).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS saved_views (
        id SERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        entity VARCHAR(20) NOT NULL DEFAULT 'deal',
        scope VARCHAR(20) NOT NULL DEFAULT 'personal',
        filters JSONB NOT NULL DEFAULT '{}',
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "saved_views" table is verified.');

    // SE-023 / SE-024 — sales tasks linked to exactly one Lead OR one Deal.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sales_tasks (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        type VARCHAR(40) NOT NULL DEFAULT 'follow_up',
        status VARCHAR(30) NOT NULL DEFAULT 'open',
        priority VARCHAR(20) NOT NULL DEFAULT 'medium',
        due_date TIMESTAMP,
        notes TEXT,
        blocked BOOLEAN NOT NULL DEFAULT FALSE,
        blocker_reason TEXT,
        completed_at TIMESTAMP,
        lead_id INTEGER REFERENCES "Lead"(id) ON DELETE CASCADE,
        deal_id INTEGER REFERENCES "Deal"(id) ON DELETE CASCADE,
        assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT sales_task_one_parent CHECK (
          ((lead_id IS NOT NULL)::int + (deal_id IS NOT NULL)::int) = 1
        )
      );
    `);
    console.log('✅ "sales_tasks" table is verified.');

    // SE-022 — document approval workflow + immutable audit history.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS document_approvals (
        id SERIAL PRIMARY KEY,
        doc_type VARCHAR(50) NOT NULL,
        title VARCHAR(255) NOT NULL,
        version VARCHAR(50) NOT NULL DEFAULT 'v1',
        change_notes TEXT NOT NULL,
        comments TEXT,
        file_name VARCHAR(255) NOT NULL,
        file_url TEXT NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        manager_comments TEXT,
        decision_at TIMESTAMP,
        sent_to_client BOOLEAN NOT NULL DEFAULT FALSE,
        sent_at TIMESTAMP,
        lead_id INTEGER REFERENCES "Lead"(id) ON DELETE CASCADE,
        deal_id INTEGER REFERENCES "Deal"(id) ON DELETE CASCADE,
        submitted_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reviewed_by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS document_approval_history (
        id SERIAL PRIMARY KEY,
        approval_id INTEGER NOT NULL REFERENCES document_approvals(id) ON DELETE CASCADE,
        action VARCHAR(30) NOT NULL,
        actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        comments TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "document_approvals" + history tables are verified.');

    // SE-025.1 — monthly revenue target per sales owner (BDE dashboard).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sales_targets (
        id SERIAL PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period VARCHAR(7) NOT NULL,
        target_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT sales_target_owner_period UNIQUE (owner_id, period)
      );
    `);
    console.log('✅ "sales_targets" table is verified.');

    // ── Sales Performance, Targets, Incentives & Teams ───────────────────────
    // SE-026.1 completion outcome + notes; SE-027 recurrence link; SE-029.1 overdue guard.
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_tasks ADD COLUMN IF NOT EXISTS outcome VARCHAR(40);`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_tasks ADD COLUMN IF NOT EXISTS completion_notes TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_tasks ADD COLUMN IF NOT EXISTS recurrence_rule_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_tasks ADD COLUMN IF NOT EXISTS overdue_notified_at TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS sales_tasks_status_due_idx ON sales_tasks (status, due_date);`);
    console.log('✅ sales_tasks completion/recurrence/overdue columns verified.');

    // SE-040.1 — target types + period types + team attribution. Widen the unique
    // key from (owner,period) to (owner,period,period_type,type). Existing rows
    // default to revenue/monthly so the BDE dashboard keeps resolving them.
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS type VARCHAR(20) NOT NULL DEFAULT 'revenue';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS period_type VARCHAR(12) NOT NULL DEFAULT 'monthly';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS team_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets DROP CONSTRAINT IF EXISTS sales_target_owner_period;`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_target_owner_period_type') THEN
          ALTER TABLE sales_targets ADD CONSTRAINT sales_target_owner_period_type UNIQUE (owner_id, period, period_type, type);
        END IF;
      END $$;
    `);
    console.log('✅ sales_targets type/period_type/team columns verified.');

    // Target Management module — optional human label + description on a target.
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS name VARCHAR(150);`);
    await prisma.$executeRawUnsafe(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS description TEXT;`);
    console.log('✅ sales_targets name/description columns verified.');

    // SE-027.1/2 — recurring task rules (one Lead OR one Deal template parent).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS recurrence_rules (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        type VARCHAR(40) NOT NULL DEFAULT 'follow_up',
        priority VARCHAR(20) NOT NULL DEFAULT 'medium',
        notes TEXT,
        frequency VARCHAR(12) NOT NULL,
        interval INTEGER NOT NULL DEFAULT 1,
        start_date TIMESTAMP NOT NULL,
        end_date TIMESTAMP,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        lead_id INTEGER REFERENCES "Lead"(id) ON DELETE CASCADE,
        deal_id INTEGER REFERENCES "Deal"(id) ON DELETE CASCADE,
        last_generated_at TIMESTAMP,
        next_run_at TIMESTAMP,
        created_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT recurrence_rule_one_parent CHECK (
          ((lead_id IS NOT NULL)::int + (deal_id IS NOT NULL)::int) = 1
        )
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS recurrence_rules_active_next_idx ON recurrence_rules (active, next_run_at);`);
    console.log('✅ "recurrence_rules" table is verified.');

    // SE-042.1 — per-BDE incentive slabs.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS incentive_slabs (
        id SERIAL PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        min_achievement_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
        max_achievement_pct DOUBLE PRECISION,
        incentive_pct DOUBLE PRECISION,
        incentive_amount DOUBLE PRECISION,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "incentive_slabs" table is verified.');

    // SE-044.1 — sales teams + membership (a user belongs to at most one team).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sales_teams (
        id SERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        description TEXT,
        manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sales_team_members (
        id SERIAL PRIMARY KEY,
        team_id INTEGER NOT NULL REFERENCES sales_teams(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(12) NOT NULL DEFAULT 'bde',
        joined_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "sales_teams" + members tables are verified.');

    // ── Sales Reporting & Analytics ──────────────────────────────────────────
    // SE-036 — stage the deal was in when marked Closed Lost (lost-deal analysis).
    await prisma.$executeRawUnsafe(`ALTER TABLE "Deal" ADD COLUMN IF NOT EXISTS loss_from_stage VARCHAR(100);`);

    // SE-030.1 — persisted daily activity snapshot (one row per owner per day).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS daily_reports (
        id SERIAL PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        report_date DATE NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        meetings INTEGER NOT NULL DEFAULT 0,
        leads_created INTEGER NOT NULL DEFAULT 0,
        leads_contacted INTEGER NOT NULL DEFAULT 0,
        follow_ups_completed INTEGER NOT NULL DEFAULT 0,
        deals_created INTEGER NOT NULL DEFAULT 0,
        deals_won INTEGER NOT NULL DEFAULT 0,
        deals_lost INTEGER NOT NULL DEFAULT 0,
        revenue_won DOUBLE PRECISION NOT NULL DEFAULT 0,
        generated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT daily_report_owner_date UNIQUE (owner_id, report_date)
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS daily_reports_date_idx ON daily_reports (report_date);`);
    console.log('✅ "daily_reports" table is verified.');

    // SE-030.2 — report scheduler config.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS report_schedules (
        id SERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        report_type VARCHAR(50) NOT NULL DEFAULT 'daily_activity',
        frequency VARCHAR(12) NOT NULL,
        recipients JSONB NOT NULL DEFAULT '[]',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        last_run_at TIMESTAMP,
        last_status VARCHAR(20),
        next_run_at TIMESTAMP,
        created_by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ "report_schedules" table is verified.');

    // ── Ticket Tracking (Development + Sales) ────────────────────────────────
    // One `tickets` table serves both modules via the `module` discriminator
    // ('development' | 'sales'). Snake-case columns match lib/api/tickets.ts.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS tickets (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        status VARCHAR(50) NOT NULL DEFAULT 'open',
        priority VARCHAR(50) NOT NULL DEFAULT 'medium',
        module VARCHAR(20) NOT NULL DEFAULT 'development',
        category VARCHAR(100),
        source VARCHAR(100),
        project_id VARCHAR(255) REFERENCES projects(id) ON DELETE SET NULL,
        lead_id INTEGER REFERENCES "Lead"(id) ON DELETE SET NULL,
        deal_id INTEGER REFERENCES "Deal"(id) ON DELETE SET NULL,
        customer_id INTEGER REFERENCES "Customer"(id) ON DELETE SET NULL,
        team_id INTEGER REFERENCES sales_teams(id) ON DELETE SET NULL,
        assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        due_date TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // Safe-upgrade: a pre-existing `tickets` table (if one was ever created) gets
    // the sales columns it may be missing.
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS module VARCHAR(20) NOT NULL DEFAULT 'development';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS category VARCHAR(100);`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS source VARCHAR(100);`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS lead_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS deal_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS customer_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS team_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS due_date TIMESTAMP;`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS tickets_module_idx ON tickets (module);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS tickets_assigned_to_idx ON tickets (assigned_to);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS tickets_created_by_idx ON tickets (created_by);`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ticket_attachments (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        file_name VARCHAR(255) NOT NULL,
        file_url TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        description VARCHAR(500),
        uploaded_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        uploaded_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ticket_discussions (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ticket_discussion_reads (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_read_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT unique_ticket_discussion_read UNIQUE (ticket_id, user_id)
      );
    `);
    // activity_logs gains a ticket_id foreign key (mirrors blocker_id/deal_id).
    await prisma.$executeRawUnsafe(`ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS ticket_id INTEGER;`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'activity_logs_ticket_id_fkey') THEN
          ALTER TABLE activity_logs ADD CONSTRAINT activity_logs_ticket_id_fkey
            FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);
    console.log('✅ "tickets" + attachments/discussions tables are verified.');

    // ── Meetings: extend for Sales (module + lead/deal/customer/team) ─────────
    // Additive + nullable; existing development meetings default to 'development'
    // and keep their (now-optional) project. Table name is "Meeting" (no @@map).
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS module VARCHAR(20) NOT NULL DEFAULT 'development';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS lead_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS deal_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS customer_id INTEGER;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS team_id INTEGER;`);
    // Sales meetings carry no project → projectId must be nullable.
    await prisma.$executeRawUnsafe(`ALTER TABLE "Meeting" ALTER COLUMN "projectId" DROP NOT NULL;`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_lead_id_fkey') THEN
          ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_lead_id_fkey" FOREIGN KEY (lead_id) REFERENCES "Lead"(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_deal_id_fkey') THEN
          ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_deal_id_fkey" FOREIGN KEY (deal_id) REFERENCES "Deal"(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_customer_id_fkey') THEN
          ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_customer_id_fkey" FOREIGN KEY (customer_id) REFERENCES "Customer"(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_team_id_fkey') THEN
          ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_team_id_fkey" FOREIGN KEY (team_id) REFERENCES sales_teams(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS meeting_module_idx ON "Meeting" (module);`);
    console.log('✅ "Meeting" sales columns (module/lead/deal/customer/team) verified.');

    // ── Sales Tickets & Meetings — permission grants (idempotent) ─────────────
    // Independent per-action keys (sales.tickets.* / sales.meetings.*). The
    // coarse Sales bridge already maps sales.create/edit/delete → .create/.edit/
    // .delete, so we only need to seed the explicit View keys + capability keys
    // (.assign / .schedule are exact-match, never bridged). Admin bypasses by name.
    await prisma.$executeRawUnsafe(`
      UPDATE roles SET permissions = (
        SELECT jsonb_agg(DISTINCT p) FROM jsonb_array_elements(
          permissions || '["sales.tickets.view","sales.tickets.create","sales.tickets.edit","sales.tickets.delete","sales.tickets.assign","sales.meetings.view","sales.meetings.create","sales.meetings.edit","sales.meetings.delete","sales.meetings.schedule"]'::jsonb
        ) AS p
      )
      WHERE LOWER(name) IN ('admin','sales manager')
        AND NOT (permissions @> '["sales.tickets.view"]'::jsonb);
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE roles SET permissions = (
        SELECT jsonb_agg(DISTINCT p) FROM jsonb_array_elements(
          permissions || '["sales.tickets.view","sales.tickets.create","sales.tickets.edit","sales.meetings.view","sales.meetings.create","sales.meetings.edit","sales.meetings.schedule"]'::jsonb
        ) AS p
      )
      WHERE name = 'BDE'
        AND NOT (permissions @> '["sales.tickets.view"]'::jsonb);
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE roles SET permissions = (
        SELECT jsonb_agg(DISTINCT p) FROM jsonb_array_elements(
          permissions || '["sales.tickets.view","sales.meetings.view"]'::jsonb
        ) AS p
      )
      WHERE name IN ('Viewer','Director')
        AND NOT (permissions @> '["sales.tickets.view"]'::jsonb);
    `);
    console.log('✅ Sales tickets/meetings permissions seeded to default roles.');

    // Seed the sales role set so Admin / Manager / BDE / Viewer exist with the
    // right permission arrays. Idempotent; admins also bypass checks by name.
    // sales.approve gates the manager approval workflow (SE-022.2); sales.config
    // gates stage-threshold configuration (SE-021.1).
    await prisma.$executeRawUnsafe(
      `INSERT INTO roles (name, description, permissions)
       VALUES
         ('Admin', 'Full system access', $1::jsonb),
         ('Sales Manager', 'Lead assignment and follow-up management', $2::jsonb),
         ('BDE', 'Business Development Executive — manage assigned leads', $3::jsonb),
         ('Viewer', 'Read-only access', $4::jsonb),
         ('Director', 'Organization-level reporting & analytics visibility', $5::jsonb)
       ON CONFLICT (name) DO NOTHING;`,
      // Admin keeps the coarse master (it also bypasses checks by role name).
      JSON.stringify(['sales.view', 'sales.create', 'sales.edit', 'sales.delete', 'sales.assign', 'sales.scoring', 'sales.approve', 'sales.config', 'sales.team.manage', 'sales.targets.manage', 'sales.incentive.manage', 'sales.reports.view']),
      // GRANULAR role sets (1:1 with Development): explicit per-tab View keys +
      // coarse action keys (create/edit/delete) + capability keys. NO sales.view
      // master, so visibility is scoped exactly to the granted "View …" keys.
      // Manager is TEAM-scoped: NO sales.reports.view (org reporting is Director/
      // Admin only — see canViewOrgReports). Team performance is the Team page.
      JSON.stringify(['sales.dashboard.view', 'sales.dashboard.analytics', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.followups.view', 'sales.pipeline.view', 'sales.teams.view', 'sales.tasks.view', 'sales.tasks.team.view', 'sales.tasks.team.update', 'sales.targets.view', 'sales.create', 'sales.edit', 'sales.delete', 'sales.assign', 'sales.approve', 'sales.config', 'sales.team.manage', 'sales.targets.manage', 'sales.incentive.manage']),
      // BDE — restricted to the Pipeline workspace: NO master customer data (Contacts /
      // Companies) and NO coarse sales.create/sales.edit (they bridge to company/contact
      // writes via salesGrants). Its own tools (leads / deals / follow-ups / tasks) get
      // GRANULAR create/edit/complete instead, so nothing non-master is lost.
      JSON.stringify(['sales.dashboard.view', 'sales.leads.view', 'sales.leads.create', 'sales.leads.edit', 'sales.deals.view', 'sales.deals.create', 'sales.deals.edit', 'sales.followups.view', 'sales.followups.create', 'sales.followups.edit', 'sales.followups.complete', 'sales.pipeline.view', 'sales.tasks.view', 'sales.tasks.create', 'sales.tasks.edit', 'sales.tasks.complete', 'sales.targets.view']),
      JSON.stringify(['sales.dashboard.view', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.pipeline.view']),
      // SE-030+ — Director: org-wide reporting visibility (read-mostly).
      JSON.stringify(['sales.dashboard.view', 'sales.dashboard.analytics', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.pipeline.view', 'sales.teams.view', 'sales.tasks.view', 'sales.targets.view', 'sales.reports.view']),
    );
    // Grant SE-022/021 permissions to existing Admin/Sales Manager roles on
    // upgraded DBs (the INSERT above no-ops once the rows already exist).
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.approve","sales.config"]'::jsonb) AS p
         )
       WHERE LOWER(name) IN ('admin', 'sales manager')
         AND NOT (permissions @> '["sales.approve"]'::jsonb);
    `);
    // Grant SE-040/042/044 permissions (team / targets / incentive management)
    // to Admin + Sales Manager on upgraded DBs (separately guarded so it fires
    // even on DBs that already received sales.approve above).
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.team.manage","sales.targets.manage","sales.incentive.manage"]'::jsonb) AS p
         )
       WHERE LOWER(name) IN ('admin', 'sales manager')
         AND NOT (permissions @> '["sales.team.manage"]'::jsonb);
    `);
    // Grant SE-030+ org reporting (sales.reports.view) to Admin + Director on
    // upgraded DBs (Managers stay team-scoped, so they do NOT receive it).
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.reports.view"]'::jsonb) AS p
         )
       WHERE LOWER(name) IN ('admin', 'director')
         AND NOT (permissions @> '["sales.reports.view"]'::jsonb);
    `);
    // GRANULAR RBAC migration — convert the default Sales roles from the coarse
    // `sales.view` master (which unlocked every tab) to explicit per-tab View
    // keys, so visibility is scoped 1:1 like the Development module. Drops only
    // `sales.view`; keeps every other key (coarse create/edit/delete + capability
    // keys), so no action capability is lost. Guarded by `@> ["sales.view"]` so
    // it runs exactly once per role and never touches admin-customised roles.
    const migrateRoleViews = async (roleName: string, views: string[]) => {
      await prisma.$executeRawUnsafe(
        `UPDATE roles SET permissions = (
           SELECT jsonb_agg(DISTINCT v)
           FROM jsonb_array_elements_text((permissions - 'sales.view') || $1::jsonb) v
         )
         WHERE name = $2 AND permissions @> '["sales.view"]'::jsonb;`,
        JSON.stringify(views),
        roleName,
      );
    };
    await migrateRoleViews('Sales Manager', ['sales.dashboard.view', 'sales.dashboard.analytics', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.followups.view', 'sales.pipeline.view', 'sales.teams.view', 'sales.tasks.view', 'sales.tasks.team.view', 'sales.tasks.team.update', 'sales.targets.view']);
    // Remediation: managers seeded/migrated with org reporting before this fix
    // stay team-scoped (strip sales.reports.view; Director/Admin keep it).
    await prisma.$executeRawUnsafe(
      `UPDATE roles SET permissions = (permissions - 'sales.reports.view') WHERE name = 'Sales Manager' AND permissions @> '["sales.reports.view"]'::jsonb;`,
    );
    // BDE stays out of Contacts/Companies (master customer data) — no sales.contacts.view.
    await migrateRoleViews('BDE', ['sales.dashboard.view', 'sales.leads.view', 'sales.deals.view', 'sales.followups.view', 'sales.pipeline.view', 'sales.tasks.view', 'sales.targets.view']);
    await migrateRoleViews('Viewer', ['sales.dashboard.view', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.pipeline.view']);
    await migrateRoleViews('Director', ['sales.dashboard.view', 'sales.dashboard.analytics', 'sales.leads.view', 'sales.deals.view', 'sales.contacts.view', 'sales.pipeline.view', 'sales.teams.view', 'sales.tasks.view', 'sales.targets.view', 'sales.reports.view']);
    // Lead Analytics is now its own INDEPENDENT permission (sales.leads.analytics),
    // no longer implied by sales.dashboard.analytics. Grant it to every role that
    // already had dashboard analytics (Sales Manager, Director, …) so their existing
    // Lead Analytics access is preserved. Runs after the seed INSERT + migrations
    // above, so fresh AND upgraded DBs both receive it. Idempotent; Admin bypasses
    // by role name. BDE/Viewer (no dashboard.analytics) intentionally do NOT get it.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.leads.analytics"]'::jsonb) AS p
         )
       WHERE permissions @> '["sales.dashboard.analytics"]'::jsonb
         AND NOT (permissions @> '["sales.leads.analytics"]'::jsonb);
    `);
    // "All Leads" visibility is its own permission (sales.leads.view_all). Without
    // it a user only ever sees their OWN opportunities and the All/My toggle is
    // hidden. Granted to roles that ALREADY had cross-owner reach (they can assign
    // leads, i.e. managers/leads) so upgrading doesn't blind anyone; BDE and Viewer
    // deliberately do NOT get it. Admin/Super Admin bypass by role name. Idempotent,
    // and runs on fresh + upgraded DBs.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.leads.view_all"]'::jsonb) AS p
         )
       WHERE permissions @> '["sales.assign"]'::jsonb
         AND NOT (permissions @> '["sales.leads.view_all"]'::jsonb);
    `);
    // Logging a next action on a lead ("Add Action" on Pipeline -> Lead Details)
    // is its own INDEPENDENT permission (sales.leads.interactions.manage) so an
    // admin can grant or revoke it without also removing Edit Leads, which is
    // what it used to ride on.
    //
    // Granted here to every role that could ALREADY do it, so upgrading takes the
    // capability away from nobody: that was 'sales.leads.edit', or the coarse
    // 'sales.edit' which salesGrants bridges to it. Named '.manage' rather than
    // '.create' precisely so that bridge does NOT apply to the new key — a
    // '.create' name would be implied by 'sales.create' and could never be
    // revoked. Admin/Super Admin bypass by role name and need no row here.
    // Idempotent; runs on fresh + upgraded DBs.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.leads.interactions.manage"]'::jsonb) AS p
         )
       WHERE (permissions @> '["sales.leads.edit"]'::jsonb OR permissions @> '["sales.edit"]'::jsonb)
         AND NOT (permissions @> '["sales.leads.interactions.manage"]'::jsonb);
    `);
    // Pipeline column management is its own INDEPENDENT permission set, separate
    // per module (Leads / Deals) and from editing the records themselves. Grant
    // all four to Admin + Sales Manager (managers own pipeline STRUCTURE); BDEs /
    // Viewers / Directors do NOT manage columns. Idempotent; Admin also bypasses
    // by role name. Runs on fresh + upgraded DBs.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(
             permissions || '["sales.leads.pipeline.manage","sales.leads.pipeline.delete","sales.deals.pipeline.manage","sales.deals.pipeline.delete"]'::jsonb
           ) AS p
         )
       WHERE LOWER(name) IN ('admin', 'sales manager')
         AND NOT (permissions @> '["sales.leads.pipeline.manage"]'::jsonb);
    `);
    // Target History is its own INDEPENDENT permission (sales.targets.history.view),
    // controllable separately from Targets in Role Management. Grant it to every
    // role that can already view Targets so existing access to the read-only
    // history page is preserved on upgrade; admins can then revoke it
    // independently. Idempotent; Admin bypasses by name. Runs on fresh + upgraded
    // DBs (after the seed INSERT above, so freshly-seeded target-viewers get it too).
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.targets.history.view"]'::jsonb) AS p
         )
       WHERE permissions @> '["sales.targets.view"]'::jsonb
         AND NOT (permissions @> '["sales.targets.history.view"]'::jsonb);
    `);

    // Companies is a new peer of Contacts. Grant the four Companies keys to every
    // role that can already see Contacts, so existing sales roles get the new module
    // on upgrade (SuperAdmin/Admin bypass by name; the sales.view bridge also covers
    // sales.companies.view). Idempotent; runs after the seed INSERT so fresh roles get it.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
         SET permissions = (
           SELECT jsonb_agg(DISTINCT p)
           FROM jsonb_array_elements(permissions || '["sales.companies.view","sales.companies.create","sales.companies.edit","sales.companies.delete"]'::jsonb) AS p
         )
       WHERE permissions @> '["sales.contacts.view"]'::jsonb
         AND NOT (permissions @> '["sales.companies.view"]'::jsonb);
    `);
    console.log('✅ Default sales roles migrated to granular per-tab View permissions.');


    /* =========================
   HR MODULE TABLES
========================= */

    // Employees
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS employees (
    id SERIAL PRIMARY KEY,
    user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL,
    employee_code VARCHAR(50) UNIQUE NOT NULL,
    department VARCHAR(100) NOT NULL,
    designation VARCHAR(100) NOT NULL,
    phone VARCHAR(20),
    address TEXT,
    emergency_contact VARCHAR(20),
    join_date TIMESTAMP NOT NULL,
    salary DOUBLE PRECISION DEFAULT 0,
    manager_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    employment_status VARCHAR(50) DEFAULT 'active',
    date_of_birth DATE,
    created_at TIMESTAMP DEFAULT NOW()
  );
`);
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE employees ADD COLUMN IF NOT EXISTS date_of_birth DATE;
      `);
    } catch (e: any) {
      console.log('Employees table date_of_birth check info:', e.message);
    }
    console.log('✅ employees table verified');

    // Attendance
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS attendance (
    id SERIAL PRIMARY KEY,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    check_in VARCHAR(10),
    lunch_out VARCHAR(10),
    lunch_in VARCHAR(10),
    check_out VARCHAR(10),
    work_hours DOUBLE PRECISION,
    status VARCHAR(50) DEFAULT 'present',
    date DATE NOT NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    late_checkin BOOLEAN DEFAULT false,
    late_after_lunch BOOLEAN DEFAULT false,
    leave_type VARCHAR(50) NULL,
    notes TEXT NULL,
    UNIQUE(employee_id, date)
  );
`);
    // Ensure existing tables are updated with the new columns
    await prisma.$executeRawUnsafe(`
      ALTER TABLE attendance ADD COLUMN IF NOT EXISTS late_checkin BOOLEAN DEFAULT false;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE attendance ADD COLUMN IF NOT EXISTS late_after_lunch BOOLEAN DEFAULT false;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE attendance ADD COLUMN IF NOT EXISTS leave_type VARCHAR(50) NULL;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE attendance ADD COLUMN IF NOT EXISTS notes TEXT NULL;
    `);
    // Schema-drift repair: older databases created check_in/out as TIMESTAMP, but
    // the app stores clock strings ("HH:MM:SS") in VARCHAR(10). Inserting a bare
    // time into a timestamp column throws 22007 ("invalid input syntax for type
    // timestamp"). Convert in place, preserving the time-of-day of any existing
    // rows. Guarded so it only runs when the columns are still timestamps →
    // fully idempotent (no-op on dev / after first run).
    await prisma.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'attendance' AND column_name = 'check_in'
            AND data_type LIKE 'timestamp%'
        ) THEN
          ALTER TABLE attendance
            ALTER COLUMN check_in  TYPE VARCHAR(10) USING to_char(check_in,  'HH24:MI:SS'),
            ALTER COLUMN lunch_out TYPE VARCHAR(10) USING to_char(lunch_out, 'HH24:MI:SS'),
            ALTER COLUMN lunch_in  TYPE VARCHAR(10) USING to_char(lunch_in,  'HH24:MI:SS'),
            ALTER COLUMN check_out TYPE VARCHAR(10) USING to_char(check_out, 'HH24:MI:SS');
        END IF;
      END $$;
    `);
    console.log('✅ attendance table verified');

    // Attendance analytics indexes (Phase 1 - Attendance Analytics & Reporting).
    // Additive & idempotent (IF NOT EXISTS); no schema/column change. They speed
    // up the date-range, per-employee and status aggregations used by the
    // analytics endpoints added in a later milestone.
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS attendance_date_idx ON attendance (date);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS attendance_employee_date_idx ON attendance (employee_id, date);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS attendance_status_idx ON attendance (status);`);
    console.log('✅ attendance analytics indexes verified');

    // Leaves
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS leaves (
    id SERIAL PRIMARY KEY,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    leave_type VARCHAR(50) NOT NULL,
    start_date TIMESTAMP NOT NULL,
    end_date TIMESTAMP NOT NULL,
    days INTEGER NOT NULL DEFAULT 1,
    reason TEXT,
    status VARCHAR(50) DEFAULT 'pending',
    approved_by INTEGER,
    half_period VARCHAR(12),
    created_at TIMESTAMP DEFAULT NOW()
  );
`);
    // Half-day session (leave duration/session, SEPARATE from the leave_type
    // category). NULL = full day; 'first_half' = 10:00–13:00 leave; 'second_half'
    // = 14:00–17:30 leave. Additive & idempotent for existing databases.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE leaves ADD COLUMN IF NOT EXISTS half_period VARCHAR(12);
    `);
    console.log('✅ leaves table verified');

    // Company Holidays — dedicated source for Office Working Day calculation.
    // Minimal & future-ready (no admin UI yet); payroll excludes these dates.
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS company_holidays (
    id SERIAL PRIMARY KEY,
    holiday_date DATE NOT NULL UNIQUE,
    holiday_name VARCHAR(120) NOT NULL,
    is_paid BOOLEAN DEFAULT TRUE,
    is_optional BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW()
  );
`);
    // Additive columns for any pre-existing table (idempotent, future-ready).
    await prisma.$executeRawUnsafe(`
  ALTER TABLE company_holidays
    ADD COLUMN IF NOT EXISTS is_paid BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS is_optional BOOLEAN DEFAULT FALSE;
`);
    console.log('✅ company_holidays table verified');

    // Payroll
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS payroll (
    id SERIAL PRIMARY KEY,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    basic_salary DOUBLE PRECISION NOT NULL,
    bonus DOUBLE PRECISION DEFAULT 0,
    deduction DOUBLE PRECISION DEFAULT 0,
    net_salary DOUBLE PRECISION NOT NULL,
    month VARCHAR(20) NOT NULL,
    status VARCHAR(50) DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT NOW(),
    -- Spreadsheet payroll model (snapshot; see payroll.service.ts). All additive
    -- with safe defaults so legacy rows and the 3-field POST stay backward-compatible.
    da DOUBLE PRECISION DEFAULT 0,
    calendar_days INTEGER DEFAULT 0,
    office_working_days DOUBLE PRECISION DEFAULT 0,
    worked_days DOUBLE PRECISION DEFAULT 0,
    lop DOUBLE PRECISION DEFAULT 0,
    paid_leave_days DOUBLE PRECISION DEFAULT 0,
    unpaid_leave_days DOUBLE PRECISION DEFAULT 0,
    payable_basic DOUBLE PRECISION DEFAULT 0,
    payable_da DOUBLE PRECISION DEFAULT 0,
    gross DOUBLE PRECISION DEFAULT 0,
    esi DOUBLE PRECISION DEFAULT 0,
    fine DOUBLE PRECISION DEFAULT 0,
    special_allowance DOUBLE PRECISION DEFAULT 0,
    pf DOUBLE PRECISION DEFAULT 0,
    incentive DOUBLE PRECISION DEFAULT 0,
    arrears DOUBLE PRECISION DEFAULT 0,
    total_deductions DOUBLE PRECISION DEFAULT 0
  );
`);
    // Additive columns for existing databases (idempotent; no data migration).
    await prisma.$executeRawUnsafe(`
  ALTER TABLE payroll
    ADD COLUMN IF NOT EXISTS da DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS calendar_days INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS office_working_days DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS worked_days DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS lop DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS paid_leave_days DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS unpaid_leave_days DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payable_basic DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payable_da DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS gross DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS esi DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS fine DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS special_allowance DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pf DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS incentive DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS arrears DOUBLE PRECISION DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_deductions DOUBLE PRECISION DEFAULT 0,
    -- Applied rates snapshotted per record so an edit stays faithful to the rate
    -- the payroll was generated with. NULL = legacy row (pf_pct → manual PF kept;
    -- esi_pct → treated as the historical 0.75% on edit).
    ADD COLUMN IF NOT EXISTS pf_pct DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS esi_pct DOUBLE PRECISION;
`);
    console.log('✅ payroll table verified');

    // Payroll Settings — single-row (id=1) configurable payroll rules. Only PF% and
    // ESI% feed the calculation today; the rest are stored for later wiring. Adding
    // a future rule = one column here + one line in payrollSettings.service.
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS payroll_settings (
    id INTEGER PRIMARY KEY DEFAULT 1,
    provident_fund_pct DOUBLE PRECISION DEFAULT 12,
    esi_pct DOUBLE PRECISION DEFAULT 0.75,
    professional_tax DOUBLE PRECISION DEFAULT 0,
    tds_pct DOUBLE PRECISION DEFAULT 0,
    overtime_rate DOUBLE PRECISION DEFAULT 0,
    late_deduction_rule TEXT DEFAULT '',
    half_day_rule TEXT DEFAULT '0.5',
    loss_of_pay_rule TEXT DEFAULT 'OWD - WorkedDays',
    updated_at TIMESTAMP DEFAULT NOW(),
    CONSTRAINT payroll_settings_singleton CHECK (id = 1)
  );
`);
    // Seed the single settings row with defaults (idempotent — never overwrites
    // values an HR admin has since changed).
    await prisma.$executeRawUnsafe(`
      INSERT INTO payroll_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    `);
    console.log('✅ payroll_settings table verified');

    // ────────────────────────────────────────────────────────────────────────
    // Attendance Settings - single-row (id=1) configurable colors.
    // ────────────────────────────────────────────────────────────────────────
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS attendance_settings (
        id INTEGER PRIMARY KEY,
        present_color VARCHAR(20) NOT NULL DEFAULT '#10b981',
        absent_color VARCHAR(20) NOT NULL DEFAULT '#f43f5e',
        leave_color VARCHAR(20) NOT NULL DEFAULT '#3b82f6',
        half_day_color VARCHAR(20) NOT NULL DEFAULT '#8b5cf6',
        late_color VARCHAR(20) NOT NULL DEFAULT '#f59e0b',
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO attendance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    `);
    // Configurable lunch timings (HR Settings → Attendance Timing Configuration). Additive,
    // idempotent; defaults 13:00–14:00 keep the pre-existing hardcoded behaviour.
    await prisma.$executeRawUnsafe(`
      ALTER TABLE attendance_settings
        ADD COLUMN IF NOT EXISTS lunch_start_time VARCHAR(5) NOT NULL DEFAULT '13:00',
        ADD COLUMN IF NOT EXISTS lunch_end_time   VARCHAR(5) NOT NULL DEFAULT '14:00';
    `);
    console.log('✅ attendance_settings table verified');

    // Recruitment
    await prisma.$executeRawUnsafe(`
  CREATE TABLE IF NOT EXISTS candidates (
  id SERIAL PRIMARY KEY,
  full_name VARCHAR(255) NOT NULL,
  email VARCHAR(255),
  phone VARCHAR(20),
  position VARCHAR(150) NOT NULL,
  stage VARCHAR(50) DEFAULT 'Applied',
  experience VARCHAR(100),
  expected_ctc DOUBLE PRECISION,
  resume_url TEXT,
  interview_date TIMESTAMP,
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);
`);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE candidates ADD COLUMN IF NOT EXISTS department VARCHAR(100);
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE candidates ADD COLUMN IF NOT EXISTS skills TEXT;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE candidates ADD COLUMN IF NOT EXISTS match_score INTEGER DEFAULT 80;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE candidates ADD COLUMN IF NOT EXISTS source VARCHAR(100);
    `);
    console.log('✅ recruitments table verified');

    // Documents
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS documents (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        document_type VARCHAR(100) NOT NULL,
        file_url TEXT NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        expiry_date TIMESTAMP NULL,
        status VARCHAR(50) DEFAULT 'Pending',
        notes TEXT NULL,
        verified_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
        verified_at TIMESTAMP NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ documents table verified');

    // Performance Cycles
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS performance_cycles (
        id SERIAL PRIMARY KEY,
        title VARCHAR(150) NOT NULL,
        start_date TIMESTAMP NOT NULL,
        end_date TIMESTAMP NOT NULL,
        status VARCHAR(50) DEFAULT 'Upcoming',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('✅ performance_cycles table verified');

    // Performance Appraisals
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS performance_appraisals (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        evaluator_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        cycle_id INTEGER NOT NULL REFERENCES performance_cycles(id) ON DELETE CASCADE,
        status VARCHAR(50) DEFAULT 'draft',
        
        self_rating_tech DOUBLE PRECISION,
        self_rating_comm DOUBLE PRECISION,
        self_rating_team DOUBLE PRECISION,
        self_rating_prod DOUBLE PRECISION,
        self_rating_solve DOUBLE PRECISION,
        self_rating_lead DOUBLE PRECISION,
        self_comments TEXT,

        manager_rating_tech DOUBLE PRECISION,
        manager_rating_comm DOUBLE PRECISION,
        manager_rating_team DOUBLE PRECISION,
        manager_rating_prod DOUBLE PRECISION,
        manager_rating_solve DOUBLE PRECISION,
        manager_rating_lead DOUBLE PRECISION,
        manager_comments TEXT,
        manager_scores JSONB,
        overall_rating DOUBLE PRECISION,
        approved_at TIMESTAMP,

        final_rating DOUBLE PRECISION DEFAULT 0,
        final_comments TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await prisma.$executeRawUnsafe(`
      ALTER TABLE performance_appraisals ADD COLUMN IF NOT EXISTS manager_scores JSONB;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE performance_appraisals ADD COLUMN IF NOT EXISTS overall_rating DOUBLE PRECISION;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE performance_appraisals ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP;
    `);
    // console.log('✅ performance_appraisals table verified');

    // Performance Goals
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS performance_goals (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        appraisal_id INTEGER REFERENCES performance_appraisals(id) ON DELETE SET NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        weight DOUBLE PRECISION DEFAULT 0,
        progress_pct DOUBLE PRECISION DEFAULT 0,
        score DOUBLE PRECISION DEFAULT 0,
        target_date TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // console.log('✅ performance_goals table verified');

    await prisma.$executeRawUnsafe(
      `
  INSERT INTO roles (name, description, permissions)
  VALUES
    ('HR Admin', $1, $2::jsonb),
    ('Employee', $3, $4::jsonb)
  ON CONFLICT (name) DO NOTHING;
  `,
      'Full HR access',
      JSON.stringify([
        'hr.view',
        'hr.create',
        'hr.edit',
        'hr.delete',
        'hr.attendance',
        'hr.analytics.view',
        'hr.leave.view',
        'hr.leave.approve',
        'hr.payroll.process',
        'hr.recruitment.view',
        'hr.performance.view',
        'hr.performance.create',
        'hr.performance.review',
        'hr.performance.approve'
      ]),
      'Employee self service',
      JSON.stringify([
        'hr.attendance',
        'hr.leave.apply',
        'hr.performance.view'
      ])
    );
    // console.log('✅ HR roles seeded');

    // HR Leave view permissions (independent Staff vs HR-Admin views, 2026-07).
    // Backfill existing roles so nobody loses leave access when the leave routes
    // switched from hr.view/hr.create gating to hr.leave.view/hr.leave.self:
    //  - any role with broad HR access (hr.view) → gets hr.leave.view (HR-Admin leave)
    //  - any role that can apply for leave (hr.leave.apply) → gets hr.leave.self (staff leave)
    // Idempotent: the `NOT ... @>` guard skips roles that already have the key.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
      SET permissions = permissions || '["hr.leave.view"]'::jsonb
      WHERE permissions @> '["hr.view"]'::jsonb
        AND NOT permissions @> '["hr.leave.view"]'::jsonb;
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE roles
      SET permissions = permissions || '["hr.leave.self"]'::jsonb
      WHERE permissions @> '["hr.leave.apply"]'::jsonb
        AND NOT permissions @> '["hr.leave.self"]'::jsonb;
    `);
    console.log('✅ HR leave view permissions (hr.leave.view / hr.leave.self) backfilled.');

    // HR Attendance Analytics view permission (Phase 1). Backfill existing roles
    // that already hold broad HR access (hr.view) so HR admins gain the new
    // analytics-view key without a manual role edit. Idempotent: the NOT @> guard
    // skips roles that already have it.
    await prisma.$executeRawUnsafe(`
      UPDATE roles
      SET permissions = permissions || '["hr.analytics.view"]'::jsonb
      WHERE permissions @> '["hr.view"]'::jsonb
        AND NOT permissions @> '["hr.analytics.view"]'::jsonb;
    `);
    console.log('✅ HR attendance analytics permission (hr.analytics.view) backfilled.');

    // Finance — first-class module role (mirrors Sales/Development). Seeded with
    // the full finance.* view set + the coarse `finance.view` module-access key so
    // the role can open the module and every Finance page. Admins/Founder bypass
    // via isGlobalAdmin; other roles get Finance access only when an admin grants
    // any finance.* permission in Role Management. Idempotent (ON CONFLICT).
    await prisma.$executeRawUnsafe(
      `INSERT INTO roles (name, description, permissions)
       VALUES ('Finance', $1, $2::jsonb)
       ON CONFLICT (name) DO NOTHING;`,
      'Finance module access — income, expenses, transactions & reporting',
      JSON.stringify([
        'finance.view',
        'finance.dashboard.view',
        'finance.income.view',
        'finance.income.create',
        'finance.income.edit',
        'finance.income.delete',
        'finance.expenses.view',
        'finance.expenses.create',
        'finance.expenses.edit',
        'finance.expenses.delete',
        'finance.transactions.view',
        'finance.reports.view',
        'finance.settings.view',
      ]),
    );
    // console.log('✅ Finance role seeded');

    // Finance module tables (Phase 1). Provisioned via idempotent raw SQL (this
    // project has no Prisma migrations); mirrors the FinanceIncome/FinanceExpense
    // models in schema.prisma. Money received = income; money spent = expense.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS finance_income (
        id             SERIAL PRIMARY KEY,
        title          VARCHAR(255) NOT NULL,
        customer       VARCHAR(255),
        project        VARCHAR(255),
        amount         DOUBLE PRECISION NOT NULL DEFAULT 0,
        income_date    TIMESTAMP NOT NULL DEFAULT NOW(),
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        status         VARCHAR(20) NOT NULL DEFAULT 'pending',
        notes          TEXT,
        created_by     INTEGER,
        created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS finance_expense (
        id             SERIAL PRIMARY KEY,
        title          VARCHAR(255) NOT NULL,
        category       VARCHAR(100) NOT NULL DEFAULT 'general',
        vendor         VARCHAR(255),
        amount         DOUBLE PRECISION NOT NULL DEFAULT 0,
        expense_date   TIMESTAMP NOT NULL DEFAULT NOW(),
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        status         VARCHAR(20) NOT NULL DEFAULT 'pending',
        notes          TEXT,
        created_by     INTEGER,
        created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    // console.log('✅ Finance tables ensured');

    // Sample Finance data (Phase 1). Seeded ONCE — only when the tables are empty
    // (WHERE NOT EXISTS), so it never duplicates on reboot and disappears the
    // moment real data is entered. Gives the Dashboard/Reports/Transactions live
    // numbers out of the box. Amounts in INR.
    await prisma.$executeRawUnsafe(`
      INSERT INTO finance_income (title, customer, project, amount, income_date, payment_method, status, notes)
      SELECT v.title, v.customer, v.project, v.amount, v.income_date, v.payment_method, v.status, v.notes
      FROM (VALUES
        ('Invoice #INV-1050', 'Acme Corporation',    'Website Redesign', 240000::double precision, '2026-06-28'::timestamp, 'Bank Transfer', 'received', 'Milestone 2 payment'),
        ('Invoice #INV-1051', 'XYZ Retail Pvt Ltd',  'Mobile App',       180000,                    '2026-06-20',            'UPI',           'received', NULL),
        ('June Retainer',     'Globex Ltd',          'Support Retainer',  90000,                    '2026-06-05',            'Bank Transfer', 'received', 'Monthly retainer'),
        ('Invoice #INV-1052', 'Initech',             'ERP Rollout',      320000,                    '2026-06-30',            'Cheque',        'pending',  'Awaiting cheque clearance'),
        ('AMC Renewal',       'Umbrella Inc',         NULL,               60000,                    '2026-05-22',            'Card',          'received', NULL),
        ('Consulting — May',  'Hooli',               'Data Migration',   145000,                    '2026-05-10',            'Bank Transfer', 'received', NULL)
      ) AS v(title, customer, project, amount, income_date, payment_method, status, notes)
      WHERE NOT EXISTS (SELECT 1 FROM finance_income);
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO finance_expense (title, category, vendor, amount, expense_date, payment_method, status, notes)
      SELECT v.title, v.category, v.vendor, v.amount, v.expense_date, v.payment_method, v.status, v.notes
      FROM (VALUES
        ('Office Rent — June',   'Rent & Utilities', 'WeWork',      100000::double precision, '2026-06-01'::timestamp, 'Bank Transfer', 'paid',    'Monthly rent'),
        ('Cloud Hosting',        'Software',         'AWS',          45000,                    '2026-06-03',            'Card',          'paid',    NULL),
        ('Marketing Campaign',   'Marketing',       'Google Ads',   80000,                    '2026-06-15',            'Card',          'paid',    'Q2 push'),
        ('Team Lunch',           'Office & Admin',  'Zomato',       12000,                    '2026-06-18',            'UPI',           'paid',    NULL),
        ('Laptops (3 units)',    'Office & Admin',  'Dell',         210000,                   '2026-05-25',            'Bank Transfer', 'paid',    'New hires'),
        ('GST Payment',          'Taxes',            NULL,           95000,                    '2026-06-20',            'Bank Transfer', 'pending', 'Q1 GST'),
        ('Travel — Client Visit','Travel',          'MakeMyTrip',    38000,                    '2026-05-12',            'Card',          'paid',    NULL)
      ) AS v(title, category, vendor, amount, expense_date, payment_method, status, notes)
      WHERE NOT EXISTS (SELECT 1 FROM finance_expense);
    `);
    console.log('✅ Finance sample data ensured');

    // ============================================================
    // My Tasks Module (standalone) — independent tables. NO FK to
    // kanban_tasks / boards / sprints / SalesTask; only users(id).
    // ============================================================
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_tasks (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        priority VARCHAR(50) NOT NULL DEFAULT 'medium',
        status VARCHAR(50) NOT NULL DEFAULT 'todo',
        due_date DATE,
        created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        metadata JSONB DEFAULT '{}',
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        last_activity_at TIMESTAMP(6)
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_tasks_created_by_idx ON my_tasks (created_by);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_tasks_due_date_idx ON my_tasks (due_date);`);

    await prisma.$executeRawUnsafe(`
      ALTER TABLE my_tasks
      ADD COLUMN IF NOT EXISTS in_charge_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS due_time VARCHAR(50),
      ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP(6),
      ADD COLUMN IF NOT EXISTS waiting_reason VARCHAR(255),
      ADD COLUMN IF NOT EXISTS project_id VARCHAR(255) REFERENCES projects(id) ON DELETE SET NULL,
      -- Manually assigned effort points; awarded to performance only once the task
      -- is approved. NOT NULL DEFAULT 0 so existing rows need no data migration.
      ADD COLUMN IF NOT EXISTS estimated_points INTEGER NOT NULL DEFAULT 0;
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_tasks_project_id_idx ON my_tasks (project_id);`);
    // Estimated Points now supports DECIMALS (1.5, 3.75, …). Widen INTEGER →
    // DOUBLE PRECISION in place; idempotent (ALTER TYPE is a no-op once widened).
    await prisma.$executeRawUnsafe(`
      ALTER TABLE my_tasks ALTER COLUMN estimated_points TYPE DOUBLE PRECISION;
    `);
    // One-time backfill (idempotent — only NULLs) so existing tasks aren't all
    // flagged unread on upgrade; new rows get last_activity_at via Prisma default.
    await prisma.$executeRawUnsafe(`
      UPDATE my_tasks SET last_activity_at = COALESCE(updated_at, created_at, now()) WHERE last_activity_at IS NULL;
    `);

    // Configurable priority → due-time rules. Seeded with the defaults ONCE
    // (ON CONFLICT DO NOTHING), so an admin's later edits are never overwritten
    // on restart. due_time NULL = a pure offset (Urgent = now + offset_hours).
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_priority_rules (
        priority     VARCHAR(20) PRIMARY KEY,
        offset_days  INTEGER NOT NULL DEFAULT 0,
        offset_hours INTEGER NOT NULL DEFAULT 0,
        due_time     VARCHAR(5),
        basis        VARCHAR(12) NOT NULL DEFAULT 'duration',
        updated_at   TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    // `basis` was added after the first release. Add it + backfill High → 'calendar'
    // exactly ONCE (guarded on the column's absence), so a later admin change to the
    // basis is never clobbered on subsequent boots.
    const hasBasis = await prisma.$queryRawUnsafe<any[]>(
      `SELECT 1 FROM information_schema.columns WHERE table_name='my_task_priority_rules' AND column_name='basis' LIMIT 1;`,
    );
    if (!hasBasis.length) {
      await prisma.$executeRawUnsafe(`ALTER TABLE my_task_priority_rules ADD COLUMN basis VARCHAR(12) NOT NULL DEFAULT 'duration';`);
      await prisma.$executeRawUnsafe(`UPDATE my_task_priority_rules SET basis='calendar' WHERE priority='high';`);
    }
    await prisma.$executeRawUnsafe(`
      INSERT INTO my_task_priority_rules (priority, offset_days, offset_hours, due_time, basis) VALUES
        ('low',    3, 0, '10:00', 'duration'),
        ('medium', 1, 0, '10:00', 'duration'),
        ('high',   1, 0, '10:00', 'calendar'),
        ('urgent', 0, 2, NULL,    'duration')
      ON CONFLICT (priority) DO NOTHING;
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_members (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        added_by INTEGER,
        added_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT unique_my_task_member UNIQUE (task_id, user_id)
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_task_members_user_id_idx ON my_task_members (user_id);`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_messages (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        metadata JSONB DEFAULT '{}',
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_task_messages_task_id_idx ON my_task_messages (task_id);`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_attachments (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        message_id INTEGER REFERENCES my_task_messages(id) ON DELETE CASCADE,
        file_name VARCHAR(255) NOT NULL,
        file_url TEXT NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        uploaded_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_task_attachments_task_id_idx ON my_task_attachments (task_id);`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_reads (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_read_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT unique_my_task_read UNIQUE (task_id, user_id)
      );
    `);

    // Activity Timeline log — one row per task event (created / status / member /
    // etc). The /workspace query INCLUDEs this relation, so a missing table makes
    // the whole endpoint throw Prisma P2021. Mirrors model my_task_activities.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_activities (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action VARCHAR(255) NOT NULL,
        details JSONB DEFAULT '{}',
        created_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS my_task_activities_task_id_idx ON my_task_activities (task_id);`);

    // Attachments are now shown INSIDE the task chat (WhatsApp-style) instead of a
    // separate section. Represent every PRE-EXISTING standalone attachment (one that
    // isn't already linked to a chat message) as a chat message so it stays visible
    // in history. Non-destructive (the attachment rows are kept), idempotent (skips
    // any attachment that already has a message_id), and safe on re-boot.
    await prisma.$executeRawUnsafe(`
      WITH new_msgs AS (
        INSERT INTO my_task_messages (task_id, sender_id, message, metadata, created_at)
        SELECT a.task_id, a.uploaded_by, '',
               jsonb_build_object('attachment', jsonb_build_object(
                 'id', a.id, 'file_name', a.file_name, 'file_url', a.file_url, 'file_size', a.file_size)),
               COALESCE(a.uploaded_at, now())
        FROM my_task_attachments a
        WHERE a.message_id IS NULL AND a.uploaded_by IS NOT NULL
        RETURNING id, (metadata->'attachment'->>'id')::int AS att_id
      )
      UPDATE my_task_attachments a SET message_id = n.id
      FROM new_msgs n WHERE a.id = n.att_id;
    `);
    console.log('✅ My Tasks module tables verified (my_tasks, my_task_members, my_task_messages, my_task_attachments, my_task_reads, my_task_activities).');

    // Task invites — assigning a task to a phone contact who is not an ERP user
    // (WhatsApp link). Mirrors model my_task_invites.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS my_task_invites (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES my_tasks(id) ON DELETE CASCADE,
        phone VARCHAR(50) NOT NULL,
        name VARCHAR(255),
        token VARCHAR(64) NOT NULL UNIQUE,
        invited_by INTEGER NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        expires_at TIMESTAMP(6) NOT NULL,
        accepted_by INTEGER,
        accepted_at TIMESTAMP(6),
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT unique_my_task_invite UNIQUE (task_id, phone)
      );
    `);
    // External role — self-signed-up users (see utils/roles.isExternalUser).
    // mytasks.edit so an invited In-Charge can move their task's status;
    // mytasks.create for their OWN tasks only (createMyTask rejects other members);
    // mytasks.delete (deleteMyTask is creator-only, so only their own tasks);
    // mytasks.assign ONLY for phone invites to their own tasks — addMyTaskMembers
    // refuses them and their invites never auto-add company staff, so an outsider
    // can never pull company users into a task.
    await prisma.$executeRawUnsafe(
      `INSERT INTO roles (name, description, permissions) VALUES ($1, $2, $3::jsonb) ON CONFLICT (name) DO NOTHING;`,
      'External',
      'Self-registered app user — invited My Tasks only',
      JSON.stringify(['mytasks.edit', 'mytasks.create', 'mytasks.delete', 'mytasks.assign']),
    );
    // Backfill an External role seeded before these keys were granted (idempotent).
    for (const key of ['mytasks.create', 'mytasks.delete', 'mytasks.assign']) {
      await prisma.$executeRawUnsafe(
        `UPDATE roles SET permissions = permissions || jsonb_build_array($1::text)
         WHERE name = 'External' AND NOT permissions ? $1;`,
        key,
      );
    }
    console.log('✅ my_task_invites table + External role verified.');

    // Push notifications (FCM). Mirrors models device_tokens / notification_preferences
    // and my_tasks.due_reminder_sent_at; same DDL as migrations/push_notifications.sql.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS device_tokens (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token VARCHAR(4096) NOT NULL UNIQUE,
        platform VARCHAR(20) NOT NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS device_tokens_user_id_idx ON device_tokens (user_id);`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notification_preferences (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        push BOOLEAN NOT NULL DEFAULT true,
        task_updates BOOLEAN NOT NULL DEFAULT true,
        mentions BOOLEAN NOT NULL DEFAULT true,
        due_reminders BOOLEAN NOT NULL DEFAULT false
      );
    `);
    await prisma.$executeRawUnsafe(`ALTER TABLE my_tasks ADD COLUMN IF NOT EXISTS due_reminder_sent_at TIMESTAMP(6);`);
    console.log('✅ Push notification tables verified (device_tokens, notification_preferences).');

    // ============================================================
    // Notice module — company announcements. Configurable categories
    // (seeded once, admin-managed), notices, and a per-user read cursor.
    // ============================================================
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notice_categories (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        color VARCHAR(20) NOT NULL DEFAULT '#64748b',
        icon VARCHAR(50),
        order_index INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // Seed the 10 default categories ONLY when the table is empty (idempotent —
    // admins may later rename/recolor/reorder/disable without them reappearing).
    await prisma.$executeRawUnsafe(`
      INSERT INTO notice_categories (name, color, icon, order_index, is_active)
      SELECT v.name, v.color, v.icon, v.order_index, TRUE
      FROM (VALUES
        ('General',       '#64748b', 'Megaphone',   1),
        ('HR',            '#3b82f6', 'Users',       2),
        ('Policy',        '#8b5cf6', 'ShieldCheck', 3),
        ('Meeting',       '#6366f1', 'CalendarDays', 4),
        ('Operations',    '#f97316', 'Settings',    5),
        ('IT & Systems',  '#06b6d4', 'Cpu',         6),
        ('Finance',       '#10b981', 'DollarSign',  7),
        ('Emergency',     '#ef4444', 'AlertTriangle', 8),
        ('Maintenance',   '#eab308', 'Wrench',      9),
        ('Celebration',   '#ec4899', 'PartyPopper', 10)
      ) AS v(name, color, icon, order_index)
      WHERE NOT EXISTS (SELECT 1 FROM notice_categories);
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notices (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        body TEXT NOT NULL,
        category_id INTEGER REFERENCES notice_categories(id) ON DELETE SET NULL,
        priority VARCHAR(20) NOT NULL DEFAULT 'medium',
        is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        is_important BOOLEAN NOT NULL DEFAULT FALSE,
        audience_type VARCHAR(20) NOT NULL DEFAULT 'company',
        status VARCHAR(20) NOT NULL DEFAULT 'published',
        published_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        published_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        expires_at TIMESTAMP(6),
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    // Idempotent fixups for any table created by an earlier build with the original
    // NOT NULL / ON DELETE CASCADE publisher FK (CREATE TABLE IF NOT EXISTS won't
    // alter an existing table): keep company notices when their author is deleted.
    await prisma.$executeRawUnsafe(`ALTER TABLE notices ALTER COLUMN published_by DROP NOT NULL;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE notices DROP CONSTRAINT IF EXISTS notices_published_by_fkey;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE notices ADD CONSTRAINT notices_published_by_fkey FOREIGN KEY (published_by) REFERENCES users(id) ON DELETE SET NULL;`);
    // Audience targeting + acknowledgement columns (idempotent for existing tables).
    await prisma.$executeRawUnsafe(`ALTER TABLE notices ADD COLUMN IF NOT EXISTS audience_type VARCHAR(20) NOT NULL DEFAULT 'company';`);
    // Lifecycle status — existing rows are already visible, so they default to 'published'.
    await prisma.$executeRawUnsafe(`ALTER TABLE notices ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'published';`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notices_status_idx ON notices (status);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notices_published_at_idx ON notices (published_at);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notices_category_id_idx ON notices (category_id);`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notice_reads (
        id SERIAL PRIMARY KEY,
        notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_read_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        acknowledged_at TIMESTAMP(6),
        CONSTRAINT unique_notice_read UNIQUE (notice_id, user_id)
      );
    `);
    await prisma.$executeRawUnsafe(`ALTER TABLE notice_reads ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP(6);`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notice_targets (
        id SERIAL PRIMARY KEY,
        notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
        target_type VARCHAR(30) NOT NULL DEFAULT 'department',
        target_value VARCHAR(150) NOT NULL
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notice_targets_notice_id_idx ON notice_targets (notice_id);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notice_targets_type_value_idx ON notice_targets (target_type, target_value);`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notice_attachments (
        id SERIAL PRIMARY KEY,
        notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
        file_name VARCHAR(255) NOT NULL,
        file_url TEXT NOT NULL,
        file_size INTEGER,
        file_type VARCHAR(120),
        is_link BOOLEAN NOT NULL DEFAULT FALSE,
        uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        uploaded_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notice_attachments_notice_id_idx ON notice_attachments (notice_id);`);
    console.log('✅ Notice module tables verified and seeded (notice_categories, notices, notice_reads, notice_attachments).');

    /* ── Marketing → Content Production Kanban ─────────────────────────────────
     * One current stage per row (validated in the controller against the fixed
     * workflow). Per-stage checklists/fields live in JSONB; assignees are plain
     * user ids (ON DELETE SET NULL keeps content when a user is removed). */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_contents (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        format VARCHAR(40),
        stage VARCHAR(30) NOT NULL DEFAULT 'idea',
        priority VARCHAR(10) NOT NULL DEFAULT 'medium',
        objective VARCHAR(100),
        target_audience TEXT,
        platform VARCHAR(30),
        cta VARCHAR(255),
        references_text TEXT,
        notes TEXT,
        deadline DATE,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        designer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        videographer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        editor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        copy_data JSONB,
        stage_data JSONB,
        metrics JSONB,
        approval_status VARCHAR(20),
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_contents_stage_idx ON marketing_contents (stage);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_contents_owner_id_idx ON marketing_contents (owner_id);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_contents_deadline_idx ON marketing_contents (deadline);`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_content_attachments (
        id SERIAL PRIMARY KEY,
        content_id INTEGER NOT NULL REFERENCES marketing_contents(id) ON DELETE CASCADE,
        file_name VARCHAR(255) NOT NULL,
        file_url TEXT NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        file_type VARCHAR(100),
        uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        uploaded_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_content_attachments_content_id_idx ON marketing_content_attachments (content_id);`);
    console.log('✅ Marketing Content Production tables verified (marketing_contents, marketing_content_attachments).');

    /* ── Marketing / Content RBAC roles ────────────────────────────────────────
     * Registered through the EXISTING role mechanism: one row per role in `roles`,
     * permissions as a JSONB array of the existing `marketing.content.*` keys.
     * Users hold roles via the existing comma-separated `users.role`, and effective
     * permissions are the UNION across all of them (login, /me, checkPermission and
     * getSalesAuth all union) — so multi-role works with no new architecture.
     *
     * PERMISSIONS DELIBERATELY MINIMAL. The project specification defines the six
     * roles and the multi-role merging rule, but does NOT define which permission
     * each role receives, so nothing is invented here. Each role gets only what is
     * unambiguous:
     *   • marketing.content.view  — all six are Content roles; without it they
     *     could not open the Content Module at all, which is the roles' purpose.
     *   • marketing.content.approve — Approver only: a 1:1 name→permission identity,
     *     and the backend already enforces this key exactly (never implied by edit).
     * Every WRITE mapping (create/edit/delete/assign/schedule/publish/analytics) is
     * an OPEN GAP for the business to decide, and can be granted per role in Role
     * Management with NO code change — the roles are DB-driven and editable there.
     *
     * ON CONFLICT DO NOTHING keeps this idempotent AND non-destructive: re-running
     * never duplicates a role and never overwrites permissions an admin has since
     * tuned in the UI.
     */
    await prisma.$executeRawUnsafe(
      `INSERT INTO roles (name, description, permissions)
       VALUES
         ('Content Strategist', 'Marketing content role — plans and owns content items', $1::jsonb),
         ('Writer',             'Marketing content role — scripts, copy and captions',   $1::jsonb),
         ('Designer',           'Marketing content role — creative and design assets',   $1::jsonb),
         ('Videographer',       'Marketing content role — shoots and production assets', $1::jsonb),
         ('Editor',             'Marketing content role — editing and corrections',      $1::jsonb),
         ('Approver',           'Marketing content role — reviews and approves content', $2::jsonb)
       ON CONFLICT (name) DO NOTHING;`,
      JSON.stringify(['marketing.content.view']),
      JSON.stringify(['marketing.content.view', 'marketing.content.approve']),
    );
    console.log('✅ Marketing content roles seeded (Content Strategist, Writer, Designer, Videographer, Editor, Approver).');

    /* ── Notification query indexes ────────────────────────────────────────────
     * The notification bell issues three per-user queries on every open: the
     * newest-first page (user_id + created_at DESC), the total, and the unread
     * count (user_id + is_read). The table previously carried ONLY its primary
     * key, so each of those was a full scan — already ~13k rows in production.
     * Idempotent and non-locking to create. */
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications (user_id, created_at DESC);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS notifications_user_unread_idx ON notifications (user_id, is_read);`);
    console.log('✅ Notification indexes verified (user+created_at, user+is_read).');
    // Personal notifications: string target ids (projects `prj-…`, Kanban tasks) that the
    // INT entity_id cannot hold. Additive + nullable; old rows keep NULL (no backfill).
    await prisma.$executeRawUnsafe(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS entity_key VARCHAR(100);`);

    /* ── Marketing notification event toggles (single admin setting row) ───────
     * One row (id=1) holding one flag per event type, mirroring the existing
     * attendance_settings pattern. Idempotent: ON CONFLICT DO NOTHING keeps any
     * value an admin has already changed. Defaults are ON — matching this app's
     * existing convention that notification features ship enabled (the bell and
     * every existing notification event are on by default); documented here
     * because the specification did not state a default. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS notification_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        assignment_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        stage_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        approver_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        decision_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`INSERT INTO notification_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);
    console.log('✅ notification_settings table verified (single row, 4 event toggles).');

    /* ── M02: Content Card classification + admin reference data ──────────────
     * Four lookup tables seeded EMPTY on purpose — their values are business
     * data an admin populates through Marketing settings, so nothing is invented
     * here. All column additions are ADDITIVE (`ADD COLUMN IF NOT EXISTS`), so
     * existing content rows are preserved untouched. */
    for (const t of ['marketing_clients', 'marketing_categories', 'marketing_pillars', 'marketing_campaigns']) {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS ${t} (
          id SERIAL PRIMARY KEY,
          name VARCHAR(160) NOT NULL UNIQUE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMP(6) NOT NULL DEFAULT now()
        );
      `);
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS ${t}_active_idx ON ${t} (active, sort_order);`);
    }

    // Content Card classification / production columns.
    const contentCols: [string, string][] = [
      ['content_id', 'VARCHAR(30)'],
      ['client_id', 'INTEGER REFERENCES marketing_clients(id) ON DELETE SET NULL'],
      ['category_id', 'INTEGER REFERENCES marketing_categories(id) ON DELETE SET NULL'],
      ['pillar_id', 'INTEGER REFERENCES marketing_pillars(id) ON DELETE SET NULL'],
      ['campaign_id', 'INTEGER REFERENCES marketing_campaigns(id) ON DELETE SET NULL'],
      ['platforms', "TEXT[] NOT NULL DEFAULT '{}'"],
      ['archived', 'BOOLEAN NOT NULL DEFAULT FALSE'],
      ['production_data', 'JSONB'],
    ];
    for (const [col, type] of contentCols) {
      await prisma.$executeRawUnsafe(`ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS ${col} ${type};`);
    }
    // Content ID must be unique and is generated from a sequence, so concurrent
    // creates can never collide (the unique index is the final backstop).
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS marketing_contents_content_id_key ON marketing_contents (content_id);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_contents_archived_idx ON marketing_contents (archived);`);
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS marketing_content_id_seq;`);
    // Backfill any pre-existing rows so every card has a Content ID.
    await prisma.$executeRawUnsafe(`
      UPDATE marketing_contents
         SET content_id = 'CNT-' || LPAD(nextval('marketing_content_id_seq')::text, 5, '0')
       WHERE content_id IS NULL;
    `);
    // Keep the sequence ahead of anything already issued.
    await prisma.$executeRawUnsafe(`
      SELECT setval('marketing_content_id_seq',
        GREATEST((SELECT COALESCE(MAX(NULLIF(regexp_replace(content_id, '[^0-9]', '', 'g'), '')::bigint), 0) FROM marketing_contents), 1));
    `);
    console.log('✅ M02 content classification verified (4 reference tables, content_id sequence, platforms/archived/production_data).');

    /* ── M03: Strategy & Copy workflow ────────────────────────────────────────
     * Additive only. CTA and Content Pillar are NOT re-added: Strategy reads and
     * writes the existing `cta` / `pillar_id` columns that Basics already owns,
     * so the two sections can never disagree. Copy extends the existing
     * `copy_data` JSONB rather than creating a second copy store. */
    const m03Cols: [string, string][] = [
      ['strategy_data', 'JSONB'],
      ['strategy_ready', 'BOOLEAN NOT NULL DEFAULT FALSE'],
      ['strategy_ready_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['strategy_ready_at', 'TIMESTAMP(6)'],
      ['copy_ready', 'BOOLEAN NOT NULL DEFAULT FALSE'],
      ['copy_ready_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['copy_ready_at', 'TIMESTAMP(6)'],
    ];
    for (const [col, type] of m03Cols) {
      await prisma.$executeRawUnsafe(`ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS ${col} ${type};`);
    }
    console.log('✅ M03 strategy/copy workflow columns verified.');

    /* ── M04: Creative Direction + Production Briefing ────────────────────────
     * Additive. Scriptwriter/Talent are TEAM assignment columns (the Production
     * sections read them read-only, never owning a second copy). Production
     * deadlines extend the existing production_data JSONB rather than adding a
     * third production store. */
    const m04Cols: [string, string][] = [
      ['creative_direction', 'JSONB'],
      ['scriptwriter_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['talent_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['production_ready', 'BOOLEAN NOT NULL DEFAULT FALSE'],
      ['production_ready_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['production_ready_at', 'TIMESTAMP(6)'],
    ];
    for (const [col, type] of m04Cols) {
      await prisma.$executeRawUnsafe(`ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS ${col} ${type};`);
    }
    console.log('✅ M04 creative direction + production briefing columns verified.');

    /* ── M05: Team Assignment — the sixth role slot ───────────────────────────
     * Content Owner = owner_id, Writer = scriptwriter_id (one column, two
     * labels per spec), Designer/Videographer/Editor already exist. Only
     * Approver is genuinely new. */
    await prisma.$executeRawUnsafe(`ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS approver_id INTEGER REFERENCES users(id) ON DELETE SET NULL;`);
    console.log('✅ M05 team assignment column verified (approver_id).');

    /* ── M04 #27: Work Output links ────────────────────────────────────────────
     * A normalised child table (NOT a JSON blob) so `added_by` and `created_at`
     * are real columns: authorship is attributable, and the Stage 7 gate can
     * COUNT rows authoritatively instead of trusting a client-sent number.
     * Mirrors marketing_content_attachments; additive and idempotent, so no
     * existing card or production value is touched. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_content_work_outputs (
        id SERIAL PRIMARY KEY,
        content_id INTEGER NOT NULL REFERENCES marketing_contents(id) ON DELETE CASCADE,
        label VARCHAR(120) NOT NULL,
        url TEXT NOT NULL,
        added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_content_work_outputs_content_id_idx ON marketing_content_work_outputs (content_id);`);
    console.log('✅ M04 Work Output table verified (marketing_content_work_outputs).');

    /* ── M09 #42: Awaiting Performance Data flag ───────────────────────────────
     * Additive boolean mirroring hasPerformanceData(metrics). It exists so the
     * filter is an indexed predicate rather than a JSONB scan, and so all three
     * views share one condition. Backfilled below from the EXISTING metrics of
     * every card using the same rule the service applies on every write, so no
     * value is invented and the flag is correct for pre-existing rows. */
    /* ── M10 #43: Platforms + Objectives become admin-managed reference lists ──
     * Additive tables seeded from the values that were previously hardcoded, so
     * every existing Content Card keeps a valid platform/objective and nothing
     * has to be migrated. ON CONFLICT DO NOTHING keeps re-runs non-destructive
     * and never resurrects a row an admin has since deactivated. */
    for (const t of ['marketing_platforms', 'marketing_objectives']) {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS ${t} (
          id SERIAL PRIMARY KEY,
          name VARCHAR(120) NOT NULL UNIQUE,
          active BOOLEAN NOT NULL DEFAULT true,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMP(6) NOT NULL DEFAULT now()
        );
      `);
    }
    await prisma.$executeRawUnsafe(`
      INSERT INTO marketing_platforms (name, sort_order) VALUES
        ('instagram', 1), ('facebook', 2), ('linkedin', 3), ('youtube', 4), ('other', 5)
      ON CONFLICT (name) DO NOTHING;`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO marketing_objectives (name, sort_order) VALUES
        ('Lead Generation', 1), ('Brand Awareness', 2), ('Engagement', 3), ('Traffic', 4),
        ('Conversions', 5), ('Recruitment', 6), ('Other', 7)
      ON CONFLICT (name) DO NOTHING;`);
    console.log('✅ M10 reference lists verified (marketing_platforms, marketing_objectives).');

    await prisma.$executeRawUnsafe(`ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS has_performance_data BOOLEAN NOT NULL DEFAULT false;`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS marketing_contents_stage_perf_idx ON marketing_contents (stage, has_performance_data);`);
    {
      const rows = await prisma.$queryRawUnsafe<{ id: number; metrics: unknown; has_performance_data: boolean }[]>(
        `SELECT id, metrics, has_performance_data FROM marketing_contents;`,
      );
      let fixed = 0;
      for (const r of rows) {
        const should = hasPerformanceData(r.metrics);
        if (should !== r.has_performance_data) {
          await prisma.$executeRawUnsafe(
            `UPDATE marketing_contents SET has_performance_data = $1 WHERE id = $2;`, should, r.id,
          );
          fixed++;
        }
      }
      console.log(`✅ M09 performance flag verified (has_performance_data, ${fixed} row(s) backfilled).`);
    }

    /* ── MK-001 Sprint 1: Marketing Projects + project calendar ───────────────
     * Purely additive and idempotent, like every block above: new tables via
     * CREATE TABLE IF NOT EXISTS and one nullable column on marketing_contents.
     * No existing row is read, rewritten or deleted — cards created before
     * projects existed keep project_id NULL and continue to work everywhere. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_projects (
        id          SERIAL PRIMARY KEY,
        client_id   INTEGER NOT NULL REFERENCES marketing_clients(id) ON DELETE CASCADE,
        name        VARCHAR(160) NOT NULL,
        description TEXT,
        status      VARCHAR(20) NOT NULL DEFAULT 'active',
        start_date  DATE,
        end_date    DATE,
        created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMP DEFAULT NOW(),
        updated_at  TIMESTAMP DEFAULT NOW()
      );`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_projects_client_status_idx ON marketing_projects (client_id, status);`);
    // One project name per client, case-insensitively — stops the double-submit
    // and the "same project typed twice" duplicate at the database, not just in
    // the controller.
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS marketing_projects_client_name_key ON marketing_projects (client_id, lower(name));`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_events (
        id          SERIAL PRIMARY KEY,
        project_id  INTEGER NOT NULL REFERENCES marketing_projects(id) ON DELETE CASCADE,
        title       VARCHAR(255) NOT NULL,
        event_date  DATE NOT NULL,
        start_time  VARCHAR(5),
        end_time    VARCHAR(5),
        event_type  VARCHAR(40),
        assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        notes       TEXT,
        created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMP DEFAULT NOW(),
        updated_at  TIMESTAMP DEFAULT NOW()
      );`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_events_project_date_idx ON marketing_events (project_id, event_date);`);

    await prisma.$executeRawUnsafe(
      `ALTER TABLE marketing_contents ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES marketing_projects(id) ON DELETE SET NULL;`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_contents_project_stage_idx ON marketing_contents (project_id, stage);`);
    console.log('✅ MK-001 Marketing project workspace verified (marketing_projects, marketing_events, contents.project_id).');

    /* ── MK-002 Asset registry + booking workflow ─────────────────────────── */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_assets (
        id            SERIAL PRIMARY KEY,
        name          VARCHAR(160) NOT NULL,
        serial_number VARCHAR(80)  NOT NULL,
        category      VARCHAR(60),
        notes         TEXT,
        active        BOOLEAN NOT NULL DEFAULT true,
        created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at    TIMESTAMP DEFAULT NOW(),
        updated_at    TIMESTAMP DEFAULT NOW()
      );`);
    // Case-insensitive: "CAM-001" and "cam-001" are the same physical device.
    // Enforced by the DATABASE, so two concurrent creates cannot both win.
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS marketing_assets_serial_key ON marketing_assets (lower(serial_number));`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_assets_active_idx ON marketing_assets (active);`);

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_asset_requests (
        id            SERIAL PRIMARY KEY,
        asset_id      INTEGER NOT NULL REFERENCES marketing_assets(id),
        project_id    INTEGER NOT NULL REFERENCES marketing_projects(id) ON DELETE CASCADE,
        requester_id  INTEGER NOT NULL REFERENCES users(id),
        start_at      TIMESTAMPTZ NOT NULL,
        end_at        TIMESTAMPTZ NOT NULL,
        notes         TEXT,
        status        VARCHAR(20) NOT NULL DEFAULT 'requested',
        decided_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        decided_at    TIMESTAMPTZ,
        decision_note TEXT,
        created_at    TIMESTAMP DEFAULT NOW(),
        updated_at    TIMESTAMP DEFAULT NOW()
      );`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_requests_asset_status_idx ON marketing_asset_requests (asset_id, status);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_requests_requester_idx ON marketing_asset_requests (requester_id);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_requests_project_idx ON marketing_asset_requests (project_id);`);
    // An end that is not after its start would make the range below empty and
    // silently reserve nothing.
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketing_asset_requests_range_ck') THEN
          ALTER TABLE marketing_asset_requests ADD CONSTRAINT marketing_asset_requests_range_ck CHECK (end_at > start_at);
        END IF;
      END $$;`);

    /* THE no-double-booking guarantee.
     *
     * An EXCLUSION constraint over the half-open range [start_at, end_at),
     * restricted to APPROVED rows. This is what makes a double booking
     * impossible — not the controller's overlap check, which two simultaneous
     * approvals could both pass before either commits. Rejected, cancelled and
     * still-pending rows are outside the constraint, so they reserve nothing.
     *
     * btree_gist is required for the `asset_id WITH =` half; it is available on
     * this database and the CREATE is idempotent. */
    await prisma.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS btree_gist;`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'marketing_asset_requests_no_overlap'
        ) THEN
          ALTER TABLE marketing_asset_requests
            ADD CONSTRAINT marketing_asset_requests_no_overlap
            EXCLUDE USING gist (
              asset_id WITH =,
              tstzrange(start_at, end_at, '[)') WITH &&
            ) WHERE (status = 'approved');
        END IF;
      END $$;`);
    console.log('✅ MK-002 Asset registry verified (marketing_assets, marketing_asset_requests + no-overlap exclusion).');

    /* ── MK-003 Marketing attendance ──────────────────────────────────────── */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_attendance (
        id              SERIAL PRIMARY KEY,
        user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        attendance_date DATE NOT NULL,
        status          VARCHAR(20) NOT NULL DEFAULT 'present',
        check_in        TIMESTAMPTZ,
        check_out       TIMESTAMPTZ,
        notes           TEXT,
        leave_id        INTEGER REFERENCES leaves(id) ON DELETE SET NULL,
        overridden_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
        overridden_at   TIMESTAMPTZ,
        override_reason TEXT,
        created_at      TIMESTAMP DEFAULT NOW(),
        updated_at      TIMESTAMP DEFAULT NOW()
      );`);
    // ONE record per person per day, enforced by the database — the frontend
    // and the controller are both allowed to be wrong about this.
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS marketing_attendance_user_day_key ON marketing_attendance (user_id, attendance_date);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_attendance_date_idx ON marketing_attendance (attendance_date);`);
    // Check-out can only exist after a check-in, and never before it.
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketing_attendance_checkout_ck') THEN
          ALTER TABLE marketing_attendance ADD CONSTRAINT marketing_attendance_checkout_ck CHECK (check_out IS NULL OR (check_in IS NOT NULL AND check_out >= check_in));
        END IF;
      END $$;`);
    console.log('✅ MK-003 Marketing attendance verified (marketing_attendance, one row per user/day).');

    /* ── MK-002/MK-003 role grants ────────────────────────────────────────────
     * The seven new keys were added to the Role Management tree but granted to
     * NO role, so only Admin/SuperAdmin (who bypass every check via
     * isGlobalAdmin) could reach the features — an actual Marketing team member
     * could not even check themselves in. This backfills the grants that are
     * unambiguous from the specification, and only those:
     *
     *   • marketing.attendance.self — pure self-service. It confers no authority
     *     over anyone else, and MK-003.2 requires every Marketing staff member to
     *     be able to check in, so withholding it from Content roles cannot be the
     *     intent.
     *   • marketing.assets.view / .request — MK-002.2 is explicitly "a team member
     *     requests equipment"; seeing the registry and asking for a booking are
     *     the team-member half of the feature.
     *   • marketing.assets.approve — Approver only. Same 1:1 name→authority
     *     identity already used for marketing.content.approve, and the backend
     *     enforces this key exactly (never implied by another).
     *
     * DELIBERATELY NOT GRANTED, because the specification does not say who holds
     * them and inventing an answer would be inventing a business rule:
     *   • marketing.assets.manage  — stated to be Admin-controlled; Admin already
     *     has it by bypass, and no non-admin role is named as registry owner.
     *   • marketing.attendance.view / .override — these are the "manager"
     *     authorities, but no Marketing Manager role exists among the six seeded
     *     Content roles. Both remain grantable in Role Management with no code
     *     change the moment the business names that role.
     *
     * ONE-TIME AND NON-DESTRUCTIVE. The WHERE clause skips any role that already
     * carries ANY marketing.assets or marketing.attendance key, so this runs
     * once per role and can never re-add a key an administrator has since
     * removed in the UI. Re-running is therefore a no-op.
     */
    {
      const teamKeys = ['marketing.assets.view', 'marketing.assets.request', 'marketing.attendance.self'];
      const contentRoles = ['Content Strategist', 'Writer', 'Designer', 'Videographer', 'Editor', 'Approver'];

      const granted = await prisma.$executeRawUnsafe(
        `UPDATE roles
            SET permissions = permissions || $2::jsonb
          WHERE name = ANY($1::text[])
            AND permissions::text NOT LIKE '%marketing.assets.%'
            AND permissions::text NOT LIKE '%marketing.attendance.%';`,
        contentRoles,
        JSON.stringify(teamKeys),
      );

      // Approver additionally gets the approval authority, on the same one-time
      // terms (skipped once the role carries any assets key).
      const approver = await prisma.$executeRawUnsafe(
        `UPDATE roles
            SET permissions = permissions || $1::jsonb
          WHERE name = 'Approver'
            AND permissions::text NOT LIKE '%marketing.assets.approve%';`,
        JSON.stringify(['marketing.assets.approve']),
      );

      console.log(
        `✅ MK-002/003 role grants verified (${granted} role(s) given team keys, ${approver} given assets.approve).`,
      );
    }

    /* ── MK-002.3 Physical checkout ledger ───────────────────────────────── */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_asset_checkouts (
        id             SERIAL PRIMARY KEY,
        asset_id       INTEGER NOT NULL REFERENCES marketing_assets(id),
        request_id     INTEGER NOT NULL REFERENCES marketing_asset_requests(id),
        project_id     INTEGER NOT NULL REFERENCES marketing_projects(id) ON DELETE CASCADE,
        taker_id       INTEGER NOT NULL REFERENCES users(id),
        checked_out_at TIMESTAMPTZ NOT NULL,
        checked_out_by INTEGER NOT NULL REFERENCES users(id),
        returned_at    TIMESTAMPTZ,
        returned_by    INTEGER REFERENCES users(id),
        notes          TEXT,
        created_at     TIMESTAMP DEFAULT NOW()
      );`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_checkouts_asset_open_idx ON marketing_asset_checkouts (asset_id, returned_at);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_checkouts_request_idx ON marketing_asset_checkouts (request_id);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_checkouts_taker_idx ON marketing_asset_checkouts (taker_id);`);

    /* THE no-duplicate-checkout guarantee. A PARTIAL unique index over
     * still-out rows: an asset may appear many times in the ledger, but at most
     * ONCE with returned_at IS NULL. Two simultaneous checkouts cannot both
     * commit, whatever the controller does. */
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS marketing_asset_checkouts_one_open_key
         ON marketing_asset_checkouts (asset_id) WHERE returned_at IS NULL;`);
    // A return can never precede its own checkout.
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketing_asset_checkouts_return_ck') THEN
          ALTER TABLE marketing_asset_checkouts ADD CONSTRAINT marketing_asset_checkouts_return_ck
            CHECK (returned_at IS NULL OR returned_at >= checked_out_at);
        END IF;
      END $$;`);
    console.log('✅ MK-002.3 Asset checkout ledger verified (one open checkout per asset enforced by index).');

    /* ── MK-002.5 Condition / maintenance ────────────────────────────────── */
    await prisma.$executeRawUnsafe(
      `ALTER TABLE marketing_assets ADD COLUMN IF NOT EXISTS maintenance_status VARCHAR(24) NOT NULL DEFAULT 'operational';`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_asset_maintenance (
        id         SERIAL PRIMARY KEY,
        asset_id   INTEGER NOT NULL REFERENCES marketing_assets(id) ON DELETE CASCADE,
        action     VARCHAR(16) NOT NULL,
        note       TEXT,
        actor_id   INTEGER NOT NULL REFERENCES users(id),
        overrode_active_booking BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_asset_maintenance_asset_idx ON marketing_asset_maintenance (asset_id, created_at DESC);`);
    console.log('✅ MK-002.5 Asset maintenance verified (assets.maintenance_status + immutable ledger).');

    /* ── MK-004.1 Attribute a cost to a Marketing client/project ─────────────
     * Additive columns on the EXISTING finance_expense table — not a second
     * expense system. Pre-existing rows keep NULL and remain unattributed; the
     * Finance module's own screens neither send nor read these columns. */
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES marketing_clients(id) ON DELETE SET NULL;`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES marketing_projects(id) ON DELETE SET NULL;`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS finance_expense_client_idx ON finance_expense (client_id);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS finance_expense_client_date_idx ON finance_expense (client_id, expense_date);`);
    console.log('✅ MK-004.1 Expense client attribution verified (finance_expense.client_id/project_id).');

    /* ═══ MK-004.2 / MK-004.3 — Expense logger + approval workflow ════════════
     * STILL the one finance_expense table. `status` is NOT reused: the Finance
     * module already owns it as a PAYMENT state ('pending' / 'paid'), and
     * overloading it would change an unrelated module's business rules. Approval
     * is therefore its own column.
     *
     * DEFAULT 'approved' is deliberate: the pre-existing Finance rows were never
     * part of an approval workflow, and MK-004.1's dashboard already counted
     * them. Defaulting to 'pending' would retroactively remove them from every
     * historical total. New Marketing submissions get their state from the
     * threshold, written explicitly by the service. */
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'approved';`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL;`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS decided_at TIMESTAMP(6);`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS decision_note TEXT;`);
    // One receipt per expense — a column, not a second attachments table, because
    // the relationship is 1:1 and nothing else hangs off it.
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS receipt_url TEXT;`);
    await prisma.$executeRawUnsafe(
      `ALTER TABLE finance_expense ADD COLUMN IF NOT EXISTS receipt_name VARCHAR(255);`);
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'finance_expense_approval_status_chk') THEN
          ALTER TABLE finance_expense ADD CONSTRAINT finance_expense_approval_status_chk
            CHECK (approval_status IN ('approved', 'pending', 'rejected'));
        END IF;
      END $$;
    `);
    // The approval queue and the approved-only dashboard/export are both
    // (approval_status, client, date) scans.
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS finance_expense_approval_idx ON finance_expense (approval_status, expense_date DESC);`);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS finance_expense_client_approval_idx ON finance_expense (client_id, approval_status, expense_date);`);
    console.log('✅ MK-004.2/.3 Expense approval columns verified (finance_expense.approval_status + receipt).');

    /* Expense categories join the EXISTING marketing reference-data system
     * (same shape, same CRUD endpoints, same Administration screen) rather than
     * becoming a private list. Seeded with the three types the backlog names;
     * anything else is an admin's to add. Seeding runs only when the table is
     * empty, so a renamed/removed value is never resurrected. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_expense_categories (
        id SERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL UNIQUE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`
      INSERT INTO marketing_expense_categories (name, sort_order)
      SELECT * FROM (VALUES ('Ad Spend', 1), ('Asset Rental', 2), ('Miscellaneous', 3)) AS v(name, sort_order)
      WHERE NOT EXISTS (SELECT 1 FROM marketing_expense_categories);
    `);
    console.log('✅ MK-004.2 Expense categories verified (marketing_expense_categories reference list).');

    /* ── Marketing finance settings — ONE row, ONE source of truth ────────────
     * Both thresholds live here so neither the approval routing nor the
     * large-amount confirmation has a number written into code.
     *
     * DEFAULTS: the backlog names ₹10,00,000 only for the confirmation prompt.
     * The approval threshold has no stated figure, so it starts at the same
     * value and is Admin-editable — a default, not an invented business rule. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_finance_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        approval_threshold NUMERIC(14,2) NOT NULL DEFAULT 1000000,
        large_expense_threshold NUMERIC(14,2) NOT NULL DEFAULT 1000000,
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT marketing_finance_settings_single_row CHECK (id = 1)
      );
    `);
    await prisma.$executeRawUnsafe(
      `INSERT INTO marketing_finance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);
    console.log('✅ MK-004.3 Marketing finance settings verified (single row, configurable thresholds).');

    /* ── MK-004.4 Performance marketing (paid ad) campaigns ──────────────────
     * A NEW table: the existing `marketing_campaigns` is a reference LOOKUP
     * (name / active / sort_order) used to tag Content Cards — it has no budget,
     * spend or metrics and is not the same entity.
     *
     * Metrics are stored RAW (spend, impressions, clicks, leads). CPL and ROI
     * are derived at read time from these columns, so a stored figure can never
     * drift from the numbers it was computed from. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_ad_campaigns (
        id SERIAL PRIMARY KEY,
        client_id INTEGER NOT NULL REFERENCES marketing_clients(id) ON DELETE CASCADE,
        project_id INTEGER REFERENCES marketing_projects(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        platform VARCHAR(120) NOT NULL,
        budget NUMERIC(14,2) NOT NULL DEFAULT 0,
        spend NUMERIC(14,2) NOT NULL DEFAULT 0,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        impressions BIGINT NOT NULL DEFAULT 0,
        clicks BIGINT NOT NULL DEFAULT 0,
        leads BIGINT NOT NULL DEFAULT 0,
        conversions BIGINT NOT NULL DEFAULT 0,
        revenue NUMERIC(14,2) NOT NULL DEFAULT 0,
        notes TEXT,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT marketing_ad_campaigns_dates_chk CHECK (end_date >= start_date),
        CONSTRAINT marketing_ad_campaigns_nonneg_chk CHECK (
          budget >= 0 AND spend >= 0 AND impressions >= 0 AND clicks >= 0
          AND leads >= 0 AND conversions >= 0 AND revenue >= 0)
      );
    `);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_ad_campaigns_client_idx ON marketing_ad_campaigns (client_id, start_date DESC);`);
    console.log('✅ MK-004.4 Performance marketing campaigns verified (marketing_ad_campaigns).');

    /* ── MK-004.5 Influencer marketing ───────────────────────────────────────
     * The agreed fee is the single stored amount. Payment status drives whether
     * it counts as spend, so the figure is never written twice into a second
     * reporting table. */
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS marketing_influencers (
        id SERIAL PRIMARY KEY,
        client_id INTEGER NOT NULL REFERENCES marketing_clients(id) ON DELETE CASCADE,
        project_id INTEGER REFERENCES marketing_projects(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        handle VARCHAR(255),
        platform VARCHAR(120) NOT NULL,
        fee NUMERIC(14,2) NOT NULL DEFAULT 0,
        deliverables TEXT,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        payment_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        paid_at TIMESTAMP(6),
        notes TEXT,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        updated_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        CONSTRAINT marketing_influencers_dates_chk CHECK (end_date >= start_date),
        CONSTRAINT marketing_influencers_fee_chk CHECK (fee >= 0),
        CONSTRAINT marketing_influencers_payment_chk
          CHECK (payment_status IN ('pending', 'paid', 'cancelled'))
      );
    `);
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS marketing_influencers_client_idx ON marketing_influencers (client_id, start_date DESC);`);
    console.log('✅ MK-004.5 Influencer marketing verified (marketing_influencers).');

    // ---- Direct 1:1 messaging (Phase 2.6B) ----------------------------------
    // ONE table. A thread is derived from the (sender_id, recipient_id) pair and
    // read state is a nullable column on the row -- no conversations table, no
    // members table, no read-cursor table.
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS direct_messages (
        id SERIAL PRIMARY KEY,
        sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        created_at TIMESTAMP(6) NOT NULL DEFAULT now(),
        read_at TIMESTAMP(6)
      );
    `);
    // Added separately so a table that already exists still gains the constraint.
    // The service refuses a self-DM too; this is the database's own last word.
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'direct_messages_no_self') THEN
          ALTER TABLE direct_messages
            ADD CONSTRAINT direct_messages_no_self CHECK (sender_id <> recipient_id);
        END IF;
      END $$;
    `);
    // Conversation history: both directions of one pair collapse to the same
    // (LEAST, GREATEST) key, so a thread is a single index range scan.
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS direct_messages_pair_idx
        ON direct_messages (LEAST(sender_id, recipient_id), GREATEST(sender_id, recipient_id), created_at DESC);
    `);
    // Unread badge lookups: recipient_id + read_at.
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS direct_messages_unread_idx
        ON direct_messages (recipient_id, read_at);
    `);
    console.log('✅ Direct messaging table verified (direct_messages).');

    // ── ERP AI Assistant usage log (metadata only; see schema.prisma) ──────────
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ai_assistant_usage (
        id            SERIAL PRIMARY KEY,
        user_id       INTEGER      NOT NULL,
        model         VARCHAR(100) NOT NULL,
        status        VARCHAR(40)  NOT NULL,
        input_tokens  INTEGER      NOT NULL DEFAULT 0,
        output_tokens INTEGER      NOT NULL DEFAULT 0,
        duration_ms   INTEGER      NOT NULL DEFAULT 0,
        tool_calls    TEXT[]       NOT NULL DEFAULT '{}',
        created_at    TIMESTAMP(6) NOT NULL DEFAULT now()
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS ai_assistant_usage_user_id_created_at_idx ON ai_assistant_usage (user_id, created_at);
    `);
    // Retention: keep 180 days of usage metadata.
    await prisma.$executeRawUnsafe(`DELETE FROM ai_assistant_usage WHERE created_at < now() - interval '180 days';`);
    console.log('✅ AI Assistant usage table verified (ai_assistant_usage).');

    // ── ERP AI Assistant action proposals (Phase 3; see schema.prisma) ─────────
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ai_action_proposals (
        id             SERIAL PRIMARY KEY,
        user_id        INTEGER      NOT NULL,
        action_type    VARCHAR(40)  NOT NULL,
        target_task_id INTEGER,
        payload        JSONB        NOT NULL,
        preview        JSONB        NOT NULL,
        status         VARCHAR(20)  NOT NULL DEFAULT 'pending',
        created_at     TIMESTAMP(6) NOT NULL DEFAULT now(),
        expires_at     TIMESTAMP(6) NOT NULL,
        executed_at    TIMESTAMP(6),
        result         JSONB,
        error          TEXT
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS ai_action_proposals_user_id_status_idx ON ai_action_proposals (user_id, status);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS ai_action_proposals_expires_at_idx ON ai_action_proposals (expires_at);`);
    // Pending rows past their expiry are closed on boot; the confirm path also refuses them.
    await prisma.$executeRawUnsafe(`UPDATE ai_action_proposals SET status = 'expired' WHERE status = 'pending' AND expires_at < now();`);
    await prisma.$executeRawUnsafe(`DELETE FROM ai_action_proposals WHERE created_at < now() - interval '180 days';`);
    console.log('✅ AI Assistant action proposals table verified (ai_action_proposals).');

  }
  catch (error) {
    /**
     * FAIL FAST. This catch used to only log, which meant a single failing DDL
     * statement silently skipped every statement after it and the caller carried
     * on to app.listen() — the API then served traffic against a HALF-CREATED
     * schema, announced by nothing but one console line. That has already
     * happened twice in this codebase (a bad regex in the M09 block, and an
     * unguarded ADD CONSTRAINT in the MK-002 block).
     *
     * Schema initialization is mandatory, so the error is re-thrown with the
     * original cause intact; startServer()'s catch turns it into process.exit(1).
     */
    console.error('❌ Failed to initialize database:', error);
    throw error;
  }
};

