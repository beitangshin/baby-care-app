"""Decrypt the private Render secrets archive created for baby-care.

Usage:
  python tools/decrypt-render-secrets.py GravidRecipeMaster-render-secrets.zip.enc

The password is prompted without echo. The decrypted ZIP is written next to the
archive; it contains render-secrets.env. Delete both decrypted files after use.
"""
from __future__ import annotations

import getpass
import hashlib
import pathlib
import sys

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes


MAGIC = b"BCRS1"
AAD = b"baby-care-render-secrets-v1"


def decrypt(archive_path: pathlib.Path, password: str) -> pathlib.Path:
    blob = archive_path.read_bytes()
    if not blob.startswith(MAGIC) or len(blob) < len(MAGIC) + 16 + 12:
        raise ValueError("Not a valid baby-care Render secrets archive")
    offset = len(MAGIC)
    salt = blob[offset : offset + 16]
    offset += 16
    nonce = blob[offset : offset + 12]
    ciphertext = blob[offset + 12 :]
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(), length=32, salt=salt, iterations=600_000
    )
    key = kdf.derive(password.encode("utf-8"))
    plaintext = AESGCM(key).decrypt(nonce, ciphertext, AAD)
    output = archive_path.with_suffix("")
    output.write_bytes(plaintext)
    return output


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(f"Usage: {sys.argv[0]} ARCHIVE.zip.enc")
    archive = pathlib.Path(sys.argv[1])
    try:
        output = decrypt(archive, getpass.getpass("Archive password: "))
    except Exception as exc:
        raise SystemExit(f"Unable to decrypt archive: {exc}") from exc
    print(f"Decrypted ZIP: {output}")
    print("Delete the decrypted ZIP after entering the environment variables.")
