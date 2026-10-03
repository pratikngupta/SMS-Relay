import logging
import smtplib
from email.message import EmailMessage

from .config import Settings

logger = logging.getLogger("sms_gateway")


def forward_sms(settings: Settings, sender: str, message: str) -> bool:
    if not settings.forwarding_email or not settings.smtp_host:
        return False

    sender_address = settings.smtp_from or settings.smtp_username or "sms-relay@localhost"
    recipients = [address.strip() for address in settings.forwarding_email.split(",")]
    email = EmailMessage()
    email["From"] = sender_address
    email["To"] = ", ".join(recipients)
    email["Subject"] = f"SMS from {sender}"
    email.set_content(f"Sender: {sender}\n\n{message}")

    try:
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=10) as smtp:
            if settings.smtp_use_tls:
                smtp.starttls()
            if settings.smtp_username:
                smtp.login(settings.smtp_username, settings.smtp_password)
            smtp.send_message(email)
        logger.info("Forwarded SMS from %s to %s", sender, settings.forwarding_email)
        return True
    except (OSError, smtplib.SMTPException) as error:
        logger.error("Could not forward SMS email: %s", error)
        return False
