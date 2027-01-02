// VARIO PAY API — D1-backed prototype worker
// Deploy only after confirming the D1 binding named DB points to vario-pay-db.
// This prototype does not process money, issue cards, or connect to MonCash/USDT.
// No paid Cloudflare products or R2 storage are required.

const SESSION_DAYS = 7;
const PBKDF2_ITERATIONS = 100000;
const PASSWORD_MIN_LENGTH = 10;
const encoder = new TextEncoder();

const ALLOWED_METHODS = "GET, POST, OPTIONS";
const ALLOWED_HEADERS = "Content-Type, Authorization";

// Accept the production Pages hostname and Cloudflare Pages preview subdomains.
// Add a custom production hostname here only after it is confirmed.
function isAllowedOrigin(origin) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    return url.hostname === "vario-pay.khabylame752.workers.dev" ||
      url.hostname === "vario-pay.pages.dev" ||
      url.hostname.endsWith(".vario-pay.pages.dev");
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": ALLOWED_METHODS,
    "Access-Control-Allow-Headers": ALLOWED_HEADERS,
    "Access-Control-Max-Age": "86400"
  };
  if (isAllowedOrigin(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin)
    }
  });
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  return toBase64(randomBytes(32)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt: encoder.encode(salt),
    iterations: PBKDF2_ITERATIONS
  }, key, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function verifyPassword(password, salt, expectedHash) {
  const actual = await hashPassword(password, salt);
  const a = encoder.encode(actual);
  const b = encoder.encode(expectedHash);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function readJson(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 12000) throw new Error("Request is too large.");
  return await request.json();
}

async function getSessionUser(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  if (token.length < 40 || token.length > 200) return null;
  let tokenHash = await sha256Hex(token);
  let row = await env.DB.prepare(
    "SELECT users.id AS id, users.full_name AS full_name, users.email AS email, sessions.expires_at AS expires_at " +
    "FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? LIMIT 1"
  ).bind(tokenHash).first();
  // Preserve sessions issued by the older live Worker during the API upgrade.
  if (!row) {
    tokenHash = await hashPassword(token, "vario-pay-session-v1");
    row = await env.DB.prepare(
      "SELECT users.id AS id, users.full_name AS full_name, users.email AS email, sessions.expires_at AS expires_at " +
      "FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? LIMIT 1"
    ).bind(tokenHash).first();
  }
  if (!row) return null;
  const expiry = Date.parse(row.expires_at);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return { id: row.id, full_name: row.full_name, email: row.email };
}

async function issueSession(env, userId) {
  const token = toBase64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), userId, tokenHash, expiresAt, new Date().toISOString()).run();
  return token;
}

async function ensureDefaultWallet(env, userId) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO wallets (id, user_id, currency, balance) VALUES (?, ?, 'USD', 0)"
  ).bind(crypto.randomUUID(), userId).run();
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = request.headers.get("Origin") || "";

  if (request.method === "OPTIONS") {
    if (origin && !isAllowedOrigin(origin)) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (!path.startsWith("/api/")) return json({ success: false, error: "Not found." }, 404, origin);
  if (origin && !isAllowedOrigin(origin)) return json({ success: false, error: "Origin not allowed." }, 403, origin);
  if (!env.DB) return json({ success: false, error: "Database binding DB is not configured." }, 503, origin);

  if (path === "/api/health" && request.method === "GET") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({ success: true, database: "Connected", mode: "prototype" }, 200, origin);
    } catch {
      return json({ success: false, database: "Unavailable" }, 503, origin);
    }
  }

  if (path === "/api/register" && request.method === "POST") {
    let body;
    try { body = await readJson(request); } catch {
      return json({ success: false, error: "Invalid request." }, 400, origin);
    }
    const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (fullName.length < 2 || fullName.length > 80) return json({ success: false, error: "Enter a name between 2 and 80 characters." }, 400, origin);
    if (!validEmail(email)) return json({ success: false, error: "Enter a valid email address." }, 400, origin);
    if (password.length < PASSWORD_MIN_LENGTH || password.length > 128) return json({ success: false, error: "Password must be between 10 and 128 characters." }, 400, origin);

    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ? LIMIT 1").bind(email).first();
    if (existing) return json({ success: false, error: "An account with this email already exists." }, 409, origin);

    const userId = crypto.randomUUID();
    const salt = randomToken();
    const passwordHash = await hashPassword(password, salt);
    try {
      await env.DB.prepare(
        "INSERT INTO users (id, full_name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(userId, fullName, email, salt + ":" + passwordHash, new Date().toISOString()).run();
    } catch {
      return json({ success: false, error: "Unable to create this account. Please try again." }, 500, origin);
    }
    await ensureDefaultWallet(env, userId);
    const token = await issueSession(env, userId);
    return json({ success: true, token, user: { id: userId, full_name: fullName, email } }, 201, origin);
  }

  if (path === "/api/login" && request.method === "POST") {
    let body;
    try { body = await readJson(request); } catch {
      return json({ success: false, error: "Invalid request." }, 400, origin);
    }
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (!validEmail(email) || !password || password.length > 128) return json({ success: false, error: "Invalid email or password." }, 400, origin);
    const user = await env.DB.prepare(
      "SELECT id, full_name, email, password_hash FROM users WHERE email = ? LIMIT 1"
    ).bind(email).first();
    if (!user || typeof user.password_hash !== "string" || !user.password_hash.includes(":")) {
      return json({ success: false, error: "Invalid email or password." }, 401, origin);
    }
    const [salt, storedHash] = user.password_hash.split(":");
    let valid = false;
    try { valid = await verifyPassword(password, salt, storedHash); } catch { valid = false; }
    if (!valid) return json({ success: false, error: "Invalid email or password." }, 401, origin);
    const token = await issueSession(env, user.id);
    return json({ success: true, token, user: { id: user.id, full_name: user.full_name, email: user.email } }, 200, origin);
  }

  if (path === "/api/me" && request.method === "GET") {
    const user = await getSessionUser(request, env);
    if (!user) return json({ success: false, error: "Please sign in again." }, 401, origin);
    return json({ success: true, user }, 200, origin);
  }

  if (path === "/api/wallet" && request.method === "GET") {
    const user = await getSessionUser(request, env);
    if (!user) return json({ success: false, error: "Please sign in again." }, 401, origin);
    await ensureDefaultWallet(env, user.id);
    const wallets = await env.DB.prepare(
      "SELECT currency, balance FROM wallets WHERE user_id = ? ORDER BY currency"
    ).bind(user.id).all();
    return json({
      success: true,
      wallets: (wallets.results || []).map(row => ({
        currency: row.currency,
        balance: Number(row.balance) || 0
      }))
    }, 200, origin);
  }

  if (path === "/api/transactions" && request.method === "GET") {
    const user = await getSessionUser(request, env);
    if (!user) return json({ success: false, error: "Please sign in again." }, 401, origin);
    const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "20", 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 20;
    const transactions = await env.DB.prepare(
      "SELECT id, type, amount, currency, status, created_at FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?"
    ).bind(user.id, limit).all();
    return json({ success: true, transactions: transactions.results || [] }, 200, origin);
  }

  if (path === "/api/logout" && request.method === "POST") {
    const header = request.headers.get("Authorization") || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (token) {
      const tokenHash = await sha256Hex(token);
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    }
    return json({ success: true }, 200, origin);
  }

  return json({ success: false, error: "Not found." }, 404, origin);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      // Do not expose SQL details, hashes, or secrets to callers.
      console.error("VARIO PAY API error:", error);
      const origin = request.headers.get("Origin") || "";
      return json({ success: false, error: "A server error occurred. Please try again." }, 500, origin);
    }
  }
};
