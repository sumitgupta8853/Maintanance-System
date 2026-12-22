import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { verifyAccessToken } from "../utils/Token.js";
import { normalizePhoneKey } from "../utils/phone.js";

const WINDOW_MS = (Number(process.env.RATE_LIMIT_WINDOW_MIN) || 15) * 60 * 1000;
const num = (name, fallback) => Number(process.env[name]) || fallback;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const ipKey = (req) => `ip:${ipKeyGenerator(req.ip)}`;

// Per-user key. Uses req.user if authenticate already ran, otherwise decodes the
// access token (no DB lookup). Falls back to the IP for anonymous/invalid tokens.
const userKey = (req) => {
  if (req.user?._id) return `user:${req.user._id}`;
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) {
    try {
      const { id } = verifyAccessToken(header.slice(7));
      if (id) return `user:${id}`;
    } catch {
      /* invalid/expired token: fall through to IP */
    }
  }
  return ipKey(req);
};

// Per-phone key from the request body; falls back to the IP if no phone is sent.
const phoneKey = (req) => {
  const phone = normalizePhoneKey(req.body?.phone);
  return phone ? `phone:${phone}` : ipKey(req);
};

const make = ({ max, keyGenerator, message, code, skip }) =>
  rateLimit({
    windowMs: WINDOW_MS,
    limit: max,
    keyGenerator,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message, code },
  });

// ---- OTP login ----
export const otpSendLimiter = make({
  max: num("OTP_SEND_MAX", 5),
  keyGenerator: phoneKey,
  message: "Too many OTP requests for this number. Please try again later.",
  code: "OTP_SEND_RATE_LIMITED",
});

export const otpSendIpLimiter = make({
  max: num("OTP_SEND_IP_MAX", 100),
  keyGenerator: ipKey,
  message: "Too many OTP requests from this network. Please try again later.",
  code: "OTP_SEND_IP_RATE_LIMITED",
});

export const otpVerifyLimiter = make({
  max: num("OTP_VERIFY_MAX", 15),
  keyGenerator: phoneKey,
  message: "Too many OTP attempts for this number. Please try again later.",
  code: "OTP_VERIFY_RATE_LIMITED",
});

export const otpVerifyIpLimiter = make({
  max: num("OTP_VERIFY_IP_MAX", 200),
  keyGenerator: ipKey,
  message: "Too many OTP attempts from this network. Please try again later.",
  code: "OTP_VERIFY_IP_RATE_LIMITED",
});

export const refreshLimiter = make({
  max: num("REFRESH_MAX", 120),
  keyGenerator: ipKey,
  message: "Too many token refresh requests. Please try again later.",
  code: "REFRESH_RATE_LIMITED",
});

// ---- General API: every /api request, per user (IP if anonymous) ----
export const apiLimiter = make({
  max: num("API_RATE_MAX", 1000),
  keyGenerator: userKey,
  skip: (req) => req.method === "OPTIONS",
  message: "Too many requests. Please try again later.",
  code: "RATE_LIMIT_EXCEEDED",
});

// ---- Writes (POST/PUT/PATCH/DELETE): per user. Reads are skipped, so this can be
// mounted with router.use() after authenticate. ----
export const writeLimiter = make({
  max: num("WRITE_RATE_MAX", 200),
  keyGenerator: userKey,
  skip: (req) => SAFE_METHODS.has(req.method),
  message: "Too many write operations. Please try again later.",
  code: "WRITE_RATE_LIMITED",
});
