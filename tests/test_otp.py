"""Pin OTP extraction (app/otp.py). Pure unit tests — extract_otp is a
string-in/string-out function with no I/O, so these need no app fixtures.

Contract pinned from the design inventory: a keyword gate, 4-6 digit candidates
only, split and prefixed forms, year-only and 7-8 digit reference numbers
rejected, and a six-digit preference when several candidates survive.
"""
import pytest

from app.otp import extract_otp


def test_keyword_gate():
    # A bare code with no OTP keyword is never a code.
    assert extract_otp("") is None
    assert extract_otp("meet me at 5pm") is None


@pytest.mark.parametrize("message,expected", [
    ("Your code is 123456", "123456"),
    ("Your verification code is 4321", "4321"),
    ("pin 98765", "98765"),
    ("One-Time Password 456789", "456789"),
    ("Código: 112233", "112233"),  # a non-English keyword still gates
])
def test_extracts_codes(message, expected):
    assert extract_otp(message) == expected


@pytest.mark.parametrize("message,expected", [
    ("code 123 456", "123456"),    # 3+3 split, six digits total
    ("verify 123-456", "123456"),  # dash-split
])
def test_split_codes(message, expected):
    assert extract_otp(message) == expected


@pytest.mark.parametrize("message", [
    "code 7316 0528",   # 4+4 split = eight digits
    "verify 1234-5678",  # 4+4 split = eight digits
])
def test_eight_digit_split_is_not_a_code(message):
    # A split code is only a code when 4-6 digits total; eight is a reference number.
    assert extract_otp(message) is None


@pytest.mark.parametrize("message,expected", [
    ("Your code is G-123456", "123456"),  # letter prefix stripped
    ("login token: AB-123456", "123456"),
])
def test_prefixed_codes(message, expected):
    assert extract_otp(message) == expected


@pytest.mark.parametrize("message", [
    "code 2024",                    # a year is the only candidate
    "valid till 2025, your code",   # year only, keyword present
])
def test_year_only_rejected(message):
    assert extract_otp(message) is None


@pytest.mark.parametrize("message", [
    "OTP 12345678",     # 8-digit reference number near "OTP"
    "code 1234567890",  # a ten-digit run
])
def test_long_reference_rejected(message):
    assert extract_otp(message) is None


def test_six_digit_preferred():
    # With several candidates the six-digit code wins over the four-digit ones.
    assert extract_otp("code 1234 and 123456") == "123456"
    assert extract_otp("code 9999, 8888, 777777") == "777777"


def test_keyword_without_code_ignored():
    assert extract_otp("your code is ready") is None
