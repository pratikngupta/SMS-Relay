import logging
import smtplib
from email.message import EmailMessage

from .channels import target_is_allowed
from .config import Settings

logger = logging.getLogger("sms_gateway")


def send_test_email(
    settings: Settings,
    override_forwarding_email: str | None = None,
    override_smtp_host: str | None = None,
    override_smtp_port: int | None = None,
    override_smtp_username: str | None = None,
    override_smtp_password: str | None = None,
    override_smtp_from: str | None = None,
    override_smtp_use_tls: bool | None = None,
) -> tuple[bool, str]:
    forwarding_email = (
        override_forwarding_email.strip()
        if override_forwarding_email is not None and override_forwarding_email.strip()
        else settings.forwarding_email
    )
    smtp_host = (
        override_smtp_host.strip()
        if override_smtp_host is not None and override_smtp_host.strip()
        else settings.smtp_host
    )
    smtp_port = (
        override_smtp_port
        if override_smtp_port is not None and override_smtp_port > 0
        else settings.smtp_port
    )
    smtp_username = (
        override_smtp_username.strip()
        if override_smtp_username is not None and override_smtp_username.strip()
        else settings.smtp_username
    )
    smtp_password = (
        override_smtp_password
        if override_smtp_password is not None and override_smtp_password != ""
        else settings.smtp_password
    )
    smtp_from = (
        override_smtp_from.strip()
        if override_smtp_from is not None and override_smtp_from.strip()
        else settings.smtp_from
    )
    smtp_use_tls = (
        override_smtp_use_tls
        if override_smtp_use_tls is not None
        else settings.smtp_use_tls
    )

    if not forwarding_email:
        return False, "Forwarding email address is required. Please enter a recipient address."
    if not smtp_host:
        return False, "SMTP host is required (e.g. smtp.mail.me.com or smtp.gmail.com)."

    # A test request may name a different host, but it must bring its own password: otherwise the
    # relay logs in to an attacker-chosen server with the operator's stored credential. The target
    # is also checked against the same SSRF rules the notification channels use.
    sends_stored_password = smtp_username and not (override_smtp_password and override_smtp_password != "")
    if sends_stored_password and smtp_host.strip().lower() != settings.smtp_host.strip().lower():
        return False, "Testing a different SMTP host requires that host's password; the saved password is not sent elsewhere."
    if smtp_username and smtp_password and not smtp_use_tls:
        return False, "SMTP login over a plaintext connection is refused. Enable TLS for the test."
    try:
        target_is_allowed(smtp_host, smtp_port, bool(getattr(settings, "allow_lan_outbound", False)))
    except RuntimeError as error:
        return False, str(error)

    recipients = [
        addr.strip()
        for addr in forwarding_email.replace("\n", ",").split(",")
        if addr.strip()
    ]
    if not recipients:
        return False, "No valid recipient email addresses found."

    sender_address = smtp_from or smtp_username or "sms-relay@localhost"

    email = EmailMessage()
    email["From"] = sender_address
    email["To"] = ", ".join(recipients)
    email["Subject"] = "[SMS Relay] Test Email Delivery"
    email.set_content(
        "Hello,\n\n"
        "This is a test notification from your SMS Relay gateway.\n"
        "If you are reading this email, your SMTP configuration is verified and working correctly!\n\n"
        "--- Configuration Summary ---\n"
        f"• Host: {smtp_host}:{smtp_port}\n"
        f"• Sender (From): {sender_address}\n"
        f"• Recipient(s): {', '.join(recipients)}\n"
        f"• TLS: {'Enabled' if smtp_use_tls else 'Disabled'}\n"
        f"• Username: {smtp_username or '(none)'}\n"
    )

    try:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=12) as smtp:
            if smtp_use_tls:
                smtp.starttls()
            if smtp_username:
                smtp.login(smtp_username, smtp_password)
            smtp.send_message(email)
        success_msg = f"Test email sent successfully to {', '.join(recipients)} via {smtp_host}:{smtp_port}."
        logger.info(success_msg)
        return True, success_msg
    except smtplib.SMTPAuthenticationError as error:
        err_msg = f"Authentication failed: {error.smtp_error.decode(errors='replace') if isinstance(error.smtp_error, bytes) else str(error)}"
        logger.error(err_msg)
        return False, err_msg
    except smtplib.SMTPConnectError as error:
        err_msg = f"Connection failed to {smtp_host}:{smtp_port}: {error}"
        logger.error(err_msg)
        return False, err_msg
    except (OSError, smtplib.SMTPException) as error:
        err_msg = f"Delivery failed: {error}"
        logger.error("Could not send test email: %s", error)
        return False, err_msg

