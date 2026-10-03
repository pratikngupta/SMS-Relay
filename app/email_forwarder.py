import logging
import smtplib
from email.message import EmailMessage

from .config import Settings

logger = logging.getLogger("sms_gateway")


def forward_sms(settings: Settings, sender: str, message: str, device_name: str | None = None) -> bool:
    if not settings.forwarding_email or not settings.smtp_host:
        return False

    sender_address = settings.smtp_from or settings.smtp_username or "sms-relay@localhost"
    recipients = [address.strip() for address in settings.forwarding_email.split(",")]
    email = EmailMessage()
    email["From"] = sender_address
    email["To"] = ", ".join(recipients)
    device_tag = f" [{device_name}]" if device_name else ""
    email["Subject"] = f"SMS from {sender}{device_tag}"
    device_header = f"Device: {device_name}\n" if device_name else ""
    email.set_content(f"{device_header}Sender: {sender}\n\n{message}")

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
