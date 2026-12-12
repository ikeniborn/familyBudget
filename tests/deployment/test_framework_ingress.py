"""Ensure the production file provider retains the reviewed route behavior."""

from pathlib import Path
import sys
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy/framework-prod"
sys.path.insert(0, str(DEPLOY))
TEMPLATE = (ROOT / "traefik/conf.d/app.yml.tmpl").read_text()


class IngressTests(unittest.TestCase):
    def setUp(self):
        from render_ingress import render
        self.render = render

    def test_exact_host_and_internal_references(self):
        source = yaml.safe_load(TEMPLATE.replace("{{DOMAIN}}", "fb.ikeniborn.ru"))["http"]
        result = self.render(TEMPLATE, "192.0.2.10", 18443)["http"]
        self.assertEqual(len(result["routers"]), 4)
        for group, objects in source.items():
            self.assertEqual({"fb-prod-" + name for name in objects}, set(result[group]))
        for name, router in source["routers"].items():
            current = result["routers"]["fb-prod-" + name]
            self.assertEqual(current, dict(router, service="fb-prod-" + router["service"],
                                          middlewares=["fb-prod-" + m for m in router["middlewares"]]))
            self.assertIn(current["service"], result["services"])
            for middleware in current["middlewares"]:
                self.assertIn(middleware, result["middlewares"])
        for name, config in source["middlewares"].items():
            self.assertEqual(config, result["middlewares"]["fb-prod-" + name])
        limit = result["middlewares"]["fb-prod-request-body-limit"]
        self.assertEqual(limit["buffering"]["maxRequestBodyBytes"], 20 * 1024 * 1024)

    def test_mutual_tls_and_timeouts(self):
        result = self.render(TEMPLATE, "192.168.22.1", 18443)["http"]
        self.assertEqual(len(result["serversTransports"]), 2)
        for service in result["services"].values():
            backend = service["loadBalancer"]
            self.assertEqual(backend["servers"], [{"url": "https://192.168.22.1:18443"}])
            transport = result["serversTransports"][backend["serversTransport"]]
            self.assertEqual(transport["serverName"], "familybudget.internal")
            self.assertFalse(transport.get("insecureSkipVerify"))
            self.assertEqual(transport["rootCAs"], ["/conf.d/fb-ca.pem"])
            self.assertEqual(transport["certificates"], [{"certFile": "/conf.d/fb-client.pem",
                                                         "keyFile": "/conf.d/fb-client.key"}])
        ws = result["serversTransports"]["fb-prod-websocket-transport"]
        self.assertEqual(ws["forwardingTimeouts"]["responseHeaderTimeout"], "86400s")

    def test_invalid_destinations(self):
        for addr, port in (("bad/host", 10443), ("0.0.0.0", 443), ("127.0.0.1", 10443),
                           ("8.8.8.8", 10443), ("192.168.2.2", 0), ("192.168.2.2", 65536)):
            with self.assertRaises(ValueError):
                self.render(TEMPLATE, addr, port)

    def test_server_pins_the_client_and_has_no_unattended_start(self):
        config = (DEPLOY / "stunnel.conf.in").read_text()
        for value in ("foreground = yes", "verifyPeer = yes", "requireCert = yes", "CAfile = ",
                      "fb-client.pem", "accept = @FRAMEWORK_IP@:@TLS_PORT@",
                      "connect = 127.0.0.1:@BACKEND_PORT@"):
            self.assertIn(value, config)
        unit = (DEPLOY / "systemd/familybudget-prod-ingress.service").read_text()
        self.assertIn("LoadCredential=stunnel.conf:/opt/familybudget-prod/stunnel.conf", unit)
        self.assertIn("/usr/bin/stunnel %d/stunnel.conf", unit)
        self.assertNotIn("WantedBy", unit)
