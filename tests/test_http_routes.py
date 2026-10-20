import io
import json
import unittest
import threading
from unittest.mock import Mock, patch

from mac_ssas.server import Service, make_handler
from mac_ssas.client import SSASClient, SSASConnectionError
from mac_ssas.report import demo_metadata


class MemorySocket:
    def __init__(self, request):
        self.request = request
        self.response = bytearray()

    def makefile(self, *args, **kwargs):
        return io.BytesIO(self.request)

    def sendall(self, data):
        self.response.extend(data)


class HTTPRouteTests(unittest.TestCase):
    def setUp(self):
        self.service = Service(True)
        self.handler = make_handler(self.service, 18785)

    def request(self, target, method="GET", data=None):
        body = json.dumps(data).encode() if data is not None else b""
        headers = [f"{method} {target} HTTP/1.1", "Host: localhost:18785", "Connection: close"]
        if method == "POST":
            headers.extend(["Content-Type: application/json", f"Content-Length: {len(body)}",
                            f"X-OLAP-Token: {self.service.token}", "Origin: https://localhost:18785"])
        sock = MemorySocket(("\r\n".join(headers) + "\r\n\r\n").encode() + body)
        self.handler(sock, ("127.0.0.1", 12345), object())
        head, result = bytes(sock.response).split(b"\r\n\r\n", 1)
        return int(head.split(b" ")[1]), head, result

    def test_exact_excel_taskpane_url(self):
        status, headers, body = self.request("/?_host_Info=Excel$Mac$16.01$ru-RU$$$$0")
        self.assertEqual(status, 200)
        self.assertIn(b"text/html", headers)
        self.assertIn(b"<title>Mac SSAS</title>", body)
        self.assertNotIn(b"__API_TOKEN__", body)

    def test_index_page_with_office_parameters(self):
        self.assertEqual(self.request("/index.html?_host_Info=Excel%24Mac%24ru-RU")[0], 200)

    def test_desktop_theme_is_injected_without_exposing_settings_or_credentials(self):
        self.service.appearance = "dark"
        _, _, body = self.request("/")
        self.assertIn(b'name="olap-appearance" content="dark"', body)
        self.assertNotIn(b"__DEFAULT_APPEARANCE__", body)

    def test_assets_with_cache_parameters(self):
        for target, mime in (("/app.js?v=1", b"text/javascript"),
                             ("/pivot.js?v=1", b"text/javascript"),
                             ("/connection.js?v=1", b"text/javascript"),
                             ("/style.css?v=1", b"text/css"),
                             ("/icon-32.png?v=1", b"image/png")):
            with self.subTest(target=target):
                status, headers, body = self.request(target)
                self.assertEqual(status, 200)
                self.assertIn(mime, headers)
                self.assertTrue(body)

    def test_health_with_parameters(self):
        status, _, body = self.request("/health?check=1")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["mode"], "excel")

    def test_api_path_with_parameters(self):
        status, _, body = self.request("/api/metadata?request=1", "POST", {})
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["demo"])
        self.assertEqual(json.loads(body)["fields"], [])
        self.assertEqual(json.loads(body)["connection_state"], "unconfigured")

    def test_closed_session_returns_reconnect_code(self):
        self.service.client = SSASClient("synthetic-server", "synthetic-domain", "synthetic-user", "synthetic-catalog", "synthetic-cube")
        self.service.metadata = {**demo_metadata(), "demo": False}
        status, _, body = self.request("/api/query", "POST", {"measures": ["[Measures].[Показы]"]})
        self.assertEqual(status, 400)
        result = json.loads(body)
        self.assertEqual(result["code"], "ssas_disconnected")
        self.assertIn("Подключись заново", result["error"])
        self.assertNotIn("NoneType", result["error"])

    def test_unknown_path_still_returns_404(self):
        self.assertEqual(self.request("/missing?_host_Info=Excel$Mac")[0], 404)

    def test_query_cannot_select_another_file(self):
        status, _, body = self.request("/?file=../../.runtime/localhost.key")
        self.assertEqual(status, 200)
        self.assertIn(b"<title>Mac SSAS</title>", body)
        self.assertNotIn(b"PRIVATE KEY", body)

    def test_connection_identity_is_returned_without_authentication_data(self):
        client = SSASClient("synthetic-server", "synthetic-domain", "synthetic-user", "catalog", "cube")
        client.connect = Mock()
        with patch("mac_ssas.server.SSASClient", return_value=client), patch("mac_ssas.server.live_metadata", return_value={"demo": False}):
            status, _, body = self.request("/api/connect", "POST", {"server":"synthetic-server", "port":2383,
                "domain":"synthetic-domain", "username":"synthetic-user", "catalog":"catalog", "cube":"cube", "password":"synthetic-secret"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["connection"], {"server":"synthetic-server", "port":2383})
        self.assertNotIn(b"synthetic-secret", body)
        self.assertNotIn(b"synthetic-user", body)

    def test_demo_is_explicitly_not_a_live_connection(self):
        developer_service = Service(False)
        self.assertEqual(developer_service.connection_status(), {'state': 'demo', 'identity': {'demo': True}})

    def test_application_starts_without_creating_a_demo_cube(self):
        with patch('mac_ssas.server.demo_metadata') as synthetic:
            service = Service(True)
            self.assertEqual(service.handle('/api/metadata', {})['fields'], [])
            self.assertEqual(service.metadata['cube'], '')
            self.assertEqual(service.metadata['years'], [])
            synthetic.assert_not_called()
        status, _, body = self.request('/api/connection', 'POST', {})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'state': 'unconfigured', 'identity': {'unconfigured': True}})

    def test_unconfigured_requests_cannot_generate_synthetic_reports_or_filters(self):
        for endpoint in ('/api/query', '/api/pivot', '/api/members'):
            with self.subTest(endpoint=endpoint):
                status, _, body = self.request(endpoint, 'POST', {})
                self.assertEqual(status, 400)
                self.assertEqual(json.loads(body)['code'], 'ssas_closed')
                self.assertNotIn(b'"table"', body)
                self.assertNotIn(b'"members"', body)

    def test_failed_first_signin_keeps_the_initial_empty_state(self):
        with patch('mac_ssas.server.SSASClient') as factory:
            factory.return_value.connect.side_effect = SSASConnectionError('Synthetic sign-in failure')
            status, _, _ = self.request('/api/connect', 'POST', {"server":"server", "port":2383,
                "domain":"domain", "username":"user", "catalog":"catalog", "cube":"cube", "password":"synthetic-secret"})
        self.assertEqual(status, 400)
        self.assertEqual(self.service.metadata_response()['connection_state'], 'unconfigured')
        self.assertEqual(self.service.metadata['fields'], [])
        self.assertFalse(self.service.metadata['demo'])

    def live_client(self):
        client = self.service.client = SSASClient('server', 'domain', 'user', 'catalog', 'cube')
        client.sock, client.ctx, client.session_id = Mock(), Mock(), 'session'
        return client

    def test_status_checks_an_idle_authenticated_session_and_reports_identity(self):
        client = self.live_client()
        client.probe = Mock(side_effect=client._verified)
        status, _, body = self.request('/api/connection', 'POST', {})
        result = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(result['state'], 'connected')
        self.assertEqual(result['identity'], {'demo': False, 'server': 'server', 'port': 2383, 'catalog': 'catalog', 'cube': 'cube'})
        self.assertLess(result['age_seconds'], 1)
        self.assertNotIn(b'"user"', body)
        self.assertNotIn(b'"domain"', body)
        self.assertNotIn(b'"session"', body)
        client.probe.assert_called_once()
        # Other panes reuse a recent successful XMLA response; the manual button forces a probe.
        self.request('/api/connection', 'POST', {})
        client.probe.assert_called_once()
        self.request('/api/connection', 'POST', {'force': True})
        self.assertEqual(client.probe.call_count, 2)

    def test_status_rechecks_stale_activity_and_never_reuses_a_closed_session(self):
        client = self.live_client()
        client._verified()
        client.verified_monotonic -= 20
        client.probe = Mock(side_effect=client._verified)
        self.assertEqual(self.service.connection_status()['state'], 'connected')
        client.probe.assert_called_once()
        last = client.last_verified
        client.close()
        result = self.service.connection_status()
        self.assertEqual(result['state'], 'disconnected')
        self.assertEqual(result['checked_at'], last)
        client.probe.assert_called_once()

    def test_transport_failure_is_visible_without_erasing_metadata(self):
        client = self.live_client()
        client._verified()
        client.verified_monotonic -= 20
        metadata = self.service.metadata
        def fail():
            client.close()
            raise SSASConnectionError('synthetic failure')
        client.probe = fail
        self.assertEqual(self.service.connection_status()['state'], 'disconnected')
        self.assertIs(self.service.metadata, metadata)

    def test_busy_query_returns_immediately_without_another_ntlm_exchange(self):
        client = self.live_client()
        client.probe = Mock()
        locked, release = threading.Event(), threading.Event()
        def query():
            with self.service.lock:
                locked.set()
                release.wait(2)
        thread = threading.Thread(target=query)
        thread.start()
        try:
            self.assertTrue(locked.wait(1))
            self.assertEqual(self.service.handle('/api/connection', {}), {'state': 'busy'})
            client.probe.assert_not_called()
        finally:
            release.set()
            thread.join(2)

    def test_explicit_disconnect_closes_socket_keeps_metadata_and_is_idempotent(self):
        client = self.live_client()
        sock = client.sock
        self.service.metadata = {"demo": False, "cube": "cube", "catalog": "catalog", "fields": [{"id": "field"}]}
        self.service.member_cache["cached"] = ["value"]
        status, _, body = self.request('/api/disconnect', 'POST', {})
        result = json.loads(body)
        self.assertEqual(status, 200)
        self.assertFalse(result['demo'])
        self.assertEqual(result['connection_state'], 'idle')
        self.assertEqual(result['fields'], [{"id": "field"}])
        self.assertTrue(result['disconnect_available'])
        self.assertIsNone(client.sock)
        self.assertIsNone(client.ctx)
        self.assertIsNone(client.session_id)
        sock.close.assert_called_once()
        self.assertEqual(self.service.member_cache, {})
        self.assertEqual(self.request('/api/disconnect', 'POST', {})[0], 200)

    def test_disconnected_requests_never_fall_back_to_demo_data(self):
        self.live_client()
        self.request('/api/disconnect', 'POST', {})
        for endpoint in ('/api/query', '/api/pivot', '/api/members'):
            with self.subTest(endpoint=endpoint):
                status, _, body = self.request(endpoint, 'POST', {})
                self.assertEqual(status, 400)
                self.assertEqual(json.loads(body)['code'], 'ssas_closed')
                self.assertNotIn(b'"table"', body)

    def test_manual_disconnect_is_idle_without_probing_and_survives_pane_reload(self):
        client = self.live_client()
        client.probe = Mock()
        self.request('/api/disconnect', 'POST', {})
        result = self.service.connection_status(force=True)
        self.assertEqual(result['state'], 'idle')
        self.assertEqual(result['identity']['server'], 'server')
        client.probe.assert_not_called()
        self.assertEqual(json.loads(self.request('/api/metadata', 'POST', {})[2])['connection_state'], 'idle')
        self.assertEqual(self.request('/health')[0], 200)

    def test_reconnection_clears_manual_disconnect_but_failed_signin_does_not(self):
        self.live_client()
        self.request('/api/disconnect', 'POST', {})
        body = {"server":"server", "port":2383, "domain":"domain", "username":"user", "catalog":"catalog", "cube":"cube", "password":"synthetic-secret"}
        with patch('mac_ssas.server.SSASClient') as factory:
            factory.return_value.connect.side_effect = SSASConnectionError('Synthetic sign-in failure')
            self.assertEqual(self.request('/api/connect', 'POST', dict(body))[0], 400)
        self.assertEqual(self.service.connection_status()['state'], 'idle')
        candidate = SSASClient('server', 'domain', 'user', 'catalog', 'cube')
        candidate.connect = Mock()
        with patch('mac_ssas.server.SSASClient', return_value=candidate), patch('mac_ssas.server.live_metadata', return_value={'demo':False}):
            status, _, response = self.request('/api/connect', 'POST', body)
        self.assertEqual(status, 200)
        self.assertIsNone(json.loads(response)['connection_state'])
        self.assertFalse(self.service.user_disconnected)

    def test_disabled_demo_endpoint_does_not_close_a_live_session(self):
        client = self.live_client()
        sock = client.sock
        self.assertEqual(self.request('/api/demo', 'POST', {})[0], 400)
        self.assertIs(self.service.client, client)
        self.assertIs(client.sock, sock)
        sock.close.assert_not_called()
        self.assertFalse(self.service.user_disconnected)
