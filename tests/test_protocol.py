import contextlib
import io
import struct
import unittest

from mac_ssas import _wire


class Socket:
    def __init__(self, data, fragment=3):
        self.data, self.fragment = data, fragment

    def recv(self, n):
        chunk, self.data = self.data[:min(n, self.fragment)], self.data[min(n, self.fragment):]
        return chunk


class Context:
    def __init__(self):
        self.calls = []

    def wrap(self, plaintext):
        return b"S" * 16 + plaintext

    def unwrap(self, message):
        self.calls.append(message)
        if message[:16] != b"S" * 16:
            raise ValueError("Wrong signature placement")
        return message[16:]


class WireTests(unittest.TestCase):
    def test_dime_padding_and_fragmented_receive(self):
        for length in range(9):
            payload = bytes(range(length))
            packet = _wire.dime_message(payload, 1)
            received = _wire.recv_dime(Socket(packet))
            self.assertEqual(received["data"], payload)
            self.assertEqual(received["options"], b"\x01\0\0\0")
            self.assertEqual(received["content_type"], b"text/xml")
            self.assertEqual(len(packet) % 4, 0)

    def test_multiple_dime_records(self):
        first = bytearray(_wire.dime_message(b"first"))
        first[0] &= ~0x02
        second = bytearray(_wire.dime_message(b"last"))
        second[0] &= ~0x04
        result = _wire.recv_dime(Socket(bytes(first + second)))
        self.assertEqual(result["records"], 2)
        self.assertEqual(result["data"], b"firstlast")

    def test_truncated_transport(self):
        with self.assertRaises(ConnectionError):
            _wire.recv_dime(Socket(_wire.dime_message(b"payload")[:-1]))

    def test_protect_order_and_multiple_unwrap_calls(self):
        ctx = Context()
        first, second = _wire.ssas_protect(ctx, b"first"), _wire.ssas_protect(ctx, b"second")
        self.assertEqual(first, struct.pack("<HH", 5, 16) + b"first" + b"S" * 16)
        with contextlib.redirect_stdout(io.StringIO()):
            result = _wire.ssas_unprotect(ctx, first + second)
        self.assertEqual(result, b"firstsecond")
        self.assertEqual(ctx.calls, [b"S" * 16 + b"first", b"S" * 16 + b"second"])

    def test_bad_security_frames(self):
        for blob in (b"x", struct.pack("<HH", 8, 16) + b"short"):
            with self.assertRaises(RuntimeError):
                _wire.ssas_unprotect(Context(), blob)

    def test_session_xml(self):
        session = b'<Envelope><Header><Session xmlns="urn:schemas-microsoft-com:xml-analysis" SessionId="synthetic-session"/></Header></Envelope>'
        self.assertEqual(_wire.extract_session_id(session), "synthetic-session")
