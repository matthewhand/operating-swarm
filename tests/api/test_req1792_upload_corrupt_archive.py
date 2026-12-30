"""A corrupt or truncated archive upload is a 400, not an unhandled 500.

``upload_blueprint_archive`` only caught ``(ValueError, UnicodeDecodeError)``
and ``(OSError, EOFError)``. ``zipfile.BadZipFile`` and ``tarfile.TarError``
inherit ``Exception`` directly, so a truncated upload escaped the handler, DRF
answered 500, and the ``shutil.rmtree(dest)`` cleanup never ran.

Contracts:
- every codec failure a corrupt archive can raise answers 400 with a message
  that says what was wrong (not a bare 400),
- the half-allocated extraction directory is removed on that path,
- a genuine server fault is still a 500 — the new handler is an allow-list of
  codec errors, not ``except Exception``.
"""

from __future__ import annotations

import base64
import io
import struct
import tarfile
import zipfile

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile


@pytest.fixture
def user_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_USER_DATA_DIR", str(tmp_path))
    (tmp_path / "blueprints").mkdir(parents=True, exist_ok=True)
    return tmp_path / "blueprints"


def _post_archive(client, blueprint_id, filename, data):
    return client.post(
        "/v1/blueprints/upload",
        data={
            "id": blueprint_id,
            "filename": filename,
            "content_b64": base64.b64encode(data).decode(),
        },
        content_type="application/json",
    )


def _deflated_zip(member: str = "blueprint_corrupt.py") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(member, "class Ok:\n    pass\n" * 40)
    return buf.getvalue()


def _zip_payload_offset(raw: bytes) -> int:
    """First byte of the DEFLATE stream of the archive's first local header."""
    sig = raw.find(b"PK\x03\x04")
    name_len = struct.unpack_from("<H", raw, sig + 26)[0]
    extra_len = struct.unpack_from("<H", raw, sig + 28)[0]
    return sig + 30 + name_len + extra_len


# --- the four codec failures, one per real archive shape -------------------------


@pytest.mark.django_db
def test_a_zip_that_is_not_a_zip_is_400(client, user_dir):
    resp = _post_archive(client, "notazip", "notazip.zip", b"this is definitely not a zip")

    assert resp.status_code == 400, resp.content
    error = resp.json()["error"]
    assert "archive" in error.lower()
    assert "zip" in error.lower(), "the 400 must say what was wrong, not just fail"
    assert not (user_dir / "notazip").exists(), "the half-allocated dir must be removed"


@pytest.mark.django_db
def test_a_truncated_zip_is_400(client, user_dir):
    whole = _deflated_zip()
    resp = _post_archive(client, "cutzip", "cutzip.zip", whole[: len(whole) - 6])

    assert resp.status_code == 400, resp.content
    assert "archive" in resp.json()["error"].lower()
    assert not (user_dir / "cutzip").exists()


@pytest.mark.django_db
def test_a_zip_whose_deflate_stream_is_damaged_is_400(client, user_dir):
    # The local header is intact and every declared size still matches, so the
    # CRC check cannot be what catches this: the member fails to inflate.
    raw = bytearray(_deflated_zip())
    raw[_zip_payload_offset(bytes(raw)) + 16] ^= 0xFF
    resp = _post_archive(client, "badstream", "badstream.zip", bytes(raw))

    assert resp.status_code == 400, resp.content
    assert "archive" in resp.json()["error"].lower()
    assert not (user_dir / "badstream").exists()


@pytest.mark.django_db
def test_a_targz_that_is_not_a_tar_is_400(client, user_dir):
    resp = _post_archive(client, "notatar", "notatar.tar.gz", b"nor is this a gzip stream")

    assert resp.status_code == 400, resp.content
    assert "archive" in resp.json()["error"].lower()
    assert not (user_dir / "notatar").exists()


@pytest.mark.django_db
def test_a_truncated_targz_is_400(client, user_dir):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        info = tarfile.TarInfo("blueprint_cut.py")
        payload = b"class Ok:\n    pass\n"
        info.size = len(payload)
        tf.addfile(info, io.BytesIO(payload))
    whole = buf.getvalue()
    resp = _post_archive(client, "cuttar", "cuttar.tar.gz", whole[: len(whole) - 30])

    assert resp.status_code == 400, resp.content
    assert "archive" in resp.json()["error"].lower()
    assert not (user_dir / "cuttar").exists()


@pytest.mark.django_db
def test_a_tar_uploaded_as_a_zip_suffix_is_400(client, user_dir):
    """Suffix decides the codec, so a mismatched pair is a client error too."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        info = tarfile.TarInfo("blueprint_pair.py")
        payload = b"class Ok:\n    pass\n"
        info.size = len(payload)
        tf.addfile(info, io.BytesIO(payload))
    resp = _post_archive(client, "mismatch", "mismatch.zip", buf.getvalue())

    assert resp.status_code == 400, resp.content
    assert "archive" in resp.json()["error"].lower()
    assert not (user_dir / "mismatch").exists()


@pytest.mark.django_db
def test_a_multipart_corrupt_zip_upload_is_400(client, user_dir):
    resp = client.post(
        "/v1/blueprints/upload",
        data={
            "id": "mpbad",
            "file": SimpleUploadedFile("mpbad.zip", b"PK\x03\x04 truncated nonsense"),
        },
        format="multipart",
    )

    assert resp.status_code == 400, resp.content
    assert not (user_dir / "mpbad").exists()


# --- the boundary: a real server fault is still a 500 ---------------------------


@pytest.mark.django_db
def test_a_server_fault_during_extraction_is_still_500(client, monkeypatch):
    """The new handler is an allow-list; it must not relabel a fault as a 400."""
    from swarm.core import blueprint_source

    def _boom(_data, _dest):
        raise RuntimeError("extraction invariant violated")

    monkeypatch.setattr(blueprint_source, "_extract_zip", _boom)
    client.raise_request_exception = False
    resp = _post_archive(client, "boomzip", "boomzip.zip", b"PK\x03\x04")

    assert resp.status_code == 500, resp.content


@pytest.mark.django_db
def test_the_client_error_allow_list_covers_the_codec_families():
    """Guards the tuple itself: a codec added to Python must be named here."""
    import lzma
    import tarfile
    import zipfile
    import zlib

    from swarm.core.blueprint_source import _archive_read_errors

    covered = _archive_read_errors()
    for expected in (
        zipfile.BadZipFile,
        tarfile.TarError,
        tarfile.ReadError,
        tarfile.StreamError,
        zlib.error,
        lzma.LZMAError,
        EOFError,
        OSError,
    ):
        # A codec failure is handled when one of the named classes is a base of
        # it: ``tarfile.ReadError`` is caught *because* ``tarfile.TarError`` is
        # named, not by being named itself.
        assert any(issubclass(expected, named) for named in covered), (
            f"{expected!r} is not in the 400 allow-list"
        )
    # Not a blanket catch-all: a fault that is nobody's client error stays out.
    for not_a_client_error in (RuntimeError, MemoryError, KeyboardInterrupt, SystemExit):
        assert not any(issubclass(not_a_client_error, named) for named in covered)
