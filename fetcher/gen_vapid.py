"""Run once on your laptop to create your VAPID key pair.

    python fetcher/gen_vapid.py

Needs `cryptography`:  on Arch ->  sudo pacman -S python-cryptography
Then put both values in GitHub repo secrets. Never commit the private key.
"""
from cryptography.hazmat.primitives.asymmetric import ec

from webpush import _public_bytes, b64u

key = ec.generate_private_key(ec.SECP256R1())
print("VAPID_PUBLIC_KEY  =", b64u(_public_bytes(key)))
print("VAPID_PRIVATE_KEY =", b64u(key.private_numbers().private_value.to_bytes(32, "big")))
