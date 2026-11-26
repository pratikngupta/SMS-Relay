"""Sort SMS into categories.

Three layers, in order of precedence:
1. a category set by hand in the dashboard,
2. the rules the owner adds (sender/text patterns -> category),
3. the built-in patterns below, which catch the common cases with no configuration.

Category keys are stable: they are stored in SQLite and referenced by routing rules, so
only add to CATEGORY_LABELS, never rename an existing key.
"""

import re

CATEGORY_KEYS = ("important-otp", "important-bank", "spam", "low", "other")
CATEGORY_LABELS = {
    "important-otp": "Important — OTP",
    "important-bank": "Important — Bank update",
    "spam": "Spam",
    "low": "Not important",
    "other": "Unsorted",
}

# Built-in patterns. Deliberately conservative: a false "spam" is worse than an "Unsorted".
_SPAM = re.compile(
    r"unsubscribe|opt[- ]out|promo(?:tion| code|al offer)|flash sale|limited[- ]time offer|"
    r"special offer|best offer|sale ends|lottery|winner|win a|coupon|discount code|free offer|"
    r"click here|click this link|telemarketing|dm marketing|"
    r"recharge|cashback|reward|points worth|activate now|pre-approved|offer\s*\d|\boffer\b|"
    r"limited.time|flash sale|unlimited|credit card offer|instant loan",
    re.IGNORECASE,
)
# Balance update / bank alert: an account event or balance statement, what the bank is
# telling you happened, not a marketing pitch.
_BANK = re.compile(
    r"available\s+bal|avl\s+bal|bal(?:ance|s)?\s+in|bal[:=]\s*inr|"
    r"credited|debited|deducted|spent|withdrawn|payment received|payment alert|"
    r"neft|imps|upi|ach\b|atm|debit card|credit card|card ending|card number|"
    r"statement|emi\b|kyc|overdue|due date|loan alert",
    re.IGNORECASE,
)
_LOW = re.compile(
    r"happy birthday|happy new year|happy (?:diwali|holi|eid|christmas|festival)|greetings|"
    r"thank you for|your order|order (?:placed|confirmed)|we will call|recharge|"
    r"plan (?:expiring|validity)|data pack|valid till|upgrade your plan|reminder|"
    r"shipped|delivery|package|not a fraud|reward points|validity|expir|"
    r"sms\s*$",
    re.IGNORECASE,
)


def classify(sender: str, body: str, otp: str | None = None) -> str:
    """Built-in classification. A code is never spam/low — check OTP before promo/low, but
    after spam: a marketing message that mentions a code must still be spam."""
    if _SPAM.search(body) or _SPAM.search(sender or ""):
        return "spam"
    if otp:
        return "important-otp"
    if _BANK.search(body) or _BANK.search(sender or ""):
        return "important-bank"
    if _LOW.search(body):
        return "low"
    return "other"


_STOPWORDS = {"the", "a", "an", "of", "in", "for", "to", "and", "or", "is", "it", "on", "at", "by", "with"}


def learned_match_body(body: str) -> str:
    """Distinctive phrase for a sorting rule learned from a manual re-sort.

    Numbers and punctuation are stripped, then the first few words not in the stopword set
    are joined. Fewer than two surviving words means the phrase can't be specific enough —
    the caller should match on sender only.
    """
    words = re.findall(r"[A-Za-z]+", body or "")
    kept = [w for w in words if w.lower() not in _STOPWORDS]
    if len(kept) < 2:
        return ""
    phrase = " ".join(kept[:4])
    return phrase[:45].strip()
