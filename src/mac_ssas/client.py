import platform
import socket
import threading
import time

from . import _wire
from .xmla import discover_xml, execute_xml, parse_rows, parse_cellset, parse_root

QUERY_TIMEOUT = 120
PROBE_TIMEOUT = 5


class SSASConnectionError(ConnectionError):
    """A failed session must be authenticated again before another request."""


class SSASClient:
    """Single serialized NTLM session. Passwords are never written to disk."""

    def __init__(self, server, domain, username, catalog, cube, port=2383):
        self.server, self.port = server, int(port)
        self.domain, self.username = domain, username
        self.catalog, self.cube = catalog, cube
        self.sock = self.ctx = self.session_id = None
        self.lock = threading.RLock()
        self.last_verified = None
        self.verified_monotonic = None

    def _verified(self):
        self.last_verified, self.verified_monotonic = time.time(), time.monotonic()

    def verified_age(self):
        return None if self.verified_monotonic is None else max(0, time.monotonic() - self.verified_monotonic)

    def connect(self, password):
        with self.lock:
            self.close()
            try:
                self.sock = socket.create_connection((self.server, self.port), timeout=10)
                self.sock.settimeout(30)
                self.ctx = _wire.authenticate(self.sock, password, domain=self.domain,
                    username=self.username, workstation=platform.node().split(".")[0].upper())
                response = self._request(_wire.begin_session_xml())
                parse_root(response)
                self.session_id = _wire.extract_session_id(response)
                if not self.session_id:
                    raise RuntimeError("SSAS did not create a session")
                self._verified()
            except Exception:
                self.close()
                raise

    def close(self):
        with self.lock:
            if self.sock:
                self.sock.close()
            self.sock = self.ctx = self.session_id = None

    def _request(self, xml):
        if not self.sock or not self.ctx:
            raise SSASConnectionError("Сессия SSAS закрыта. Подключись заново.")
        if len(xml) > 65535:
            raise ValueError("Request exceeds the prototype's single-frame limit")
        try:
            return _wire.send_protected_xml(self.sock, self.ctx, xml)
        except OSError as error:
            self.close()
            raise SSASConnectionError(f"Соединение с SSAS прервано ({error}). Подключись заново.") from error
        except Exception:
            self.close()
            raise

    def _require_session(self):
        if not self.sock or not self.ctx or not self.session_id:
            raise SSASConnectionError("Сессия SSAS закрыта. Подключись заново.")

    def discover(self, rowset, **restrictions):
        with self.lock:
            self._require_session()
            request = discover_xml(self.session_id, rowset, self.catalog, restrictions)
            rows = parse_rows(self._request(request))
            self._verified()
            return rows

    def probe(self):
        """Check the cube through this authenticated session, without running a report."""
        with self.lock:
            self._require_session()
            previous_timeout = self.sock.gettimeout()
            self.sock.settimeout(PROBE_TIMEOUT)
            try:
                rows = parse_rows(self._request(discover_xml(self.session_id, "MDSCHEMA_CUBES", self.catalog,
                    {"CATALOG_NAME": self.catalog, "CUBE_NAME": self.cube})))
                if not any(row.get("CUBE_NAME") == self.cube for row in rows):
                    raise SSASConnectionError("Куб больше не доступен в текущей сессии. Подключись заново.")
                self._verified()
            except Exception as error:
                # A timed-out protected exchange cannot safely be reused: NTLM sequence
                # numbers and unread response frames may no longer match.
                self.close()
                raise SSASConnectionError("Не удалось подтвердить связь с кубом. Подключись заново.") from error
            finally:
                if self.sock:
                    self.sock.settimeout(previous_timeout)

    def execute_mdx(self, mdx):
        with self.lock:
            self._require_session()
            previous_timeout = self.sock.gettimeout()
            self.sock.settimeout(QUERY_TIMEOUT)
            try:
                result = parse_cellset(self._request(execute_xml(self.session_id, mdx, self.catalog)))
                self._verified()
                return result
            finally:
                if self.sock:
                    self.sock.settimeout(previous_timeout)
