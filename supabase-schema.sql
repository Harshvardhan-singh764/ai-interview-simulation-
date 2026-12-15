-- ============================================================
-- agnes.ai — Supabase PostgreSQL Schema
-- Run this entire script once in Supabase Dashboard -> SQL Editor
-- ============================================================

CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  phone TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  avatar TEXT DEFAULT 'U',
  title TEXT DEFAULT 'Software Engineer',
  bio TEXT DEFAULT '',
  role TEXT DEFAULT 'user',
  join_date TEXT,
  stats JSONB DEFAULT '{}'::jsonb,
  skills JSONB DEFAULT '[]'::jsonb,
  preferences JSONB DEFAULT '{}'::jsonb,
  login_count INTEGER DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT,
  updated_at TEXT,
  location TEXT DEFAULT '',
  linkedin TEXT DEFAULT '',
  github TEXT DEFAULT '',
  portfolio TEXT DEFAULT '',
  experience_level TEXT DEFAULT '',
  years_exp TEXT DEFAULT '',
  current_company TEXT DEFAULT '',
  education TEXT DEFAULT '',
  certifications TEXT DEFAULT '',
  target_role TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_users_email ON public.users (email);
CREATE INDEX IF NOT EXISTS idx_users_phone ON public.users (phone);

CREATE TABLE IF NOT EXISTS public.otps (
  phone TEXT PRIMARY KEY,
  otp TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.login_history (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  identifier TEXT NOT NULL,
  login_method TEXT NOT NULL,
  status TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  risk_score INTEGER DEFAULT 0,
  risk_reason TEXT,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_history_identifier ON public.login_history (identifier);
CREATE INDEX IF NOT EXISTS idx_login_history_timestamp ON public.login_history (timestamp DESC);

CREATE TABLE IF NOT EXISTS public.failed_logins (
  identifier TEXT PRIMARY KEY,
  attempts INTEGER DEFAULT 1,
  first_failed_at BIGINT NOT NULL,
  last_failed_at BIGINT NOT NULL,
  locked_until BIGINT DEFAULT 0
);

-- Enable Row Level Security (server accesses via SUPABASE_SERVICE_ROLE_KEY only)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.otps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.failed_logins ENABLE ROW LEVEL SECURITY;
