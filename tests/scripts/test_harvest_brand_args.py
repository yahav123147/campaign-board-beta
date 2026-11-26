from __future__ import annotations

import importlib.util
import ssl
import os
import tempfile
import unittest
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HARVEST_BRAND = ROOT / "vendor" / "landing-skill" / "scripts" / "harvest_brand.py"


def load_module():
    spec = importlib.util.spec_from_file_location("harvest_brand_under_test", HARVEST_BRAND)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ParseArgsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.module = load_module()

    def test_uppercase_and_lowercase_schemes_are_both_selected(self) -> None:
        out, urls, ig = self.module.parse_args(
            ["out", "HTTPS://Example.com", "http://a.example"]
        )

        self.assertEqual(out, "out")
        self.assertEqual(urls, ["HTTPS://Example.com", "http://a.example"])
        self.assertIsNone(ig)

    def test_a_non_url_token_is_not_selected(self) -> None:
        out, urls, ig = self.module.parse_args(["out", "not-a-url", "http://a.example"])

        self.assertEqual(urls, ["http://a.example"])

    def test_ig_handle_is_parsed(self) -> None:
        out, urls, ig = self.module.parse_args(
            ["out", "http://a.example", "--ig", "some_handle"]
        )

        self.assertEqual(ig, "some_handle")
        self.assertEqual(urls, ["http://a.example"])

    def test_no_ig_flag_gives_none(self) -> None:
        out, urls, ig = self.module.parse_args(["out", "http://a.example"])

        self.assertIsNone(ig)


class SslContextTests(unittest.TestCase):
    def setUp(self) -> None:
        self.module = load_module()

    def test_verification_stays_on(self) -> None:
        ctx = self.module.ssl_context()

        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)

    def test_extra_ca_is_loaded_in_addition_to_certifi(self) -> None:
        with tempfile.NamedTemporaryFile() as ca, \
                mock.patch.dict(os.environ, {"SSL_CERT_FILE": ca.name}), \
                mock.patch.object(self.module, "certifi") as certifi:
            certifi.where.return_value = ssl.get_default_verify_paths().openssl_cafile
            # Keep a real verifying context; observe the two load requests.
            with mock.patch.object(ssl.SSLContext, "load_verify_locations") as load:
                ctx = self.module.ssl_context()
            self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(ctx.check_hostname)
            self.assertEqual(load.call_count, 2)
            self.assertEqual(load.call_args_list[-1], mock.call(cafile=ca.name))
            self.assertEqual(load.call_args_list[0].args[0], certifi.where.return_value)

    def test_missing_or_unreadable_extra_ca_is_ignored(self) -> None:
        for extra in ("", "/nonexistent/extra-ca.pem", str(ROOT)):
            with self.subTest(extra=extra), mock.patch.dict(os.environ, {"SSL_CERT_FILE": extra}):
                ctx = self.module.ssl_context()
                self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        with tempfile.NamedTemporaryFile() as ca, \
                mock.patch.dict(os.environ, {"SSL_CERT_FILE": ca.name}), \
                mock.patch.object(os, "access", return_value=False):
            self.assertEqual(self.module.ssl_context().verify_mode, ssl.CERT_REQUIRED)


class SummarizeOutcomeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.module = load_module()

    def test_zero_fetches_is_a_hard_failure(self) -> None:
        code, message = self.module.summarize_outcome(0, "timed out")

        self.assertEqual(code, 2)
        self.assertIn("no source could be fetched", message)
        self.assertIn("timed out", message)

    def test_zero_fetches_with_no_recorded_error_still_fails(self) -> None:
        code, message = self.module.summarize_outcome(0, None)

        self.assertEqual(code, 2)
        self.assertIn("no source could be fetched", message)

    def test_any_successful_fetch_is_not_a_hard_failure(self) -> None:
        code, message = self.module.summarize_outcome(1, None)

        self.assertEqual(code, 0)
        self.assertIsNone(message)


if __name__ == "__main__":
    unittest.main()
