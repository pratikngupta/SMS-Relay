"""Sort SMS into categories.

Three layers, in order of precedence:
1. a category set by hand in the dashboard,
2. the rules the owner adds (sender/text patterns -> category),
3. the built-in patterns below, which catch the common cases with no configuration.

Category keys are stable: they are stored in SQLite and referenced by routing rules, so
only add to CATEGORY_LABELS, never rename an existing key.
"""

import re

CATEGORY_KEYS = ("important", "bank", "spam", "low", "other")
CATEGORY_LABELS = {
    "important": "Important",
    "bank": "Bank",
    "spam": "Spam",
    "low": "Not important",
    "other": "Unsorted",
}

# Built-in patterns. Deliberately conservative: a false "spam" is worse than an "Unsorted".
_SPAM = re.compile(
    r"unsubscribe|opt[- ]out|promo(?:tion| code|al offer)|flash sale|limited[- ]time offer|"
    r"special offer|best offer|sale ends|lottery|winner|win a|coupon|discount code|free offer|"
    r"click here|click this link|telemarketing|dm marketing",
    re.IGNORECASE,
)
_BANK = re.compile(
    r"\bbalance|debited|credited|transaction|atm|neft|imps|upi|minibalance|available balance|"
    r"transfer(?:red|ion)|credit card|debit card|card ending|card number|statement|loan|\bemi\b|"
    r"interest|kyc|overdue|due date|payment received|account|invoice|utility bill|limit",
    re.IGNORECASE,
)
_IMPORTANT = re.compile(
    r"urgent|action required|verify|verification|otp|one[- ]time code|code is|password|pin is|"
    r"interview|meeting|appointment|deadline|due by|your application|selected|shortlisted|"
    r"package|shipment|dispatched|shipped|deliver(?:ed|y)",
    re.IGNORECASE,
)
_LOW = re.compile(
    r"happy birthday|happy new year|happy (?:diwali|holi|eid|christmas|festival)|greetings|"
    r"thank you for|your order|order (?:placed|confirmed)|we will call|recharge|plan (?:expiring|validity)|"
    r"data pack|valid till|upgrade your plan|reminder",
    re.IGNORECASE,
)


def classify(sender: str, body: str, otp: str | None = None) -> str:
    """Built-in classification. Junk and bank alerts are checked before "needs action" so a
    marketing message that mentions a code doesn't get promoted to Important."""
    if _SPAM.search(body) or _SPAM.search(sender or ""):
        return "spam"
    if _BANK.search(body) or _BANK.search(sender or ""):
        return "bank"
    if otp or _IMPORTANT.search(body):
        return "important"
    if _LOW.search(body):
        return "low"
    return "other"
