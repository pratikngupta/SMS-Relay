import re

# Words that signal a one-time code is present (several languages)
_KEYWORDS = re.compile(
    r"\b(code|otp|pass\s?code|password|pin|verif\w*|one[\s-]?time|2fa|mfa|auth\w*|security|login|sign[\s-]?in|"
    r"token|confirm\w*|código|codigo|codice|kode|kod|mã)\b|验证码|認証|인증",
    re.IGNORECASE,
)
# 4-8 digits, optionally split as "123 456" / "1234-5678", optionally prefixed like "G-123456"
_CANDIDATE = re.compile(r"(?<![\w$€£₹.,])(?:[A-Z]{1,3}-)?(\d{3,4}[\s-]\d{3,4}(?!\d)|\d{4,8})(?![\w.,]\d|\d|%)")
_YEAR = re.compile(r"^(19|20)\d{2}$")


def extract_otp(message: str) -> str | None:
    """Return the most likely one-time code in an SMS, or None."""
    if not message or not _KEYWORDS.search(message):
        return None
    candidates = [re.sub(r"[\s-]", "", m.group(1)) for m in _CANDIDATE.finditer(message)]
    # OTPs are 4-6 digits; 7-8-digit candidates are almost always a phone number or reference
    # number that merely sits near the word "OTP", not a code.
    candidates = [c for c in candidates if 4 <= len(c) <= 6]
    if not candidates:
        return None
    # Prefer a code that isn't just a year, and prefer 6-digit codes, the most common format
    non_years = [c for c in candidates if not _YEAR.match(c)]
    if not non_years:
        # The only candidates are years (e.g. a transaction date), not codes.
        return None
    six = [c for c in non_years if len(c) == 6]
    return (six or non_years)[0]
