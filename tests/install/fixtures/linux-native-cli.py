"""Minimal x86_64 ELF that creates a marker and reports a Claude version."""
from pathlib import Path
import struct


def native_cli(file, version, marker):
    code = bytearray()
    references = []

    def address(prefix, label):
        code.extend(bytes.fromhex(prefix))
        references.append((len(code), label))
        code.extend(bytes(4))

    # open(marker, O_WRONLY|O_CREAT|O_TRUNC, 0600), close(fd).
    code.extend(bytes.fromhex("b802000000"))
    address("488d3d", "marker")
    code.extend(bytes.fromhex("be41020000ba800100000f054889c7b8030000000f05"))
    message = (version + " (Claude Code)\n").encode()
    code.extend(bytes.fromhex("b801000000bf01000000"))
    address("488d35", "message")
    code.extend(b"\xba" + struct.pack("<I", len(message)))
    code.extend(bytes.fromhex("0f0531ffb83c0000000f05"))
    labels = {"message": len(code)}
    code.extend(message)
    labels["marker"] = len(code)
    code.extend(str(marker).encode() + b"\0")
    for offset, label in references:
        code[offset:offset + 4] = struct.pack("<i", labels[label] - offset - 4)
    header = b"\x7fELF" + bytes([2, 1, 1, 0]) + bytes(8)
    header += struct.pack("<HHIQQQIHHHHHH", 2, 62, 1, 0x400078, 64, 0, 0, 64, 56, 1, 0, 0, 0)
    segment = struct.pack("<IIQQQQQQ", 1, 5, 0, 0x400000, 0x400000, 120 + len(code), 120 + len(code), 0x1000)
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(header + segment + code)
    file.chmod(0o755)
