"""Argus's registered 0-0 client. Model credentials never enter browser or bot responses."""

import base64
import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.parse
import uuid
from dataclasses import dataclass, field

import requests

ORIGIN = "https://argus.fugue.pro"
REDIRECT = ORIGIN + "/api-keys"
ISSUER = "https://0-0.pro"
ENDPOINTS = ("https://api.0-0.pro/v1", "https://i00.pro/v1")
SCOPE = "profile:read connection:provision"


@dataclass(frozen=True)
class Consent:
    session_id: str
    state: str = field(default_factory=lambda: secrets.token_urlsafe(32), repr=False)
    verifier: str = field(default_factory=lambda: secrets.token_urlsafe(48), repr=False)
    expires: float = field(default_factory=lambda: time.monotonic() + 600)

    def url(self, user_id: int, secret: bytes) -> str:
        # The same Argus account reconnects to the same installation. Do not
        # put the account ID, email or the console session in the redirect.
        seed = hmac.digest(secret, f"argus/zerozero/installation/{user_id}".encode(), "sha256")
        installation = uuid.UUID(bytes=seed[:16], version=4)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(self.verifier.encode()).digest()).decode().rstrip("=")
        return (
            ISSUER
            + "/oauth/authorize?"
            + urllib.parse.urlencode(
                {
                    "client_id": "argus",
                    "redirect_uri": REDIRECT,
                    "response_type": "code",
                    "state": self.state,
                    "scope": SCOPE,
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "installation_id": str(installation),
                    "device_name": "Web " + installation.hex[:8],
                }
            )
        )


class ConnectionFailed(Exception):
    pass


def _json(method, url, **kwargs):
    with requests.request(method, url, timeout=(3, 9), allow_redirects=False, stream=True, **kwargs) as response:
        if response.status_code != 200:
            raise ConnectionFailed()
        limit = 4 * 1024 * 1024
        data = bytearray()
        for chunk in response.iter_content(65536):
            if len(data) + len(chunk) > limit:
                raise ConnectionFailed()
            data.extend(chunk)
        result = json.loads(data)
        if not isinstance(result, dict):
            raise ConnectionFailed()
        return result


def accepts_argus() -> bool:
    """Only start if the issuer's live consent page supports our fixed callback."""
    try:
        metadata = _json("GET", ISSUER + "/.well-known/oauth-authorization-server")
    except (requests.RequestException, ConnectionFailed, ValueError):
        return False
    return (
        metadata.get("issuer") == ISSUER
        and metadata.get("authorization_endpoint") == ISSUER + "/oauth/authorize"
        and metadata.get("argus_redirect_uri") == REDIRECT
    )


def provision(code: str, verifier: str) -> tuple[str, str]:
    """Redeem once. Only probe 0-0 endpoints offered by the provisioning response."""
    try:
        token = _json(
            "POST",
            ISSUER + "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "client_id": "argus",
                "redirect_uri": REDIRECT,
                "code": code,
                "code_verifier": verifier,
            },
        )
        access = token["access_token"]
        if (
            not re.fullmatch(r"ld_at_[A-Za-z0-9_-]{43}", access)
            or token["token_type"] != "Bearer"
            or set(token["scope"].split()) != set(SCOPE.split())
        ):
            raise ConnectionFailed()
        result = _json("POST", ISSUER + "/api/connections/provision", headers={"Authorization": "Bearer " + access})
        provider = result["provider"]
        key = provider["apiKey"]
        if (
            provider["name"] != "0-0"
            or not re.fullmatch(r"sk-[A-Za-z0-9_-]{43}", key)
            or not isinstance(provider["baseUrls"], list)
        ):
            raise ConnectionFailed()
        for base in ENDPOINTS:
            if base not in provider["baseUrls"]:
                continue
            try:
                models = _json("GET", base + "/models", headers={"Authorization": "Bearer " + key}).get("data")
                if isinstance(models, list) and any(
                    isinstance(m, dict) and isinstance(m.get("id"), str) and m["id"] for m in models
                ):
                    return key, base
            except (requests.RequestException, ConnectionFailed, ValueError):
                continue
    except (requests.RequestException, AttributeError, KeyError, TypeError, ValueError):
        pass
    raise ConnectionFailed()
