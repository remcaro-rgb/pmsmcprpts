"""The emails about someone's account: welcome, passwords and two-factor authentication (2FA). Like
every email they go in the administrators' design (mail_design.py), but their button always says what
it does, and the content repeats its link: the design may have changed or removed the button."""

import html
from datetime import date
from typing import Literal

from .digest import long_date
from .mail_design import Mail, Palette

AccountKind = Literal["welcome", "password_link", "password_reset", "password_changed", "2fa_on", "2fa_off", "2fa_reset"]
SITE = "Hotel Super Intelligence"
FORGOT_PATH = "/login/forgot"

# {site} is the site's name, {email} the account's, {until} a date. `after` goes below the box with the
# temporary password.
TEXT = {
    "en": {
        "welcome": {
            "subject": "Your {site} account is ready",
            "title": "Welcome, {name}",
            "subtitle": "Your {site} account is ready.",
            "text": ["Sign in with your email and this temporary password:"],
            "after": ["You'll choose a password of your own right after. The temporary one works until {until}."],
            "button": "Sign in",
            "note": "You get this email because an administrator created an account for you. If you weren't expecting it, you can ignore it.",
        },
        "welcome_provider": {  # when people sign in with Google or another provider (WEB_AUTH=oidc)
            "text": ["Sign in with your {email} account. You don't need a new password."],
            "after": [],
        },
        "password_link": {
            "subject": "Choose a new password",
            "title": "Choose a new password",
            "subtitle": "For your {site} account, {email}.",
            "text": ["You asked to reset your password. The button below opens the page to choose a new one. "
                     "It works once, for one hour."],
            "after": ["If it wasn't you, ignore this email: your password stays the same."],
            "button": "Choose a new password",
            "note": "You get this email because someone asked to reset the password of this account.",
        },
        "password_reset": {
            "subject": "Your new temporary password",
            "title": "Your password was reset",
            "subtitle": "For your {site} account, {email}.",
            "text": ["An administrator reset your password. The one you had no longer works. Sign in with this temporary one:"],
            "after": ["You'll choose a password of your own right after. The temporary one works until {until}."],
            "button": "Sign in",
            "note": "You get this email because an administrator reset the password of your account.",
        },
        "password_changed": {
            "subject": "Your password was changed",
            "title": "Your password was changed",
            "subtitle": "For your {site} account, {email}.",
            "text": ["You can sign in with your new password. Every other device was signed out."],
            "after": ["If it wasn't you, choose another password now at {forgot} and tell your administrator."],
            "button": "Open {site}",
            "note": "You get this email whenever the password of your account changes.",
        },
        "2fa_on": {
            "subject": "Two-factor authentication is on",
            "title": "Two-factor authentication is on",
            "subtitle": "For your {site} account, {email}.",
            "text": ["From now on, signing in also asks for a code from your authenticator app.",
                     "Keep your recovery codes somewhere safe: they let you in if you lose your phone."],
            "after": ["If it wasn't you, tell your administrator now."],
            "button": "Open {site}",
            "note": "You get this email whenever two-factor authentication changes in your account.",
        },
        "2fa_off": {
            "subject": "Two-factor authentication is off",
            "title": "Two-factor authentication is off",
            "subtitle": "For your {site} account, {email}.",
            "text": ["Signing in now only asks for your password. You can turn two-factor authentication on again under "
                     "Account security, in the site's account menu."],
            "after": ["If it wasn't you, change your password now at {forgot} and tell your administrator."],
            "button": "Open {site}",
            "note": "You get this email whenever two-factor authentication changes in your account.",
        },
        "2fa_reset": {
            "subject": "An administrator turned off your two-factor authentication",
            "title": "Your two-factor authentication was turned off",
            "subtitle": "For your {site} account, {email}.",
            "text": ["An administrator turned it off, so signing in now only asks for your password. Your old codes and "
                     "recovery codes no longer work.",
                     "You can set it up again under Account security, in the site's account menu."],
            "after": ["If you didn't ask for this, tell your administrator."],
            "button": "Open {site}",
            "note": "You get this email whenever two-factor authentication changes in your account.",
        },
        "email": "Email", "password": "Temporary password",
        "link": "If the button doesn't work, open this address:",
    },
    "es": {
        "welcome": {
            "subject": "Tu cuenta de {site} está lista",
            "title": "Te damos la bienvenida, {name}",
            "subtitle": "Tu cuenta de {site} está lista.",
            "text": ["Entra con tu correo y esta contraseña temporal:"],
            "after": ["Enseguida vas a elegir una contraseña propia. La temporal funciona hasta el {until}."],
            "button": "Entrar",
            "note": "Recibes este correo porque un administrador creó una cuenta para ti. Si no lo esperabas, puedes ignorarlo.",
        },
        "welcome_provider": {
            "text": ["Entra con tu cuenta {email}. No necesitas una contraseña nueva."],
            "after": [],
        },
        "password_link": {
            "subject": "Elige una nueva contraseña",
            "title": "Elige una nueva contraseña",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Pediste restablecer tu contraseña. El botón abre la página para elegir una nueva. "
                     "Funciona una sola vez, durante una hora."],
            "after": ["Si no fuiste tú, ignora este correo: tu contraseña sigue igual."],
            "button": "Elegir una nueva contraseña",
            "note": "Recibes este correo porque alguien pidió restablecer la contraseña de esta cuenta.",
        },
        "password_reset": {
            "subject": "Tu nueva contraseña temporal",
            "title": "Tu contraseña se restableció",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Un administrador restableció tu contraseña. La que tenías ya no funciona. Entra con esta temporal:"],
            "after": ["Enseguida vas a elegir una contraseña propia. La temporal funciona hasta el {until}."],
            "button": "Entrar",
            "note": "Recibes este correo porque un administrador restableció la contraseña de tu cuenta.",
        },
        "password_changed": {
            "subject": "Tu contraseña cambió",
            "title": "Tu contraseña cambió",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Ya puedes entrar con tu nueva contraseña. Se cerró la sesión en los demás dispositivos."],
            "after": ["Si no fuiste tú, elige otra contraseña ahora en {forgot} y avísale a tu administrador."],
            "button": "Abrir {site}",
            "note": "Recibes este correo cada vez que cambia la contraseña de tu cuenta.",
        },
        "2fa_on": {
            "subject": "La verificación en dos pasos está activada",
            "title": "La verificación en dos pasos está activada",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Desde ahora, al entrar también se pide un código de tu app de autenticación.",
                     "Guarda tus códigos de recuperación en un lugar seguro: con ellos entras si pierdes el teléfono."],
            "after": ["Si no fuiste tú, avísale ahora a tu administrador."],
            "button": "Abrir {site}",
            "note": "Recibes este correo cada vez que cambia la verificación en dos pasos de tu cuenta.",
        },
        "2fa_off": {
            "subject": "La verificación en dos pasos está desactivada",
            "title": "La verificación en dos pasos está desactivada",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Ahora para entrar solo se pide tu contraseña. Puedes activarla de nuevo en Seguridad de la cuenta, "
                     "en el menú de tu cuenta del sitio."],
            "after": ["Si no fuiste tú, cambia tu contraseña ahora en {forgot} y avísale a tu administrador."],
            "button": "Abrir {site}",
            "note": "Recibes este correo cada vez que cambia la verificación en dos pasos de tu cuenta.",
        },
        "2fa_reset": {
            "subject": "Un administrador desactivó tu verificación en dos pasos",
            "title": "Tu verificación en dos pasos se desactivó",
            "subtitle": "Para tu cuenta de {site}, {email}.",
            "text": ["Un administrador la desactivó, así que ahora para entrar solo se pide tu contraseña. Tus códigos "
                     "anteriores y los de recuperación ya no funcionan.",
                     "Puedes configurarla de nuevo en Seguridad de la cuenta, en el menú de tu cuenta del sitio."],
            "after": ["Si no lo pediste, avísale a tu administrador."],
            "button": "Abrir {site}",
            "note": "Recibes este correo cada vez que cambia la verificación en dos pasos de tu cuenta.",
        },
        "email": "Correo", "password": "Contraseña temporal",
        "link": "Si el botón no funciona, abre esta dirección:",
    },
}


def compose(kind: AccountKind, language: str, name: str, email: str, site_url: str, *, password: str | None = None,
            until: date | None = None, token: str | None = None) -> Mail:
    """`password` is the temporary one, good `until` that day; `token` the password link's."""
    words = TEXT[language]
    t = {**words[kind], **(words["welcome_provider"] if kind == "welcome" and password is None else {})}
    path = f"/login/reset?token={token}" if kind == "password_link" else "/login" if password else "/"
    url = site_url + path
    values = {"site": SITE, "name": name, "email": email, "forgot": site_url + FORGOT_PATH,
              "until": long_date(until.isoformat(), language) if until else ""}
    say = {k: [p.format(**values) for p in v] if isinstance(v, list) else v.format(**values) for k, v in t.items()}
    box = [(words["email"], email), (words["password"], password)] if password else []

    def content(colors: Palette) -> str:
        def lines(texts: list[str]) -> str:
            return "".join(f'<div style="margin:0 0 12px">{html.escape(p)}</div>' for p in texts)

        rows = "".join(f'<div style="font-size:13px;color:{colors.muted}">{html.escape(label)}</div>'
                       f'<div style="margin:0 0 {0 if last else 10}px;font-size:{18 if last else 15}px;'
                       f'font-family:Menlo,Consolas,monospace;font-weight:600;word-break:break-all">{html.escape(value)}</div>'
                       for (label, value), last in zip(box, (False, True)))
        table = (f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px"><tr>'
                 f'<td style="border:1px solid {colors.line};border-radius:8px;padding:14px 16px">{rows}</td></tr></table>') if box else ""
        link = (f'<div style="font-size:13px;color:{colors.muted}">{html.escape(words["link"])}<br>'
                f'<a href="{html.escape(url)}" style="color:{colors.link};word-break:break-all">{html.escape(url)}</a></div>')
        return lines(say["text"]) + table + lines(say["after"]) + link

    text = "\n\n".join([say["title"], say["subtitle"], *say["text"], *(["\n".join(f"{k}: {v}" for k, v in box)] if box else []),
                        *say["after"], f"{say['button']}: {url}", say["note"]])
    return Mail(subject=say["subject"], title=say["title"], subtitle=say["subtitle"], content=content, text=text,
                button=say["button"], url=url, note=say["note"], own_button=True)
