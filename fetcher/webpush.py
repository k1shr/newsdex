"""Web Push, written from scratch (only needs the `cryptography` package).

Two standards are involved:
  RFC 8292 (VAPID)  -> a signed JWT proving the push comes from *your* server
  RFC 8291          -> encrypting the message so only the subscribed browser can read it

Flow:  browser subscribes  ->  gives us {endpoint, keys: {p256dh, auth}}
       we encrypt payload with those keys  ->  POST to endpoint (Google/Mozilla/Apple push server)
       push server wakes the phone  ->  service worker (sw.js) shows the notification
"""
import base64
import json
import os
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

from cryptography.hazmat.primitives import hashes, hmac, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _hmac(key, data):
    h = hmac.HMAC(key, hashes.SHA256())
    h.update(data)
    return h.finalize()


def _hkdf_expand(prk, info, length):
    # Single-block HKDF-Expand (length <= 32 is all we need)
    return _hmac(prk, info + b"\x01")[:length]


def _public_bytes(key):
    return key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def load_private_key(b64_raw: str):
    d = int.from_bytes(unb64u(b64_raw), "big")
    return ec.derive_private_key(d, ec.SECP256R1())


# ---------- RFC 8291: message encryption (aes128gcm) ----------

def encrypt(payload: bytes, p256dh: str, auth: str, salt: bytes = None, eph_key=None):
    ua_public = unb64u(p256dh)
    auth_secret = unb64u(auth)
    salt = salt or os.urandom(16)
    eph = eph_key or ec.generate_private_key(ec.SECP256R1())  # fresh key per message
    as_public = _public_bytes(eph)

    ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public)
    ecdh_secret = eph.exchange(ec.ECDH(), ua_key)

    prk_key = _hmac(auth_secret, ecdh_secret)
    ikm = _hkdf_expand(prk_key, b"WebPush: info\x00" + ua_public + as_public, 32)
    prk = _hmac(salt, ikm)
    cek = _hkdf_expand(prk, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf_expand(prk, b"Content-Encoding: nonce\x00", 12)

    ciphertext = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)  # \x02 = last record
    header = salt + struct.pack(">IB", 4096, len(as_public)) + as_public
    return header + ciphertext


# ---------- RFC 8292: VAPID auth header ----------

def vapid_header(endpoint: str, private_key_b64: str, subject: str) -> str:
    key = load_private_key(private_key_b64)
    u = urllib.parse.urlparse(endpoint)
    claims = {"aud": f"{u.scheme}://{u.netloc}", "exp": int(time.time()) + 12 * 3600, "sub": subject}
    signing_input = (b64u(json.dumps({"typ": "JWT", "alg": "ES256"}).encode()) + "." +
                     b64u(json.dumps(claims, separators=(",", ":")).encode()))
    der = key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)  # JWT wants raw r||s, not DER
    jwt = signing_input + "." + b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"vapid t={jwt}, k={b64u(_public_bytes(key))}"


def send(subscription: dict, payload: dict, private_key_b64: str, subject: str, urgent=False):
    """Returns HTTP status. 201 = delivered to push service. 404/410 = subscription is dead."""
    body = encrypt(json.dumps(payload).encode(),
                   subscription["keys"]["p256dh"], subscription["keys"]["auth"])
    req = urllib.request.Request(subscription["endpoint"], data=body, method="POST", headers={
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": "86400",
        "Urgency": "high" if urgent else "normal",
        "Authorization": vapid_header(subscription["endpoint"], private_key_b64, subject),
    })
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as e:
        print(f"  push {e.code}: {e.read()[:200]}")
        return e.code
