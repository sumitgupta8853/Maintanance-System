// Canonical form of a phone number, used ONLY for rate-limit keys.
// "+91 98765 43210", "09876543210" and "9876543210" all become "9876543210".
export const normalizePhoneKey = (phone) => {
  const digits = String(phone ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
};
