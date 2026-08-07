const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { createProxyMiddleware } = require("http-proxy-middleware");
require("dotenv").config();

const db = require("./db");
const headscale = require("./headscale");

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET;

// Refuse to start with a missing or insecure signing key — otherwise tokens
// could be forged with a publicly-known constant.
if (!JWT_SECRET || JWT_SECRET === "change-me" || JWT_SECRET.length < 16) {
  console.error(
    "FATAL: JWT_SECRET is not set to a strong value. " +
      "Set a long random JWT_SECRET (>= 16 chars) in the environment before starting."
  );
  process.exit(1);
}

// Internal address this process uses to reach Headscale (API calls + proxy target).
const HEADSCALE_URL = process.env.HEADSCALE_URL || "http://localhost:8080";

// The address *devices* use to reach this backend. Handed to clients as their
// Tailscale login-server, so it must be reachable from the device and match
// `server_url` in Headscale's config. Deliberately separate from HEADSCALE_URL:
// that one points at loopback, which is meaningless on a remote device.
const PUBLIC_URL = process.env.PUBLIC_URL;

if (!PUBLIC_URL) {
  console.error(
    "FATAL: PUBLIC_URL is not set. Set it to the address devices use to reach " +
      "this backend (e.g. https://connect.example.com). It is advertised to " +
      "clients as their Tailscale login-server and must match `server_url` in " +
      "Headscale's config."
  );
  process.exit(1);
}

// Simple in-memory per-IP rate limiter for auth endpoints (brute-force / stuffing).
const authAttempts = new Map(); // ip -> { count, resetAt }
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 10;

function rateLimitAuth(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const now = Date.now();

  // Opportunistically prune expired entries so the map can't grow unbounded.
  if (authAttempts.size > 5000) {
    for (const [k, v] of authAttempts) {
      if (now > v.resetAt) authAttempts.delete(k);
    }
  }

  let rec = authAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    rec = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    authAttempts.set(ip, rec);
  }
  rec.count++;

  if (rec.count > RATE_LIMIT_MAX) {
    res.set("Retry-After", String(Math.ceil((rec.resetAt - now) / 1000)));
    return res.status(429).json({ error: "Too many attempts, try again later" });
  }
  next();
}

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Parse JSON on this app's own routes only. Mounted globally it would also
// consume the body of requests bound for the Headscale proxy below, leaving
// nothing to forward.
const jsonBody = express.json({ limit: "1mb" });

const authMiddleware = (req, res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid token" });
  }
  try {
    const decoded = jwt.verify(header.slice(7), JWT_SECRET);
    req.userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
};

app.post("/auth/signup", rateLimitAuth, jsonBody, async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: "Name, email, and password are required" });
    }
    const existing = db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const user = db.createUser(name, email, hashedPassword);
    const token = jwt.sign({ userId: user.id, email }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token, user: { id: user.id, name: user.name, email: user.email } });
  } catch (err) {
    res.status(500).json({ error: "Signup failed" });
  }
});

app.post("/auth/login", rateLimitAuth, jsonBody, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const user = db.getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const token = jwt.sign({ userId: user.id, email }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token, user: { id: user.id, name: user.name, email: user.email } });
  } catch (err) {
    res.status(500).json({ error: "Login failed" });
  }
});

app.get("/auth/me", authMiddleware, (req, res) => {
  const user = db.getUserById(req.userId);
  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }
  res.json({ id: user.id, name: user.name, email: user.email });
});

app.post("/devices/register", authMiddleware, jsonBody, async (req, res) => {
  try {
    const user = db.getUserById(req.userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    const preAuthKey = await headscale.createPreAuthKey(user.name);
    res.json({
      preAuthKey,
      // Field name kept for compatibility with already-installed clients, which
      // destructure `headscaleUrl` and pass it to `tailscale up --login-server`.
      // The value is this backend's public URL — control traffic reaches
      // Headscale through the proxy below, not by dialling it directly.
      headscaleUrl: PUBLIC_URL,
    });
  } catch (err) {
    res.status(500).json({ error: "Device registration failed" });
  }
});

app.use(
  createProxyMiddleware({
    target: HEADSCALE_URL,
    changeOrigin: true,
    // Tailscale's control protocol opens its connection with a POST carrying
    // `Upgrade: tailscale-control-protocol`. Without upgrade handling that
    // handshake dies here and devices never finish joining the mesh.
    ws: true,
  })
);

app.listen(PORT, () => {
  console.log(`DropBeam backend running on port ${PORT}`);
});
