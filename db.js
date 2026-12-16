// ============================================================
// Database & Authentication Layer
// Uses SQLite (Local Dev) with optional Supabase PostgreSQL REST Store
// ============================================================
const crypto = require('crypto');
const path = require('path');

function isUsingSupabase() {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ============================================================
// VALIDATION & SANITIZATION HELPERS
// ============================================================

function normalizePhoneNumber(rawPhone) {
  if (!rawPhone || typeof rawPhone !== 'string') return null;
  const clean = rawPhone.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const digits = clean.replace(/\D/g, '');

  let normalized = null;
  if (digits.length === 10) {
    normalized = digits;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    normalized = digits.slice(1);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    normalized = digits.slice(2);
  }

  if (normalized) {
    if (/^(\d)\1{9}$/.test(normalized)) return null;
    if (['1234567890', '0123456789', '9876543210'].includes(normalized) && normalized === '1234567890') {
      return null;
    }
    return normalized;
  }
  return null;
}

function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const clean = email.replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase();
  if (clean.length < 5 || clean.length > 254) return false;

  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  if (!emailRegex.test(clean)) return false;

  const [local, domain] = clean.split('@');
  if (!local || local.length > 64) return false;
  if (!domain || !domain.includes('.')) return false;

  const domainParts = domain.split('.');
  if (domainParts.some(part => part.length === 0 || part.length > 63)) return false;
  const tld = domainParts[domainParts.length - 1];
  if (!/^[a-zA-Z]{2,24}$/.test(tld)) return false;

  return true;
}

function assessSecurityRisk(identifier, password = '') {
  const str = `${identifier} ${password}`;
  let riskScore = 0;
  let reasons = [];

  if (/(--|;|\/\*|\*\/|UNION\s+SELECT|DROP\s+TABLE|OR\s+1=1|'\s*OR\s*')/i.test(str)) {
    riskScore += 80;
    reasons.push('SQL injection attempt');
  }
  if (/(<script|javascript:|onerror=|onload=)/i.test(str)) {
    riskScore += 70;
    reasons.push('XSS payload detected');
  }
  if ((identifier && identifier.length > 150) || (password && password.length > 128)) {
    riskScore += 50;
    reasons.push('Oversized payload');
  }

  return {
    isSuspicious: riskScore >= 50,
    riskScore,
    riskReason: reasons.length > 0 ? reasons.join(', ') : 'Normal'
  };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) {
    return password === stored;
  }
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const verifyHash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(verifyHash, 'hex'));
}

function parseJsonField(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch (e) { return fallback; }
  }
  return fallback;
}

function sanitizeUser(user) {
  if (!user) return null;
  const copy = { ...user };
  delete copy.password_hash;
  copy.stats = parseJsonField(copy.stats, {});
  copy.skills = parseJsonField(copy.skills, []);
  copy.preferences = parseJsonField(copy.preferences, {});
  if (copy.phone === null) copy.phone = '';
  return copy;
}

// ============================================================
// SQLITE STORE (LOCAL DEV / FALLBACK)
// ============================================================

function createSqliteStore() {
  const DB_PATH = path.join(__dirname, 'database.sqlite');

  let sqliteDb;
  try {
    const { DatabaseSync } = require('node:sqlite');
    try {
      sqliteDb = new DatabaseSync(DB_PATH);
    } catch (fsErr) {
      console.warn('[DB] Could not open SQLite at ' + DB_PATH + ', using :memory::', fsErr.message);
      sqliteDb = new DatabaseSync(':memory:');
    }
  } catch (err) {
    throw new Error('node:sqlite is unavailable and Supabase is not configured: ' + err.message);
  }

  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL COLLATE NOCASE,
      phone TEXT,
      password_hash TEXT NOT NULL,
      avatar TEXT,
      title TEXT,
      bio TEXT,
      role TEXT DEFAULT 'user',
      join_date TEXT,
      stats TEXT,
      skills TEXT,
      preferences TEXT,
      login_count INTEGER DEFAULT 0,
      last_login_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS otps (
      phone TEXT PRIMARY KEY,
      otp TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_history (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      identifier TEXT NOT NULL COLLATE NOCASE,
      login_method TEXT NOT NULL,
      status TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      risk_score INTEGER DEFAULT 0,
      risk_reason TEXT,
      timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS failed_logins (
      identifier TEXT PRIMARY KEY COLLATE NOCASE,
      attempts INTEGER DEFAULT 1,
      first_failed_at INTEGER NOT NULL,
      last_failed_at INTEGER NOT NULL,
      locked_until INTEGER DEFAULT 0
    );
  `);

  const extraCols = [
    'login_count INTEGER DEFAULT 0', 'last_login_at TEXT', 'location TEXT',
    'linkedin TEXT', 'github TEXT', 'portfolio TEXT', 'experience_level TEXT',
    'years_exp TEXT', 'current_company TEXT', 'education TEXT',
    'certifications TEXT', 'target_role TEXT'
  ];
  for (const col of extraCols) {
    try { sqliteDb.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch (e) {}
  }

  return {
    async findUserByEmail(email) {
      return sqliteDb.prepare('SELECT * FROM users WHERE email = ?').get(email) || null;
    },
    async findUserById(id) {
      return sqliteDb.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
    },
    async findUserByPhone(phone) {
      return sqliteDb.prepare('SELECT * FROM users WHERE phone = ?').get(phone) || null;
    },
    async insertUser(u) {
      sqliteDb.prepare(`
        INSERT INTO users (id, name, email, phone, password_hash, avatar, title, bio, role, join_date, stats, skills, preferences, login_count, last_login_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        u.id, u.name, u.email, u.phone || '', u.password_hash, u.avatar, u.title, u.bio,
        u.role, u.join_date, JSON.stringify(u.stats || {}), JSON.stringify(u.skills || []),
        JSON.stringify(u.preferences || {}), u.login_count || 1, u.last_login_at, u.created_at, u.updated_at
      );
    },
    async updateUserByEmail(email, fields) {
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        if (k === 'stats' || k === 'skills' || k === 'preferences') {
          vals.push(typeof v === 'string' ? v : JSON.stringify(v));
        } else {
          vals.push(v === null ? '' : v);
        }
      }
      vals.push(email);
      sqliteDb.prepare(`UPDATE users SET ${sets.join(', ')} WHERE email = ?`).run(...vals);
    },
    async incrementLoginSuccess(userId, now) {
      sqliteDb.prepare('UPDATE users SET login_count = COALESCE(login_count, 0) + 1, last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, userId);
    },
    async getOtp(key) {
      return sqliteDb.prepare('SELECT * FROM otps WHERE phone = ?').get(key) || null;
    },
    async upsertOtp(key, otp, expiresAt) {
      sqliteDb.prepare('INSERT OR REPLACE INTO otps (phone, otp, expires_at) VALUES (?, ?, ?)').run(key, otp, expiresAt);
    },
    async deleteOtp(key) {
      sqliteDb.prepare('DELETE FROM otps WHERE phone = ?').run(key);
    },
    async getFailedLogin(identifier) {
      return sqliteDb.prepare('SELECT * FROM failed_logins WHERE identifier = ?').get(identifier) || null;
    },
    async upsertFailedLogin(rec) {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO failed_logins (identifier, attempts, first_failed_at, last_failed_at, locked_until)
        VALUES (?, ?, ?, ?, ?)
      `).run(rec.identifier, rec.attempts, rec.first_failed_at, rec.last_failed_at, rec.locked_until);
    },
    async deleteFailedLogin(identifier) {
      sqliteDb.prepare('DELETE FROM failed_logins WHERE identifier = ?').run(identifier);
    },
    async insertLoginHistory(ev) {
      sqliteDb.prepare(`
        INSERT INTO login_history (id, user_id, identifier, login_method, status, ip_address, user_agent, risk_score, risk_reason, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ev.id, ev.user_id, ev.identifier, ev.login_method, ev.status, ev.ip_address, ev.user_agent, ev.risk_score, ev.risk_reason, ev.timestamp);
    },
    async listLoginHistory(identifier, limit) {
      if (identifier) {
        return sqliteDb.prepare('SELECT * FROM login_history WHERE identifier = ? ORDER BY timestamp DESC LIMIT ?').all(identifier, limit);
      }
      return sqliteDb.prepare('SELECT * FROM login_history ORDER BY timestamp DESC LIMIT ?').all(limit);
    },
    async getAuthStats() {
      const u = sqliteDb.prepare('SELECT COUNT(*) as c FROM users').get();
      const ok = sqliteDb.prepare("SELECT COUNT(*) as c FROM login_history WHERE status = 'success'").get();
      const fail = sqliteDb.prepare("SELECT COUNT(*) as c FROM login_history WHERE status != 'success'").get();
      return { uniqueUsers: u ? u.c : 0, totalLogins: ok ? ok.c : 0, failedAttempts: fail ? fail.c : 0 };
    }
  };
}

// ============================================================
// SUPABASE POSTGRES REST STORE (OPTIONAL CLOUD DB)
// ============================================================

function createSupabaseStore() {
  const baseUrl = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  async function sbFetch(relPath, options = {}) {
    const res = await fetch(`${baseUrl}/rest/v1/${relPath}`, {
      method: options.method || 'GET',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = text; }

    if (!res.ok) {
      const errMsg = (json && (json.message || json.hint || json.details)) || text || `HTTP ${res.status}`;
      const err = new Error(`Supabase REST error (${res.status}): ${errMsg}`);
      err.code = json && json.code;
      err.status = res.status;
      throw err;
    }
    return { data: json, headers: res.headers };
  }

  async function sbCount(relPath) {
    const res = await fetch(`${baseUrl}/rest/v1/${relPath}`, {
      method: 'HEAD',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer: 'count=exact'
      }
    });
    const range = res.headers.get('content-range') || '';
    const total = parseInt(range.split('/')[1], 10);
    return Number.isFinite(total) ? total : 0;
  }

  return {
    async findUserByEmail(email) {
      const { data } = await sbFetch(`users?email=eq.${encodeURIComponent(email)}&limit=1`);
      return Array.isArray(data) && data[0] ? data[0] : null;
    },
    async findUserById(id) {
      const { data } = await sbFetch(`users?id=eq.${encodeURIComponent(id)}&limit=1`);
      return Array.isArray(data) && data[0] ? data[0] : null;
    },
    async findUserByPhone(phone) {
      const { data } = await sbFetch(`users?phone=eq.${encodeURIComponent(phone)}&limit=1`);
      return Array.isArray(data) && data[0] ? data[0] : null;
    },
    async insertUser(u) {
      const payload = {
        ...u,
        phone: u.phone ? u.phone : null,
        stats: parseJsonField(u.stats, {}),
        skills: parseJsonField(u.skills, []),
        preferences: parseJsonField(u.preferences, {})
      };
      await sbFetch('users', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: payload
      });
    },
    async updateUserByEmail(email, fields) {
      const payload = { ...fields };
      if ('phone' in payload) payload.phone = payload.phone ? payload.phone : null;
      if ('stats' in payload) payload.stats = parseJsonField(payload.stats, {});
      if ('skills' in payload) payload.skills = parseJsonField(payload.skills, []);
      if ('preferences' in payload) payload.preferences = parseJsonField(payload.preferences, {});
      await sbFetch(`users?email=eq.${encodeURIComponent(email)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: payload
      });
    },
    async incrementLoginSuccess(userId, now) {
      const row = await this.findUserById(userId);
      const nextCount = ((row && row.login_count) || 0) + 1;
      await sbFetch(`users?id=eq.${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: { login_count: nextCount, last_login_at: now, updated_at: now }
      });
    },
    async getOtp(key) {
      const { data } = await sbFetch(`otps?phone=eq.${encodeURIComponent(key)}&limit=1`);
      return Array.isArray(data) && data[0] ? data[0] : null;
    },
    async upsertOtp(key, otp, expiresAt) {
      await sbFetch('otps?on_conflict=phone', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: { phone: key, otp, expires_at: expiresAt }
      });
    },
    async deleteOtp(key) {
      await sbFetch(`otps?phone=eq.${encodeURIComponent(key)}`, { method: 'DELETE' });
    },
    async getFailedLogin(identifier) {
      const { data } = await sbFetch(`failed_logins?identifier=eq.${encodeURIComponent(identifier)}&limit=1`);
      return Array.isArray(data) && data[0] ? data[0] : null;
    },
    async upsertFailedLogin(rec) {
      await sbFetch('failed_logins?on_conflict=identifier', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: rec
      });
    },
    async deleteFailedLogin(identifier) {
      await sbFetch(`failed_logins?identifier=eq.${encodeURIComponent(identifier)}`, { method: 'DELETE' });
    },
    async insertLoginHistory(ev) {
      await sbFetch('login_history', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: ev
      });
    },
    async listLoginHistory(identifier, limit) {
      const filter = identifier ? `identifier=eq.${encodeURIComponent(identifier)}&` : '';
      const { data } = await sbFetch(`login_history?${filter}order=timestamp.desc&limit=${limit}`);
      return Array.isArray(data) ? data : [];
    },
    async getAuthStats() {
      const [uniqueUsers, totalLogins, failedAttempts] = await Promise.all([
        sbCount('users?select=id'),
        sbCount('login_history?status=eq.success&select=id'),
        sbCount('login_history?status=neq.success&select=id')
      ]);
      return { uniqueUsers, totalLogins, failedAttempts };
    }
  };
}

let activeStore = null;
function getStore() {
  if (!activeStore) {
    activeStore = isUsingSupabase() ? createSupabaseStore() : createSqliteStore();
  }
  return activeStore;
}

let seedPromise = null;
async function ensureSeeded() {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    try {
      const store = getStore();
      const existing = await store.findUserByEmail('harsh@example.com');
      if (!existing) {
        const now = new Date().toISOString();
        await store.insertUser({
          id: 'u1',
          name: 'Harsh Vardhan Singh',
          email: 'harsh@example.com',
          phone: '9876543210',
          password_hash: hashPassword('demo1234'),
          avatar: 'HV',
          title: 'Senior Software Engineer',
          bio: 'Full-stack developer passionate about building scalable web applications and AI systems. Practicing system design and behavioral interviews.',
          role: 'user',
          join_date: '2024-01-15',
          stats: {
            interviewsCompleted: 14,
            avgScore: 78,
            hoursPracticed: '8.5h',
            streakDays: 5,
            topRole: 'Software Engineer',
            topDifficulty: 'Intermediate'
          },
          skills: [
            { name: 'JavaScript', score: 85 },
            { name: 'React', score: 80 },
            { name: 'Node.js', score: 75 },
            { name: 'System Design', score: 70 },
            { name: 'Data Structures', score: 68 },
            { name: 'SQL', score: 82 }
          ],
          preferences: {
            defaultRole: 'Software Engineer',
            defaultDifficulty: 'Intermediate',
            cameraDefault: true,
            micDefault: true,
            emailAlerts: true,
            weeklyReport: false,
            darkMode: false
          },
          login_count: 5,
          last_login_at: now,
          created_at: now,
          updated_at: now
        });
      }
    } catch (e) {
      // Ignore duplicate seed conflicts on cold starts; allow retry if table wasn't ready
      if (e && e.code !== '23505') {
        console.warn('[DB] Demo seed notice:', e.message);
      }
    }
  })();
  return seedPromise;
}

// ============================================================
// LOGIN HISTORY & RATE LIMIT AUDIT
// ============================================================

async function checkRateLimit(identifier) {
  if (!identifier) return { allowed: true };
  const cleanId = identifier.trim().toLowerCase();
  const row = await getStore().getFailedLogin(cleanId);
  if (!row) return { allowed: true };

  const now = Date.now();
  if (row.locked_until && row.locked_until > now) {
    const remainingSec = Math.ceil((row.locked_until - now) / 1000);
    return {
      allowed: false,
      error: `Too many failed attempts. Account temporarily locked for security. Please try again in ${remainingSec} seconds.`
    };
  }
  return { allowed: true };
}

async function recordFailedAttempt(identifier) {
  if (!identifier) return;
  const cleanId = identifier.trim().toLowerCase();
  const now = Date.now();
  const store = getStore();
  const row = await store.getFailedLogin(cleanId);

  if (!row) {
    await store.upsertFailedLogin({
      identifier: cleanId,
      attempts: 1,
      first_failed_at: now,
      last_failed_at: now,
      locked_until: 0
    });
  } else if (now - row.first_failed_at > 5 * 60 * 1000) {
    await store.upsertFailedLogin({
      identifier: cleanId,
      attempts: 1,
      first_failed_at: now,
      last_failed_at: now,
      locked_until: 0
    });
  } else {
    const newAttempts = (row.attempts || 0) + 1;
    const lockedUntil = newAttempts >= 5 ? now + (2 * 60 * 1000) : 0;
    await store.upsertFailedLogin({
      identifier: cleanId,
      attempts: newAttempts,
      first_failed_at: row.first_failed_at,
      last_failed_at: now,
      locked_until: lockedUntil
    });
  }
}

async function logLoginEvent({ userId, identifier, method, status, ip = '127.0.0.1', userAgent = 'Unknown', riskScore = 0, riskReason = 'Normal' }) {
  try {
    const store = getStore();
    const id = 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const now = new Date().toISOString();
    const cleanId = (identifier || 'unknown').trim().toLowerCase();

    await store.insertLoginHistory({
      id,
      user_id: userId || null,
      identifier: cleanId,
      login_method: method,
      status,
      ip_address: ip,
      user_agent: userAgent,
      risk_score: riskScore,
      risk_reason: riskReason,
      timestamp: now
    });

    if (status === 'success' && userId) {
      await store.incrementLoginSuccess(userId, now);
      await store.deleteFailedLogin(cleanId);
    } else if (status !== 'success') {
      await recordFailedAttempt(cleanId);
    }
  } catch (err) {
    console.error('Error logging login event:', err);
  }
}

// ============================================================
// USER LOOKUP & CORE AUTHENTICATION FUNCTIONS
// ============================================================

async function getUserByEmail(email) {
  if (!email) return null;
  await ensureSeeded();
  const row = await getStore().findUserByEmail(email.trim().toLowerCase());
  return row ? sanitizeUser(row) : null;
}

async function getUserById(id) {
  if (!id) return null;
  await ensureSeeded();
  const row = await getStore().findUserById(id);
  return row ? sanitizeUser(row) : null;
}

async function getUserByPhone(phone) {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) return null;
  await ensureSeeded();
  const row = await getStore().findUserByPhone(normalized);
  return row ? sanitizeUser(row) : null;
}

async function createUser({ name, email, phone, password }, context = {}) {
  await ensureSeeded();
  const ip = context.ip || '127.0.0.1';
  const userAgent = context.userAgent || 'Unknown';
  const store = getStore();

  if (!name || !name.trim()) return { success: false, error: 'Full name is required.' };
  if (!email || !email.trim()) return { success: false, error: 'Email address is required.' };
  if (!isValidEmail(email)) {
    return { success: false, error: 'Please enter a valid email address (e.g. name@example.com).' };
  }
  if (!phone || !phone.trim()) return { success: false, error: '10-digit phone number is required.' };
  const cleanPhone = normalizePhoneNumber(phone);
  if (!cleanPhone) {
    return { success: false, error: 'Please enter a valid 10-digit mobile number (e.g. 9876543210).' };
  }
  if (!password || password.trim().length < 4) {
    return { success: false, error: 'Password must be at least 4 characters long.' };
  }

  const security = assessSecurityRisk(`${name} ${email} ${phone}`, password);
  if (security.isSuspicious) {
    await logLoginEvent({
      userId: null,
      identifier: email.trim().toLowerCase(),
      method: 'register',
      status: 'rejected_security_risk',
      ip,
      userAgent,
      riskScore: security.riskScore,
      riskReason: security.riskReason
    });
    return { success: false, error: 'Registration rejected due to invalid or malformed character sequence.' };
  }

  const cleanEmail = email.trim().toLowerCase();
  const existingEmail = await store.findUserByEmail(cleanEmail);
  if (existingEmail) {
    return { success: false, error: 'An account with this email already exists. Please sign in.' };
  }

  const existingPhone = await store.findUserByPhone(cleanPhone);
  if (existingPhone) {
    return { success: false, error: 'An account with this 10-digit phone number already exists.' };
  }

  const id = 'u' + Date.now();
  const avatar = name.trim().split(/\s+/).map(n => n[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const joinDate = new Date().toISOString().split('T')[0];
  const now = new Date().toISOString();
  const passwordHash = hashPassword(password.trim());

  await store.insertUser({
    id,
    name: name.trim(),
    email: cleanEmail,
    phone: cleanPhone,
    password_hash: passwordHash,
    avatar,
    title: 'Software Engineer',
    bio: '',
    role: 'user',
    join_date: joinDate,
    stats: {
      interviewsCompleted: 0,
      avgScore: 0,
      hoursPracticed: '0h',
      streakDays: 1,
      topRole: 'Software Engineer',
      topDifficulty: 'Beginner'
    },
    skills: [],
    preferences: {
      defaultRole: 'Software Engineer',
      defaultDifficulty: 'Beginner',
      cameraDefault: true,
      micDefault: true,
      emailAlerts: true,
      weeklyReport: false,
      darkMode: false
    },
    login_count: 1,
    last_login_at: now,
    created_at: now,
    updated_at: now
  });

  await logLoginEvent({
    userId: id,
    identifier: cleanEmail,
    method: 'register',
    status: 'success',
    ip,
    userAgent,
    riskScore: 0,
    riskReason: 'Account created'
  });

  const newUser = await getUserByEmail(cleanEmail);
  return { success: true, user: newUser };
}

async function verifyLogin(email, password, context = {}) {
  await ensureSeeded();
  const ip = context.ip || '127.0.0.1';
  const userAgent = context.userAgent || 'Unknown';
  const store = getStore();

  if (!email || !email.trim()) return { success: false, error: 'Please enter your email address.' };
  if (!password || !password.trim()) return { success: false, error: 'Please enter your password.' };

  const cleanEmail = email.trim().toLowerCase();

  const rateLimit = await checkRateLimit(cleanEmail);
  if (!rateLimit.allowed) {
    await logLoginEvent({
      userId: null,
      identifier: cleanEmail,
      method: 'password',
      status: 'blocked_rate_limit',
      ip,
      userAgent,
      riskScore: 75,
      riskReason: 'Account locked due to consecutive failed attempts'
    });
    return { success: false, error: rateLimit.error };
  }

  const security = assessSecurityRisk(cleanEmail, password);
  if (security.isSuspicious) {
    await logLoginEvent({
      userId: null,
      identifier: cleanEmail,
      method: 'password',
      status: 'rejected_security_risk',
      ip,
      userAgent,
      riskScore: security.riskScore,
      riskReason: security.riskReason
    });
    return { success: false, error: 'Invalid or malformed characters detected in login request.' };
  }

  if (!isValidEmail(cleanEmail)) {
    await logLoginEvent({
      userId: null,
      identifier: cleanEmail,
      method: 'password',
      status: 'failed_invalid_email',
      ip,
      userAgent,
      riskScore: 30,
      riskReason: 'Malformed email format'
    });
    return { success: false, error: 'Please enter a valid email address (e.g. name@example.com).' };
  }

  const row = await store.findUserByEmail(cleanEmail);
  if (!row) {
    await logLoginEvent({
      userId: null,
      identifier: cleanEmail,
      method: 'password',
      status: 'failed_user_not_found',
      ip,
      userAgent,
      riskScore: 20,
      riskReason: 'User not found'
    });
    return { success: false, error: 'Account not found with this email. Please check your email or register.' };
  }

  const isValid = verifyPassword(password.trim(), row.password_hash);
  if (!isValid) {
    await logLoginEvent({
      userId: row.id,
      identifier: cleanEmail,
      method: 'password',
      status: 'failed_incorrect_password',
      ip,
      userAgent,
      riskScore: 35,
      riskReason: 'Incorrect password supplied'
    });
    return { success: false, error: 'Incorrect password. Please try again.' };
  }

  await logLoginEvent({
    userId: row.id,
    identifier: cleanEmail,
    method: 'password',
    status: 'success',
    ip,
    userAgent,
    riskScore: 0,
    riskReason: 'Normal password authentication'
  });

  return { success: true, user: sanitizeUser(row) };
}

async function updateUserPassword(email, newPassword, currentPassword = null, resetOtp = null) {
  await ensureSeeded();
  if (!email || !email.trim()) return { success: false, error: 'Email is required.' };
  if (!newPassword || newPassword.trim().length < 4) {
    return { success: false, error: 'Password must be at least 4 characters.' };
  }

  const store = getStore();
  const cleanEmail = email.trim().toLowerCase();
  const row = await store.findUserByEmail(cleanEmail);
  if (!row) return { success: false, error: 'Account not found.' };

  if (resetOtp) {
    const otpKey = `email:${cleanEmail}`;
    const otpRow = await store.getOtp(otpKey);
    if (!otpRow || Date.now() > otpRow.expires_at || otpRow.otp !== String(resetOtp).trim()) {
      return { success: false, error: 'Invalid or expired password reset OTP.' };
    }
    await store.deleteOtp(otpKey);
  } else if (currentPassword !== null && currentPassword !== undefined && currentPassword !== '') {
    const isValid = verifyPassword(currentPassword, row.password_hash);
    if (!isValid) {
      return { success: false, error: 'Current password is incorrect.' };
    }
  } else {
    return { success: false, error: 'Current password or valid reset OTP is required.' };
  }

  const newHash = hashPassword(newPassword.trim());
  const now = new Date().toISOString();
  await store.updateUserByEmail(cleanEmail, { password_hash: newHash, updated_at: now });

  return { success: true };
}

async function saveEmailResetOTP(email) {
  await ensureSeeded();
  if (!email || !isValidEmail(email)) return { success: false, error: 'Valid email is required.' };
  const cleanEmail = email.trim().toLowerCase();
  const row = await getStore().findUserByEmail(cleanEmail);
  if (!row) return { success: false, error: 'Account not found with this email.' };

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  await getStore().upsertOtp(`email:${cleanEmail}`, otp, expiresAt);
  return { success: true, otp, user: sanitizeUser(row) };
}

async function updateUserProfile(user) {
  await ensureSeeded();
  if (!user || !user.email) return { success: false, error: 'User email is required.' };
  const store = getStore();
  const cleanEmail = user.email.trim().toLowerCase();
  const existing = await store.findUserByEmail(cleanEmail);
  if (!existing) return { success: false, error: 'User not found in database.' };

  let phone = existing.phone;
  if (user.phone !== undefined && user.phone !== null && user.phone !== '') {
    const normPhone = normalizePhoneNumber(user.phone);
    if (normPhone) phone = normPhone;
  }

  const updates = {
    name: user.name || existing.name,
    phone: phone || null,
    title: user.title !== undefined ? user.title : existing.title,
    bio: user.bio !== undefined ? user.bio : existing.bio,
    avatar: user.avatar || existing.avatar,
    stats: user.stats !== undefined ? user.stats : existing.stats,
    skills: user.skills !== undefined ? user.skills : existing.skills,
    preferences: user.preferences !== undefined ? user.preferences : existing.preferences,
    location: user.location !== undefined ? user.location : (existing.location || ''),
    linkedin: user.linkedin !== undefined ? user.linkedin : (existing.linkedin || ''),
    github: user.github !== undefined ? user.github : (existing.github || ''),
    portfolio: user.portfolio !== undefined ? user.portfolio : (existing.portfolio || ''),
    experience_level: user.experience_level !== undefined ? user.experience_level : (existing.experience_level || ''),
    years_exp: user.years_exp !== undefined ? user.years_exp : (existing.years_exp || ''),
    current_company: user.current_company !== undefined ? user.current_company : (existing.current_company || ''),
    education: user.education !== undefined ? (typeof user.education === 'object' ? JSON.stringify(user.education) : user.education) : (existing.education || ''),
    certifications: user.certifications !== undefined ? (typeof user.certifications === 'object' ? JSON.stringify(user.certifications) : user.certifications) : (existing.certifications || ''),
    target_role: user.target_role !== undefined ? user.target_role : (existing.target_role || ''),
    updated_at: new Date().toISOString()
  };

  await store.updateUserByEmail(cleanEmail, updates);
  const updated = await getUserByEmail(cleanEmail);
  return { success: true, user: updated };
}

async function saveOTP(phone) {
  await ensureSeeded();
  const cleanPhone = normalizePhoneNumber(phone);
  if (!cleanPhone) {
    return { success: false, error: 'Please enter a valid 10-digit phone number (e.g., 9876543210).' };
  }
  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  await getStore().upsertOtp(cleanPhone, otp, expiresAt);
  return { success: true, otp, phone: cleanPhone };
}

async function loginOrCreatePhoneUser(cleanPhone, context = {}) {
  await ensureSeeded();
  const ip = context.ip || '127.0.0.1';
  const userAgent = context.userAgent || 'Unknown';
  const store = getStore();

  let user = await store.findUserByPhone(cleanPhone);
  if (!user) {
    const id = 'u' + Date.now();
    const name = 'User ' + cleanPhone.slice(-4);
    const email = cleanPhone + '@phone.user';
    const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));
    const joinDate = new Date().toISOString().split('T')[0];
    const now = new Date().toISOString();

    await store.insertUser({
      id,
      name,
      email,
      phone: cleanPhone,
      password_hash: dummyHash,
      avatar: 'U',
      title: 'New Member',
      bio: '',
      role: 'user',
      join_date: joinDate,
      stats: {},
      skills: [],
      preferences: {},
      login_count: 1,
      last_login_at: now,
      created_at: now,
      updated_at: now
    });
    user = await store.findUserByPhone(cleanPhone);
  }

  await logLoginEvent({
    userId: user.id,
    identifier: cleanPhone,
    method: 'phone_otp',
    status: 'success',
    ip,
    userAgent,
    riskScore: 0,
    riskReason: 'OTP verified'
  });

  return { success: true, user: sanitizeUser(user) };
}

async function verifyOTP(phone, enteredOtp, context = {}) {
  await ensureSeeded();
  const ip = context.ip || '127.0.0.1';
  const userAgent = context.userAgent || 'Unknown';
  const store = getStore();

  const cleanPhone = normalizePhoneNumber(phone);
  if (!cleanPhone) {
    return { success: false, error: 'Please enter a valid 10-digit phone number.' };
  }
  if (!enteredOtp || !enteredOtp.trim()) {
    return { success: false, error: 'Please enter the 6-digit OTP code.' };
  }

  const row = await store.getOtp(cleanPhone);
  if (!row) {
    await logLoginEvent({
      userId: null,
      identifier: cleanPhone,
      method: 'phone_otp',
      status: 'failed_no_otp_requested',
      ip,
      userAgent,
      riskScore: 25,
      riskReason: 'No OTP requested for phone'
    });
    return { success: false, error: 'No OTP requested for this phone number. Please request a new code.' };
  }

  if (Date.now() > Number(row.expires_at)) {
    await store.deleteOtp(cleanPhone);
    await logLoginEvent({
      userId: null,
      identifier: cleanPhone,
      method: 'phone_otp',
      status: 'failed_otp_expired',
      ip,
      userAgent,
      riskScore: 10,
      riskReason: 'OTP expired'
    });
    return { success: false, error: 'OTP has expired. Please request a new code.' };
  }

  if (row.otp !== enteredOtp.trim()) {
    await logLoginEvent({
      userId: null,
      identifier: cleanPhone,
      method: 'phone_otp',
      status: 'failed_incorrect_otp',
      ip,
      userAgent,
      riskScore: 30,
      riskReason: 'Incorrect OTP'
    });
    return { success: false, error: 'Invalid OTP code. Please check and try again.' };
  }

  await store.deleteOtp(cleanPhone);
  return loginOrCreatePhoneUser(cleanPhone, context);
}

async function googleLogin(emailOrProfile, context = {}) {
  await ensureSeeded();
  const ip = context.ip || '127.0.0.1';
  const userAgent = context.userAgent || 'Unknown';
  const store = getStore();

  const profile = typeof emailOrProfile === 'object' && emailOrProfile !== null
    ? emailOrProfile
    : { email: emailOrProfile };

  const email = profile.email;
  if (!email || !email.trim()) return { success: false, error: 'Email is required.' };
  const cleanEmail = email.trim().toLowerCase();

  if (!isValidEmail(cleanEmail)) {
    return { success: false, error: 'Please enter a valid Google email address.' };
  }

  let user = await store.findUserByEmail(cleanEmail);
  if (!user) {
    const fallbackName = cleanEmail.split('@')[0];
    const displayName = (profile.name && profile.name.trim()) || (fallbackName.charAt(0).toUpperCase() + fallbackName.slice(1));
    const avatar = displayName.split(/\s+/).map(n => n[0]).join('').slice(0, 2).toUpperCase() || 'G';
    const id = 'u' + Date.now();
    const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));
    const joinDate = new Date().toISOString().split('T')[0];
    const now = new Date().toISOString();

    await store.insertUser({
      id,
      name: displayName,
      email: cleanEmail,
      phone: null,
      password_hash: dummyHash,
      avatar,
      title: 'Software Engineer',
      bio: '',
      role: 'user',
      join_date: joinDate,
      stats: {
        interviewsCompleted: 0,
        avgScore: 0,
        hoursPracticed: '0h',
        streakDays: 1,
        topRole: 'Software Engineer',
        topDifficulty: 'Beginner'
      },
      skills: [],
      preferences: {
        defaultRole: 'Software Engineer',
        defaultDifficulty: 'Beginner',
        cameraDefault: true,
        micDefault: true,
        emailAlerts: true,
        weeklyReport: false,
        darkMode: false
      },
      login_count: 1,
      last_login_at: now,
      created_at: now,
      updated_at: now
    });
    user = await store.findUserByEmail(cleanEmail);
  }

  await logLoginEvent({
    userId: user.id,
    identifier: cleanEmail,
    method: 'google',
    status: 'success',
    ip,
    userAgent,
    riskScore: 0,
    riskReason: profile.verified ? 'Google OAuth verified' : 'Google login'
  });

  return { success: true, user: sanitizeUser(user) };
}

async function getLoginAudit(identifier = null, limit = 20) {
  const clean = identifier ? identifier.trim().toLowerCase() : null;
  return getStore().listLoginHistory(clean, limit);
}

async function getSystemAuthStats() {
  return getStore().getAuthStats();
}

module.exports = {
  isUsingSupabase,
  isValidEmail,
  normalizePhoneNumber,
  assessSecurityRisk,
  hashPassword,
  verifyPassword,
  sanitizeUser,
  getUserByEmail,
  getUserById,
  getUserByPhone,
  createUser,
  verifyLogin,
  updateUserPassword,
  saveEmailResetOTP,
  updateUserProfile,
  saveOTP,
  verifyOTP,
  loginOrCreatePhoneUser,
  googleLogin,
  logLoginEvent,
  getLoginAudit,
  getSystemAuthStats
};

/*
 * Summary: db.js implements the user profile, OTP, and login-audit persistence layer for the backend server.
 * It provides email/phone validation, risk scoring, scrypt password hashing, and rate-limit lockout helpers backed
 * by a storage adapter supporting local SQLite (via node:sqlite) and an optional Supabase PostgREST store.
 */
