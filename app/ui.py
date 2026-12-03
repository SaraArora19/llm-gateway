"""Static admin UI at /ui, with security headers on every response it serves.

Headers are added by a StaticFiles subclass rather than an HTTP middleware so
nothing wraps (or changes cancellation behaviour of) the API routes.
"""
from pathlib import Path

from fastapi.staticfiles import StaticFiles

CSP = "; ".join([
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
])

SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
}


class SecureStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers.update(SECURITY_HEADERS)
        return response


static_app = SecureStaticFiles(directory=Path(__file__).parent / "static", html=True)
