"""Wire routines preserved from ssas_mdx15.py; only auth configuration is parameterized."""
import socket
import struct
import base64
import re
import hashlib
import xml.etree.ElementTree as ET
from Crypto.Hash import MD4

_original_hashlib_new = hashlib.new
def hashlib_new_with_md4(name, data=b"", **kwargs):
    if name.lower() == "md4":
        return MD4.new(data=data)

    return _original_hashlib_new(name, data, **kwargs)

hashlib.new = hashlib_new_with_md4
from ntlm_auth.ntlm import NtlmContext

def pad4(data):
    return data + b"\x00" * ((4 - len(data) % 4) % 4)

def dime_message(data, options_byte=0x00, content_type=b"text/xml"):
    first = 0x0E
    second = 0x10

    options = bytes([
        options_byte,
        0x00,
        0x00,
        0x00,
    ])

    header = struct.pack(
        "!BBHHHI",
        first,
        second,
        len(options),
        0,
        len(content_type),
        len(data),
    )

    return (
        header
        + pad4(options)
        + pad4(content_type)
        + pad4(data)
    )

def recv_exact(sock, length):
    result = bytearray()

    while len(result) < length:
        chunk = sock.recv(length - len(result))

        if not chunk:
            raise ConnectionError(
                "Connection closed by server"
            )

        result.extend(chunk)

    return bytes(result)

def recv_dime_record(sock):
    header = recv_exact(sock, 12)

    (
        first,
        second,
        options_len,
        id_len,
        type_len,
        data_len
    ) = struct.unpack(
        "!BBHHHI",
        header
    )

    options_pad = (options_len + 3) & ~3
    id_pad = (id_len + 3) & ~3
    type_pad = (type_len + 3) & ~3
    data_pad = (data_len + 3) & ~3

    options_raw = (
        recv_exact(sock, options_pad)
        if options_pad else b""
    )

    id_raw = (
        recv_exact(sock, id_pad)
        if id_pad else b""
    )

    type_raw = (
        recv_exact(sock, type_pad)
        if type_pad else b""
    )

    data_raw = (
        recv_exact(sock, data_pad)
        if data_pad else b""
    )

    return {
        "first": first,
        "second": second,
        "options": options_raw[:options_len],
        "id": id_raw[:id_len],
        "content_type": type_raw[:type_len],
        "data": data_raw[:data_len],
    }

def recv_dime(sock):
    records = []

    while True:
        record = recv_dime_record(sock)
        records.append(record)

        # ME = Message End
        if record["first"] & 0x02:
            break

    return {
        "options": records[0]["options"],
        "content_type": records[0]["content_type"],
        "data": b"".join(
            r["data"]
            for r in records
        ),
        "records": len(records),
    }

def auth_xml(token):
    token64 = base64.b64encode(
        token
    ).decode("ascii")

    xml = f"""<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
<soap:Body>
<Authenticate xmlns="http://schemas.microsoft.com/analysisservices/2003/ext">
<SspiHandshake>{token64}</SspiHandshake>
</Authenticate>
</soap:Body>
</soap:Envelope>"""

    return xml.encode("utf-8")

def extract_sspi(xml):
    match = re.search(
        rb"<SspiHandshake>(.*?)</SspiHandshake>",
        xml,
        re.S,
    )

    if not match:
        raise RuntimeError(
            "SspiHandshake not found"
        )

    encoded = re.sub(
        rb"\s+",
        b"",
        match.group(1),
    )

    return base64.b64decode(encoded)

def authenticate(sock, password, *, domain, username, workstation):
    ctx = NtlmContext(
        username,
        password,
        domain,
        workstation=workstation,
        ntlm_compatibility=3,
    )

    print("Sending NTLM Type 1...")

    type1 = ctx.step()

    sock.sendall(
        dime_message(
            auth_xml(type1),
            0x00,
        )
    )

    response1 = recv_dime(sock)

    challenge = extract_sspi(
        response1["data"]
    )

    print("Received NTLM Type 2.")

    type3 = ctx.step(
        challenge
    )

    print("Sending NTLM Type 3...")

    sock.sendall(
        dime_message(
            auth_xml(type3),
            0x01,
        )
    )

    response2 = recv_dime(sock)

    text = response2["data"].decode(
        "utf-8",
        errors="replace",
    )

    if "AuthenticateResponse" not in text:
        print(text)

        raise RuntimeError(
            "Authentication failed"
        )

    print("Authentication OK.")

    return ctx

def ssas_protect(ctx, plaintext):
    wrapped = ctx.wrap(
        plaintext
    )

    # ntlm-auth:
    # signature + encrypted data
    signature = wrapped[:16]
    encrypted = wrapped[16:]

    # SSAS wire format:
    # encrypted length
    # signature length
    # encrypted data
    # signature

    header = struct.pack(
        "<HH",
        len(encrypted),
        len(signature),
    )

    return (
        header
        + encrypted
        + signature
    )

def ssas_unprotect(ctx, blob):
    """
    SSAS может вернуть несколько защищённых блоков подряд:

        uint16 data_len
        uint16 sig_len
        encrypted_data
        signature
    """

    offset = 0
    plaintext_parts = []
    frame_number = 0

    while offset < len(blob):
        frame_number += 1

        if len(blob) - offset < 4:
            raise RuntimeError(
                f"Trailing bytes after SSAS security frame: "
                f"{len(blob) - offset}"
            )

        data_len, sig_len = struct.unpack(
            "<HH",
            blob[offset:offset + 4]
        )

        frame_start = offset
        offset += 4

        required = data_len + sig_len

        if len(blob) - offset < required:
            raise RuntimeError(
                f"Incomplete SSAS security frame #{frame_number}: "
                f"data_len={data_len}, "
                f"sig_len={sig_len}, "
                f"available={len(blob) - offset}"
            )

        encrypted = blob[
            offset:
            offset + data_len
        ]

        offset += data_len

        signature = blob[
            offset:
            offset + sig_len
        ]

        offset += sig_len

        print(
            f"SSAS response frame #{frame_number}: "
            f"offset={frame_start}, "
            f"encrypted={data_len}, "
            f"signature={sig_len}"
        )

        plaintext = ctx.unwrap(
            signature + encrypted
        )

        plaintext_parts.append(
            plaintext
        )

    result = b"".join(
        plaintext_parts
    )

    print(
        f"SSAS response frames total: {frame_number}"
    )

    print(
        f"Unprotected total bytes: {len(result)}"
    )

    return result

def send_protected_xml(sock, ctx, xml):
    protected = ssas_protect(
        ctx,
        xml
    )

    sock.sendall(
        dime_message(
            protected,
            0x01,
            b"text/xml",
        )
    )

    response = recv_dime(
        sock
    )

    return ssas_unprotect(
        ctx,
        response["data"],
    )

def begin_session_xml():
    xml = (
        '<Envelope '
        'xmlns="http://schemas.xmlsoap.org/soap/envelope/">\r\n'

        '<Header>\r\n'

        '<BeginSession '
        'soap:mustUnderstand="1" '
        'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" '
        'xmlns="urn:schemas-microsoft-com:xml-analysis" />\r\n'

        '<Version '
        'Sequence="100" '
        'xmlns="http://schemas.microsoft.com/'
        'analysisservices/2003/engine/2" />\r\n'

        '</Header>\r\n'

        '<Body>\r\n'

        '<Execute '
        'xmlns="urn:schemas-microsoft-com:xml-analysis">\r\n'

        '<Command>'
        '<Statement />'
        '</Command>\r\n'

        '<Properties>'
        '<PropertyList>'
        '<LocaleIdentifier>1033</LocaleIdentifier>'
        '</PropertyList>'
        '</Properties>\r\n'

        '</Execute>\r\n'

        '</Body>\r\n'
        '</Envelope>'
    )

    return (
        b"\xef\xbb\xbf"
        + xml.encode("utf-8")
    )

def extract_session_id(xml_data):
    root = ET.fromstring(
        xml_data
    )

    for element in root.iter():
        if (
            element.tag.endswith("}Session")
            or element.tag == "Session"
        ):
            session_id = element.attrib.get(
                "SessionId"
            )

            if session_id:
                return session_id

    return None

def local_name(tag):
    if "}" in tag:
        return tag.rsplit(
            "}",
            1,
        )[1]

    return tag
