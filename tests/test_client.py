import unittest
from unittest.mock import Mock, patch

from mac_ssas.client import SSASClient, SSASConnectionError, QUERY_TIMEOUT, PROBE_TIMEOUT


class ClientSessionTests(unittest.TestCase):
    def client(self):
        return SSASClient("synthetic-server", "synthetic-domain", "synthetic-user", "synthetic-catalog", "synthetic-cube")

    def test_query_without_session_requests_reconnect(self):
        client = self.client()
        for operation in (lambda: client.execute_mdx("SELECT synthetic"),
                          lambda: client.discover("MDSCHEMA_MEASURES")):
            with self.assertRaisesRegex(ConnectionError, "Подключись заново"):
                operation()

    def test_transport_failure_closes_session_and_next_query_is_clear(self):
        client = self.client()
        sock = client.sock = Mock()
        client.ctx, client.session_id = Mock(), "synthetic-session"
        with patch("mac_ssas.client._wire.send_protected_xml", side_effect=OSError(49, "Can't assign requested address")) as send:
            with self.assertRaisesRegex(ConnectionError, "Подключись заново"):
                client.execute_mdx("SELECT synthetic")
            sock.close.assert_called_once()
            self.assertIsNone(client.session_id)
            with self.assertRaisesRegex(ConnectionError, "Подключись заново"):
                client.execute_mdx("SELECT synthetic")
            self.assertEqual(send.call_count, 1)

    def test_begin_session_request_does_not_require_session_id(self):
        client = self.client()
        client.sock, client.ctx = Mock(), Mock()
        with patch("mac_ssas.client._wire.send_protected_xml", return_value=b"synthetic-response"):
            self.assertEqual(client._request(b"synthetic-begin-session"), b"synthetic-response")

    def test_query_timeout_is_restored_after_success_or_xmla_error(self):
        for response in (b"<root/>", b"<root><Error Description='synthetic error'/></root>"):
            client = self.client()
            sock = client.sock = Mock()
            sock.gettimeout.return_value = 30
            client.ctx, client.session_id = Mock(), "synthetic-session"
            with patch("mac_ssas.client._wire.send_protected_xml", return_value=response):
                if b"Error" in response:
                    from mac_ssas.xmla import XMLAError
                    with self.assertRaises(XMLAError):
                        client.execute_mdx("SELECT synthetic")
                else:
                    client.execute_mdx("SELECT synthetic")
            self.assertEqual([call.args[0] for call in sock.settimeout.call_args_list], [QUERY_TIMEOUT, 30])
            self.assertIsNotNone(client.session_id)

    def test_probe_uses_existing_session_and_only_the_selected_cube(self):
        client = self.client()
        sock = client.sock = Mock()
        sock.gettimeout.return_value = 30
        client.ctx, client.session_id = Mock(), "synthetic-session"
        with patch("mac_ssas.client._wire.send_protected_xml", return_value=b"<root><row><CUBE_NAME>synthetic-cube</CUBE_NAME></row></root>") as send:
            client.probe()
        request = send.call_args.args[2]
        self.assertIn(b'MDSCHEMA_CUBES', request)
        self.assertIn(b'SessionId="synthetic-session"', request)
        self.assertIn(b'<CUBE_NAME>synthetic-cube</CUBE_NAME>', request)
        self.assertIn(b'<CATALOG_NAME>synthetic-catalog</CATALOG_NAME>', request)
        self.assertEqual([call.args[0] for call in sock.settimeout.call_args_list], [PROBE_TIMEOUT, 30])
        self.assertIsNotNone(client.last_verified)
        self.assertLess(client.verified_age(), 1)
        self.assertEqual(client.session_id, "synthetic-session")

    def test_probe_failure_closes_session_and_keeps_last_verified_time(self):
        for response, error in ((b'<root/>', None), (b'<root><Error Description="Session expired"/></root>', None),
                                (None, TimeoutError('synthetic timeout'))):
            with self.subTest(response=response, error=error):
                client = self.client()
                sock = client.sock = Mock()
                client.ctx, client.session_id = Mock(), "synthetic-session"
                client._verified()
                last = client.last_verified
                with patch("mac_ssas.client._wire.send_protected_xml", return_value=response, side_effect=error):
                    with self.assertRaisesRegex(SSASConnectionError, "Подключись заново"):
                        client.probe()
                self.assertIsNone(client.sock)
                self.assertIsNone(client.session_id)
                self.assertEqual(client.last_verified, last)
                # The transport handler may already have closed it before probe handles the error.
                sock.close.assert_called_once()

    def test_closed_session_probe_does_not_send_or_authenticate(self):
        client = self.client()
        with patch("mac_ssas.client._wire.send_protected_xml") as send:
            with self.assertRaises(SSASConnectionError):
                client.probe()
        send.assert_not_called()

    def test_successful_report_refreshes_verification_but_xmla_error_does_not(self):
        client = self.client()
        client.sock, client.ctx, client.session_id = Mock(), Mock(), "synthetic-session"
        with patch("mac_ssas.client._wire.send_protected_xml", return_value=b'<root/>'):
            client.execute_mdx('SELECT synthetic')
        last = client.last_verified
        from mac_ssas.xmla import XMLAError
        with patch("mac_ssas.client._wire.send_protected_xml", return_value=b'<root><Error Description="bad query"/></root>'):
            with self.assertRaises(XMLAError):
                client.execute_mdx('SELECT synthetic')
        self.assertEqual(client.last_verified, last)
