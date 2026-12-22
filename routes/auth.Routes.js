import express from 'express';

import {
  sendOtp,
  verifyOtp,
  refresh,
  logout,
  logoutAll,
  me
} from '../controller/auth.controller.js';

import { authenticate } from '../middlewares/auth.js';
import {
  otpSendLimiter,
  otpSendIpLimiter,
  otpVerifyLimiter,
  otpVerifyIpLimiter,
  refreshLimiter,
} from '../middlewares/rateLimiter.js';

const router = express.Router();

// OTP-based login flow
router.post('/send-otp', otpSendIpLimiter, otpSendLimiter, sendOtp);
router.post('/verify-otp', otpVerifyIpLimiter, otpVerifyLimiter, verifyOtp);

router.post('/refresh', refreshLimiter, refresh);
router.post('/logout', logout);
router.post('/logout-all', authenticate, logoutAll);
router.get('/me', authenticate, me);

export const authRoutes = router; 