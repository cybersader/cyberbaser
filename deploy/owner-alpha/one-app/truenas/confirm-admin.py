#!/usr/bin/env python3
"""Host-confirmation wrapper for `cyberbaser publisher admin-setup`.

Runs the target command inside a pseudo-terminal, answers at most one sudo
password prompt from a private file, decodes the printed setup code into a
mode-0600 JSON profile file without printing the code, reports structured
JSON-line events on stdout, and only approves after an explicit decision file
contains the exact Match code for a single waiting device.
"""

from __future__ import annotations

import argparse
import base64
import errno
import fcntl
import hashlib
import json
import os
import pty
import re
import select
import signal
import stat
import struct
import subprocess
import sys
import termios
import time

SETUP_PREFIX = "cyberbaser-setup:v1."
PROFILE_DOMAIN = b"cyberbaser.admin-enrollment.profile.v1\n"
PROFILE_LIMIT = 8192
PROFILE_KEYS = frozenset(
    {
        "installationId",
        "publisher",
        "serverName",
        "origin",
        "nodeId",
        "ticket",
        "relay",
        "kind",
        "ref",
        "expiresAt",
        "policyDigest",
    }
)

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
SUDO_PROMPT_RE = re.compile(
    r"(?:^|\n)(?:\[sudo\]\s+password\s+for\s+[^:\r\n]+:|password(?:\s+for\s+[^:\r\n]+)?:)\s*$",
    re.IGNORECASE,
)
SUDO_FAIL_RE = re.compile(
    r"(?:^|\n)(?:Sorry,\s+try\s+again\.|sudo:\s+\d+\s+incorrect\s+password|Authentication\s+failure)",
    re.IGNORECASE,
)
SETUP_CODE_RE = re.compile(r"^Setup code: (cyberbaser-setup:v1\.[A-Za-z0-9_-]+)\n", re.MULTILINE)
FINGERPRINT_RE = re.compile(r"^Profile fingerprint: ([0-9a-f]{4}(?: [0-9a-f]{4}){3})\n", re.MULTILINE)
DEVICE_BLOCK_RE = re.compile(
    r"^Server: ([^\n]+)\nDevice: ([^\n]+)\n\nMatch code: ([0-9a-f]{4}(?: [0-9a-f]{4}){3})\n\nGenesis fingerprint: ([0-9a-f]{64})\n",
    re.MULTILINE,
)
MATCH_PROMPT = "Enter the exact Match code shown in your plugin to approve: "
APPROVED_LINE = "Approved. Return to your Cyberbaser plugin to finish setup.\n"
ALREADY_CONFIGURED_LINE = "Site 1 is already configured."


def emit(event: str, **fields: object) -> None:
    payload = {"event": event, **fields}
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def fail(reason: str) -> int:
    emit("failed", reason=reason)
    return 1


def parse_unique_json_object(raw_bytes: bytes) -> dict:
    text = raw_bytes.decode("utf-8")

    def hook(pairs: list[tuple[str, object]]) -> dict:
        out: dict = {}
        for key, value in pairs:
            if key in out:
                raise ValueError("duplicate-key")
            out[key] = value
        return out

    parsed = json.loads(text, object_pairs_hook=hook)
    if not isinstance(parsed, dict):
        raise ValueError("not-object")
    return parsed


def decode_and_verify_profile(setup_code: str, expected_fingerprint: str) -> bytes:
    if not setup_code.startswith(SETUP_PREFIX):
        raise ValueError("invalid-setup-code")
    payload = setup_code[len(SETUP_PREFIX) :]
    if not payload or len(payload) > (PROFILE_LIMIT * 8 + 5) // 6:
        raise ValueError("setup-code-too-large")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", payload):
        raise ValueError("invalid-setup-code")
    padded = payload + "=" * ((-len(payload)) % 4)
    raw = base64.urlsafe_b64decode(padded.encode("ascii"))
    # Reject non-canonical base64url encodings.
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") != payload:
        raise ValueError("non-canonical-setup-code")
    if len(raw) > PROFILE_LIMIT:
        raise ValueError("profile-too-large")
    profile = parse_unique_json_object(raw)
    if frozenset(profile.keys()) != PROFILE_KEYS:
        raise ValueError("profile-schema-mismatch")
    digest = hashlib.sha256(PROFILE_DOMAIN + raw).hexdigest()[:16]
    grouped = " ".join(digest[i : i + 4] for i in range(0, 16, 4))
    if grouped != expected_fingerprint:
        raise ValueError("profile-fingerprint-mismatch")
    return raw


def write_private_file(target_path: str, data: bytes) -> None:
    target = os.path.abspath(target_path)
    parent = os.path.dirname(target)
    if not os.path.isdir(parent):
        raise ValueError("profile-dir-missing")
    try:
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ValueError("profile-target-unsafe")
    except FileNotFoundError:
        pass
    tmp_path = os.path.join(parent, f".confirm-admin-{os.getpid()}-{os.urandom(8).hex()}.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        try:
            view = memoryview(data)
            written = 0
            while written < len(data):
                n = os.write(fd, view[written:])
                if n <= 0:
                    raise OSError("short-write")
                written += n
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, target)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def read_password_file(path: str) -> bytearray:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError("password-file-unsafe") from None
        raise ValueError("password-file-unreadable") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("password-file-unsafe")
        if st.st_uid != os.geteuid():
            raise ValueError("password-file-unsafe")
        if (st.st_mode & 0o077) != 0:
            raise ValueError("password-file-permissions")
        if st.st_size == 0 or st.st_size > 4096:
            raise ValueError("password-file-invalid")
        chunks = bytearray()
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            chunks.extend(chunk)
            if len(chunks) > 4096:
                raise ValueError("password-file-invalid")
    finally:
        os.close(fd)
    if chunks.endswith(b"\r\n"):
        del chunks[-2:]
    elif chunks.endswith(b"\n"):
        del chunks[-1:]
    if not chunks or b"\n" in chunks or b"\r" in chunks or b"\x00" in chunks:
        zero_bytes(chunks)
        raise ValueError("password-file-invalid")
    return chunks


def zero_bytes(buf: bytearray | None) -> None:
    if buf is None:
        return
    for i in range(len(buf)):
        buf[i] = 0


def read_decision_file(path: str) -> str | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError:
        raise ValueError("decision-file-unsafe") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 256:
            raise ValueError("decision-file-invalid")
        raw = os.read(fd, 257)
    finally:
        os.close(fd)
    if len(raw) > 256:
        raise ValueError("decision-file-invalid")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("decision-file-invalid") from None
    if text.endswith("\r\n"):
        text = text[:-2]
    elif text.endswith("\n"):
        text = text[:-1]
    return text


def normalize_chunk(raw: bytes) -> str:
    text = raw.decode("utf-8", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return ANSI_RE.sub("", text)


def write_all(fd: int, data: bytes | bytearray) -> None:
    view = memoryview(data)
    written = 0
    while written < len(data):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("pty-write-failed")
        written += n


def terminate_process_group(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        pgid = os.getpgid(proc.pid)
    except OSError:
        pgid = None
    if proc.poll() is None:
        try:
            if pgid is not None:
                os.killpg(pgid, signal.SIGTERM)
            else:
                proc.terminate()
        except OSError:
            pass
        deadline = time.monotonic() + 2.0
        while proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
    if proc.poll() is None:
        try:
            if pgid is not None:
                os.killpg(pgid, signal.SIGKILL)
            else:
                proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=2.0)
    except Exception:
        pass
    # Also ensure any surviving descendant in the process group is gone.
    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass


def parse_args(argv: list[str]) -> tuple[argparse.Namespace, list[str]]:
    if "--" not in argv:
        raise ValueError("missing-command-separator")
    sep = argv.index("--")
    opt_argv = argv[:sep]
    cmd_argv = argv[sep + 1 :]
    if not cmd_argv:
        raise ValueError("missing-command")

    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--password-file", default=None)
    parser.add_argument("--profile-out", required=True)
    parser.add_argument("--decision-file", required=True)
    parser.add_argument("--timeout", type=float, default=900.0)
    try:
        args = parser.parse_args(opt_argv)
    except SystemExit:
        raise ValueError("invalid-arguments") from None
    if not (args.timeout > 0):
        raise ValueError("invalid-arguments")
    profile_parent = os.path.dirname(os.path.abspath(args.profile_out))
    if not os.path.isdir(profile_parent):
        raise ValueError("profile-dir-missing")
    return args, cmd_argv


def run(argv: list[str]) -> int:
    try:
        args, cmd_argv = parse_args(argv)
    except ValueError as exc:
        return fail(str(exc))

    password_buf: bytearray | None = None
    if args.password_file is not None:
        try:
            password_buf = read_password_file(args.password_file)
        except ValueError as exc:
            return fail(str(exc))

    master_fd: int | None = None
    slave_fd: int | None = None
    proc: subprocess.Popen | None = None

    def handle_signal(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt()

    prev_term = signal.signal(signal.SIGTERM, handle_signal)
    prev_int = signal.signal(signal.SIGINT, handle_signal)

    try:
        master_fd, slave_fd = pty.openpty()
        # Wide PTY avoids line-wrapping of setup codes or prompts.
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 4096, 0, 0))

        def setup_child_tty() -> None:
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

        try:
            proc = subprocess.Popen(
                cmd_argv,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                close_fds=True,
                preexec_fn=setup_child_tty,
            )
        except OSError:
            return fail("spawn-failed")
        finally:
            os.close(slave_fd)
            slave_fd = None

        deadline = time.monotonic() + args.timeout
        buf = ""
        password_sent = False
        ready_emitted = False
        setup_code: str | None = None
        fingerprint: str | None = None
        post_ready_offset = 0
        prompt_seen = False
        waiting_match: str | None = None
        decision_sent = False
        approved_seen = False
        eof = False
        empty_decision_seen_at: float | None = None

        while True:
            now = time.monotonic()
            if now >= deadline:
                return fail("timeout")

            wait_slice = min(0.05, max(0.0, deadline - now))
            if not eof:
                readable, _, _ = select.select([master_fd], [], [], wait_slice)
                if readable:
                    try:
                        chunk = os.read(master_fd, 8192)
                    except OSError as exc:
                        if exc.errno == errno.EIO:
                            chunk = b""
                        else:
                            return fail("pty-read-failed")
                    if not chunk:
                        eof = True
                    else:
                        buf += normalize_chunk(chunk)
                        if len(buf) > 262_144:
                            return fail("output-limit-exceeded")
            else:
                time.sleep(wait_slice)

            # Check sudo failure before ready state.
            if not ready_emitted:
                if SUDO_FAIL_RE.search(buf):
                    return fail("wrong-password")
                if ALREADY_CONFIGURED_LINE in buf:
                    return fail("already-configured")
                if SUDO_PROMPT_RE.search(buf):
                    if password_sent:
                        return fail("wrong-password")
                    if password_buf is None:
                        return fail("password-required")
                    payload = bytes(password_buf) + b"\n"
                    zero_bytes(password_buf)
                    password_buf = None
                    try:
                        write_all(master_fd, payload)
                    finally:
                        payload = b""
                    password_sent = True
                    # Clear buffer up to this prompt so the same prompt cannot match twice.
                    buf = ""
                    continue

                if setup_code is None:
                    m_code = SETUP_CODE_RE.search(buf)
                    if m_code:
                        setup_code = m_code.group(1)
                if fingerprint is None:
                    m_fp = FINGERPRINT_RE.search(buf)
                    if m_fp:
                        fingerprint = m_fp.group(1)
                if setup_code is not None and fingerprint is not None:
                    try:
                        profile_bytes = decode_and_verify_profile(setup_code, fingerprint)
                        write_private_file(args.profile_out, profile_bytes)
                    except Exception as exc:
                        reason = str(exc) if isinstance(exc, ValueError) else "profile-write-failed"
                        return fail(reason)
                    # Drop the setup code from memory and buffer immediately.
                    setup_code = None
                    ready_emitted = True
                    emit("ready", fingerprint=fingerprint)
                    m_fp = FINGERPRINT_RE.search(buf)
                    post_ready_offset = m_fp.end() if m_fp else len(buf)
                    buf = buf[post_ready_offset:]
                    post_ready_offset = 0

            if ready_emitted and not prompt_seen:
                prompt_idx = buf.find(MATCH_PROMPT)
                if prompt_idx != -1:
                    prompt_seen = True
                    device_section = buf[:prompt_idx]
                    devices = [
                        {
                            "server": m.group(1),
                            "device": m.group(2),
                            "match": m.group(3),
                        }
                        for m in DEVICE_BLOCK_RE.finditer(device_section)
                    ]
                    if not devices:
                        return fail("no-device")
                    for dev in devices:
                        emit("device", server=dev["server"], device=dev["device"], match=dev["match"])
                    if len(devices) > 1:
                        return fail("multiple-devices")
                    waiting_match = devices[0]["match"]
                    buf = buf[prompt_idx + len(MATCH_PROMPT) :]

            if prompt_seen and not decision_sent:
                if proc.poll() is not None or eof:
                    return fail("child-exited-early")
                try:
                    decision = read_decision_file(args.decision_file)
                except ValueError as exc:
                    return fail(str(exc))
                if decision is not None:
                    if decision == "":
                        if empty_decision_seen_at is None:
                            empty_decision_seen_at = time.monotonic()
                            continue
                        if time.monotonic() - empty_decision_seen_at < 0.05:
                            continue
                        return fail("decision-mismatch")
                    if decision != waiting_match:
                        return fail("decision-mismatch")
                    write_all(master_fd, (decision + "\n").encode("utf-8"))
                    decision_sent = True

            if decision_sent and not approved_seen:
                if APPROVED_LINE in buf:
                    approved_seen = True

            if eof or proc.poll() is not None:
                # Drain any remaining bytes from PTY before checking final status.
                if not eof:
                    while True:
                        r, _, _ = select.select([master_fd], [], [], 0.05)
                        if not r:
                            break
                        try:
                            chunk = os.read(master_fd, 8192)
                        except OSError:
                            break
                        if not chunk:
                            break
                        buf += normalize_chunk(chunk)
                    eof = True
                if decision_sent and APPROVED_LINE in buf:
                    approved_seen = True
                try:
                    rc = proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    return fail("child-hung")
                if approved_seen and rc == 0:
                    emit("approved")
                    return 0
                if not ready_emitted:
                    if SUDO_FAIL_RE.search(buf):
                        return fail("wrong-password")
                    if ALREADY_CONFIGURED_LINE in buf:
                        return fail("already-configured")
                    return fail("child-exited-early")
                if not prompt_seen:
                    return fail("child-exited-early")
                return fail("approval-failed")
    except KeyboardInterrupt:
        return fail("interrupted")
    except Exception:
        return fail("unexpected-error")
    finally:
        zero_bytes(password_buf)
        terminate_process_group(proc)
        if slave_fd is not None:
            try:
                os.close(slave_fd)
            except OSError:
                pass
        if master_fd is not None:
            try:
                os.close(master_fd)
            except OSError:
                pass
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
