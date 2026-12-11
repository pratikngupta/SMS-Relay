"""Pin the built-in classification (app/categorize.py) and the learned-rule
phrase builder. Pure unit tests — classify and learned_match_body are string
functions with no I/O, so these need no app fixtures.

Contract pinned from the design inventory: precedence spam > OTP > bank > low >
other, one representative string per built-in family, and the stopword/length
behaviour of learned_match_body.
"""
import pytest

from app.categorize import classify, learned_match_body


def test_otp_classification():
    # A detected code with no spam/bank signal is the OTP bucket.
    assert classify("+1", "Your code is 123456", "123456") == "important-otp"


def test_classify_precedence():
    # spam beats OTP: a marketing message that mentions a code is still spam.
    assert classify("+1", "Promo code 123456, flash sale", "123456") == "spam"
    # OTP beats bank: a detected code wins over balance wording.
    assert classify("+1", "Available bal credited 5000", "123456") == "important-otp"
    # With no code, the same balance wording classifies as bank.
    assert classify("+1", "Available bal credited 5000", None) == "important-bank"
    # low beats other; nothing matched is other.
    assert classify("+1", "Happy Diwali greetings", None) == "low"
    assert classify("+1", "Hello there", None) == "other"


@pytest.mark.parametrize("body,expected", [
    # One representative per built-in family.
    ("Please unsubscribe", "spam"),
    ("credited Rs 500", "important-bank"),
    ("Happy Diwali greetings", "low"),
    ("Hello there", "other"),
])
def test_classify_family_representatives(body, expected):
    assert classify("+1", body, None) == expected


def test_learned_match_body_stops_and_caps():
    # Stopwords dropped; the first four distinctive words are kept.
    assert learned_match_body("the bank of america alert") == "bank america alert"
    assert learned_match_body("Bank alert credited your account balance") == "Bank alert credited your"


@pytest.mark.parametrize("body", [
    "a an of",         # every word is a stopword
    "hey",             # fewer than two surviving words
    "1234-5678 code",  # numbers/punctuation stripped, one word left
])
def test_learned_match_body_too_generic(body):
    # Fewer than two distinctive words: the caller should match on sender only.
    assert learned_match_body(body) == ""


def test_learned_match_body_length_cap():
    # Four long words overflow 45 characters and are cut to exactly 45.
    phrase = learned_match_body(
        "aaaaaaaaaab bbbbbbbbbbb ccccccccccc dddddddddddd eeeeeeeeeeee")
    assert phrase == "aaaaaaaaaab bbbbbbbbbbb ccccccccccc ddddddddd"
    assert len(phrase) == 45
