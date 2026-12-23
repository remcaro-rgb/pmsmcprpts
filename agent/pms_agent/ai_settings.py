"""The Claude API key, model and effort the assistant answers with. They come from the server's .env
(ANTHROPIC_API_KEY, PMS_CLAUDE_MODEL, PMS_CLAUDE_EFFORT) until an administrator saves others in the
Admin page; those are kept in the agent's database, the key encrypted with FNS_SECRET_KEY (as the
hotels' FNS passwords are), and apply from the next question on, without a restart."""

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import anthropic

from .api_log import ApiLog, reason
from .config import Settings
from .conversations import ConversationStore
from .fns_hotels import MIN_SECRET_KEY_LEN, decrypt, encrypt
from .users import UserError

log = logging.getLogger(__name__)

# The current Claude models, as the Admin page lists them. Update them here when a new version
# comes out (and their names in web/lib/ai.ts); the server's default is always listed too.
MODELS = ("claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6", "claude-haiku-5-5")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
CHECK_TIMEOUT = 15.0
CHECK_QUESTION = "Reply with OK."
TEXT = {
    "en": {
        "model": "Choose one of the models in the list.",
        "key": "That doesn't look like an API key: paste it whole, without spaces.",
        "secret": f"To save an API key here, set FNS_SECRET_KEY ({MIN_SECRET_KEY_LEN}+ characters, e.g. from "
                  "openssl rand -hex 32) in the server's .env; it encrypts the key.",
        "refused_key": "Anthropic refused the API key. Nothing was changed.",
        "no_model": lambda model: f"This API key can't use {model}. Nothing was changed.",
        "refused": lambda why: f"Anthropic refused a test question with these settings, so nothing was changed: {why}",
    },
    "es": {
        "model": "Elige uno de los modelos de la lista.",
        "key": "Eso no parece una clave de API: pégala completa, sin espacios.",
        "secret": f"Para guardar aquí una clave de API, define FNS_SECRET_KEY ({MIN_SECRET_KEY_LEN} caracteres o más, "
                  "p. ej. con openssl rand -hex 32) en el .env del servidor; con ella se cifra la clave.",
        "refused_key": "Anthropic rechazó la clave de API. No se cambió nada.",
        "no_model": lambda model: f"Esta clave de API no puede usar {model}. No se cambió nada.",
        "refused": lambda why: f"Anthropic rechazó una pregunta de prueba con estos ajustes, así que no se cambió nada: {why}",
    },
}


@dataclass(frozen=True)
class AiConfig:
    """What one turn uses from start to end, even if the settings change meanwhile."""
    client: Any = field(repr=False)
    model: str
    effort: str


def mask(key: str) -> str:
    """Enough to recognize a key: its public prefix and last four characters."""
    if len(key) < 20:
        return "••••••••"
    return ("sk-ant-" if key.startswith("sk-ant-") else "") + "••••••••" + key[-4:]


class AiSettings:
    def __init__(self, settings: Settings, client: Any, store: ConversationStore | None = None,
                 make_client: Callable[[str], Any] | None = None, calls: ApiLog | None = None):
        """`client` uses the server's own credentials. Without a `store`, only the .env counts."""
        self.settings, self.client, self.store, self.calls = settings, client, store, calls or ApiLog()
        self.make_client = make_client or (lambda key: anthropic.AsyncAnthropic(api_key=key))
        self._made: tuple[str, Any] | None = None  # the client of the saved key, kept while the key is the same
        self._warned = False

    def _saved(self) -> dict[str, str]:
        return self.store.settings("ai_") if self.store else {}

    def _saved_key(self, saved: dict[str, str]) -> str | None:
        """The key saved in the Admin page; None without one, or when FNS_SECRET_KEY has changed since."""
        stored = saved.get("ai_api_key")
        return decrypt(stored, self.settings.fns_secret_key) if stored else None

    def _client(self, key: str | None) -> Any:
        if not key:
            return self.client
        if self._made is None or self._made[0] != key:
            self._made = (key, self.make_client(key))
        return self._made[1]

    def current(self) -> AiConfig:
        saved = self._saved()
        key = self._saved_key(saved)
        if saved.get("ai_api_key") and not key and not self._warned:
            self._warned = True
            log.warning("the API key saved in the Admin page can't be read with this FNS_SECRET_KEY; using the .env's")
        return AiConfig(self._client(key), saved.get("ai_model") or self.settings.model,
                        saved.get("ai_effort") or self.settings.effort)

    def api_key(self) -> str | None:
        """The key in use, to show an administrator who asks for it."""
        return self._saved_key(self._saved()) or self.settings.anthropic_api_key or None

    def _models(self, saved: dict[str, str]) -> list[str]:
        """The current models, and the ones in use that aren't among them."""
        return list(dict.fromkeys([*MODELS, self.settings.model, saved.get("ai_model") or self.settings.model]))

    def public(self) -> dict[str, Any]:
        """For the Admin page: never the key itself."""
        saved = self._saved()
        key, env = self._saved_key(saved), self.settings.anthropic_api_key
        return {
            "model": saved.get("ai_model") or self.settings.model,
            "effort": saved.get("ai_effort") or self.settings.effort,
            "default_model": self.settings.model,
            "default_effort": self.settings.effort,
            "models": self._models(saved),
            "efforts": list(EFFORTS),
            "key_source": "saved" if key else "env" if env else "none",
            "key_hint": mask(key or env) if key or env else None,
            "key_unreadable": bool(saved.get("ai_api_key")) and not key,
            "env_key": bool(env),
            "can_save_key": len(self.settings.fns_secret_key) >= MIN_SECRET_KEY_LEN,
        }

    def trial(self, changes: dict[str, Any], language: str = "en") -> AiConfig:
        """The settings in use with these changes (as `update` takes them), to test them before they're
        saved."""
        text, saved, now = TEXT[language], self._saved(), self.current()
        if (model := changes.get("model")) is not None and model not in self._models(saved):
            raise UserError(text["model"])
        client = now.client
        if (new_key := changes.get("api_key")) is not None:
            key = self._new_key(new_key, text)
            client = self.make_client(key) if key else self.client
        return AiConfig(client, model or now.model, changes.get("effort") or now.effort)

    @staticmethod
    def _new_key(typed: str, text: dict[str, Any]) -> str | None:
        """The key as typed, without spaces around it; None when it's empty (the .env's)."""
        key = typed.strip()
        if key and (len(key) < 20 or not key.isascii() or not key.isprintable() or " " in key):
            raise UserError(text["key"])
        return key or None

    async def update(self, changes: dict[str, Any], by: str, language: str = "en") -> dict[str, Any]:
        """Saves any of model, effort and api_key ("" goes back to the .env's). A model or effort equal
        to the .env's isn't stored, so it keeps following the .env. A new key or model is tried with
        one tiny question first, so a wrong one never replaces what works."""
        assert self.store is not None
        text = TEXT[language]
        saved = self._saved()
        values: dict[str, str | None] = {}
        if (model := changes.get("model")) is not None:
            if model not in self._models(saved):
                raise UserError(text["model"])
            values["ai_model"] = None if model == self.settings.model else model
        if (effort := changes.get("effort")) is not None:
            values["ai_effort"] = None if effort == self.settings.effort else effort
        key = self._saved_key(saved)
        if (new_key := changes.get("api_key")) is not None:
            key = self._new_key(new_key, text)
            if key is None:
                values["ai_api_key"] = None
            else:
                if len(self.settings.fns_secret_key) < MIN_SECRET_KEY_LEN:
                    raise UserError(text["secret"])
                values["ai_api_key"] = encrypt(key, self.settings.fns_secret_key)
        if model is not None or values.get("ai_api_key"):
            client = self.make_client(key) if values.get("ai_api_key") else self._client(key)
            await self._check(client, model or saved.get("ai_model") or self.settings.model, text, by, language)
        self.store.save_settings(values, by)
        log.info("AI settings changed by %s: %s", by,
                 ", ".join(f"{k.removeprefix('ai_')}={'(hidden)' if k == 'ai_api_key' and v else v or 'as in .env'}"
                           for k, v in values.items()) or "nothing")
        return self.public()

    async def _check(self, client: Any, model: str, text: dict[str, Any], by: str, language: str) -> None:
        """One tiny question: the key is valid, may use the model, and the account can pay for it.
        Only a clear refusal counts; if Anthropic is busy or can't be reached the settings are saved."""
        call = self.calls.start(AiConfig(client, model, "low"), "check", by, None, CHECK_QUESTION)
        try:
            try:
                answer = await call.create(model=model, max_tokens=16, output_config={"effort": "low"},
                                           messages=[{"role": "user", "content": CHECK_QUESTION}], timeout=CHECK_TIMEOUT)
            except Exception as e:
                call.finish(error=reason(e, language))
                raise
            call.finish("".join(b.text for b in answer.content if b.type == "text"))
        except (anthropic.AuthenticationError, anthropic.PermissionDeniedError):
            raise UserError(text["refused_key"]) from None
        except anthropic.NotFoundError:
            raise UserError(text["no_model"](model)) from None
        except anthropic.BadRequestError as e:
            body = e.body if isinstance(e.body, dict) else {}
            error = body.get("error")
            why = error.get("message") if isinstance(error, dict) else None
            raise UserError(text["refused"](why or f"HTTP {e.status_code}")) from None
        except (anthropic.APIError, TypeError) as e:  # TypeError: no credentials at all
            log.warning("couldn't check the AI settings with Anthropic (%s); saved without checking", type(e).__name__)
