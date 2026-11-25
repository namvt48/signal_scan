import unittest
from unittest.mock import MagicMock, patch

from watchers.common import config, emit


class EmitDeliveryTests(unittest.TestCase):
    def setUp(self):
        self.track = config._track
        self.api_url = config._api_url
        config._track = True
        config._api_url = "http://watcher.test"

    def tearDown(self):
        config._track = self.track
        config._api_url = self.api_url


    def test_daemon_bodies_include_required_provenance(self):
        event = {
            "type": "SWAP",
            "side": "BUY",
            "mint": "Mint",
            "wallet": "Wallet",
            "sig": "Signature",
            "ts_epoch_ms": 1_700_000_000_000,
            "provenance": "cursor",
        }
        trade = emit.watch_trade_body(event, 1_700_000_000)
        self.assertEqual(trade["provenance"], "cursor")

    def test_unpriced_trade_keeps_quantity_without_fabricating_usd(self):
        event = {
            "type": "SWAP",
            "side": "BUY",
            "mint": "Mint",
            "wallet": "Wallet",
            "sig": "Signature",
            "qty": 3.5,
            "quote_usd": None,
            "provenance": "live",
        }
        trade = emit.watch_trade_body(event, 1_700_000_000)
        self.assertEqual(trade["tokenAmount"], 3.5)
        self.assertNotIn("amountUsd", trade)
        self.assertNotIn("price", trade)

    def test_watch_trade_event_reports_http_failure_for_recovery(self):
        event = {
            "side": "SELL",
            "mint": "Mint",
            "wallet": "Wallet",
            "sig": "Signature",
            "qty": 1.0,
            "quote_usd": 5.0,
            "provenance": "live",
        }
        with patch.object(emit.urllib.request, "urlopen", side_effect=OSError("offline")):
            result = emit.watch_trade_event(event, 1_700_000_000)
        self.assertIs(result, False)

    def test_post_trade_reports_http_failure_for_recovery(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        with patch.object(emit.urllib.request, "urlopen", side_effect=OSError("offline")):
            result = emit.post_trade(trade)
        self.assertIs(result, False)

    def test_post_trade_retries_after_timeout_and_succeeds(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        response = MagicMock()
        with patch.object(
            emit.urllib.request,
            "urlopen",
            side_effect=[TimeoutError("timed out"), response],
        ) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, True)
        self.assertEqual(urlopen.call_count, 2)

    def test_post_trade_stops_after_two_timeouts(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        with patch.object(
            emit.urllib.request,
            "urlopen",
            side_effect=TimeoutError("timed out"),
        ) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, False)
        self.assertEqual(urlopen.call_count, 2)

    def test_post_trade_retries_after_wrapped_timeout_and_succeeds(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        response = MagicMock()
        timeout = emit.urllib.error.URLError(TimeoutError("timed out"))
        with patch.object(
            emit.urllib.request,
            "urlopen",
            side_effect=[timeout, response],
        ) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, True)
        self.assertEqual(urlopen.call_count, 2)

    def test_post_trade_stops_after_two_wrapped_timeouts(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        timeouts = [
            emit.urllib.error.URLError(TimeoutError("timed out")),
            emit.urllib.error.URLError(TimeoutError("timed out")),
        ]
        with patch.object(
            emit.urllib.request,
            "urlopen",
            side_effect=timeouts,
        ) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, False)
        self.assertEqual(urlopen.call_count, 2)

    def test_post_trade_does_not_retry_non_timeout_url_error(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        error = emit.urllib.error.URLError(ConnectionRefusedError("connection refused"))
        with patch.object(emit.urllib.request, "urlopen", side_effect=error) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, False)
        self.assertEqual(urlopen.call_count, 1)

    def test_post_trade_does_not_retry_http_auth_error(self):
        trade = {"wallet": "Wallet", "chain": "sol", "ca": "Mint", "tx": "Signature", "side": "sell"}
        error = emit.urllib.error.HTTPError(
            "http://watcher.test/api/wallet-watch/trades",
            401,
            "Unauthorized",
            None,
            None,
        )
        with patch.object(emit.urllib.request, "urlopen", side_effect=error) as urlopen:
            result = emit.post_trade(trade)
        self.assertIs(result, False)
        self.assertEqual(urlopen.call_count, 1)

    def test_disabled_optional_posts_are_successful_noops(self):
        config._track = False
        event = {"side": "SELL", "mint": "Mint", "wallet": "Wallet", "sig": "Signature"}
        self.assertIs(emit.watch_trade_event(event), True)


if __name__ == "__main__":
    unittest.main()
