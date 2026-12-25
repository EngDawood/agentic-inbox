// Emails that carry a one-time login code. They are stored and announced like
// any other, but the auto-draft agent must not read them: a code is a password
// for a few minutes, and there is nothing to reply to.

const CODE = "(?:code|passcode|password|pin)";
const PURPOSE = "(?:log[- ]?in|sign[- ]?in|verification|security|authentication|confirmation|access|one[- ]time|single[- ]use|2fa|two[- ]factor)";

const PATTERNS = [
	// "Your rettiwt login code", "Security code for your account"
	new RegExp(`\\b${PURPOSE}\\s+${CODE}\\b`, "i"),
	// "Your code to sign in", "Code for logging in"
	new RegExp(`\\b${CODE}\\s+(?:to|for)\\s+(?:log|sign|verif)`, "i"),
	// "123456 is your GitHub code"
	/^\W*(?:[a-z]{1,3}-)?\d{4,8}\s+is\s+your\b/i,
	/\bOTP\b/,
	/(?:رمز|كود)\s+(?:التحقق|الدخول|تسجيل الدخول|التأكيد|الأمان)/,
];

export const isLoginCodeEmail = (subject: string): boolean => PATTERNS.some((p) => p.test(subject));
