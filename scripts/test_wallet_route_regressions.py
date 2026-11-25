"""Regression BUY cuối route; fixture mainnet đã đối chiếu SPL transfers và balance."""

import copy
import json
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from watchers.common import config, emit, price
from watchers.sol import classify, feed

FIXTURES = Path(__file__).parent / "fixtures" / "regress"
WALLET = "14Aadaggg38Y3psPssNoC3xVqhaYP7R7TDkUdKThUzmS"
PREWE = "PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF"
PNP = "8Rp3Jv88tN8NhKCeyHs8zXE6qeV2wDHtpxRW5XhWpump"


def hop(mint, quote, *, route=0, side="BUY", qty=10, net=10,
        route_net=None, quote_qty=10, quote_net=-10, step=1, fee=False):
    return {
        "wallet": WALLET, "sig": "IndependentRoutes", "type": "SWAP",
        "side": side, "mint": mint, "sym": mint,
        "quote_mint": quote, "quote_sym": quote,
        "qty": qty, "qty_net": net, "quote_qty": quote_qty,
        "quote_qty_net": quote_net, "quote_usd": quote_qty,
        "_route_index": route,
        "route_qty_net": net if route_net is None else route_net,
        "route_quote_qty_net": quote_net, "step": step, "fee_leg": fee,
    }


def buy_rows(events):
    return {event["mint"]: event for event in feed._aggregate_watch_hops(events)
            if event["side"] == "BUY"}


class WalletRouteRegressionTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(classify, "_info", {}))
        self.enterContext(patch.object(price, "_info", {}))
        self.enterContext(patch.dict(price._sol_px, {"v": 100.0}, clear=True))
        self.enterContext(patch.object(classify, "_info_at", {}))

    def test_real_route_keeps_raw_hops_but_not_intermediate_residual_buy(self):
        tx = json.loads((FIXTURES / "127XfJ8L.json").read_text())
        events = classify.detect_events(tx, WALLET)
        self.assertEqual({e["mint"] for e in events if e["side"] == "BUY"},
                         {PREWE, PNP})
        original = copy.deepcopy(events)
        buys = buy_rows(events)
        self.assertEqual(set(buys), {PNP})
        self.assertAlmostEqual(buys[PNP]["qty"], 3_317_936.454454, places=6)
        self.assertEqual(events, original)

    def test_router_custody_buys_are_not_free_incoming_transfers(self):
        cases = [
            ("5aT3go7b.json", "27F4ADeEKDJ7FhdgduVYLknhNLAUVKkM8ZPVCc4Wpump",
             2_162_253.545518),
            ("sNGdbcWX.json", PNP, 281_879.457542),
            ("3zU8GQ2Z.json", "mega4qqdQcsrCmj43fzHmxfZNmThNYeN3cz2kfR7fqs",
             722_014.553886),
        ]
        for filename, mint, quantity in cases:
            with self.subTest(fixture=filename):
                tx = json.loads((FIXTURES / filename).read_text())
                buys = buy_rows(classify.detect_events(tx, WALLET))
                self.assertEqual(set(buys), {mint})
                self.assertAlmostEqual(buys[mint]["qty"], quantity, places=6)

    def test_wallet_balance_changes_without_known_venue_are_not_promoted(self):
        tx = json.loads((FIXTURES / "5aT3go7b.json").read_text())
        groups = [tx["transaction"]["message"]["instructions"]]
        groups.extend(g["instructions"] for g in tx["meta"]["innerInstructions"])
        for group in groups:
            for instruction in group:
                if instruction.get("programId") in classify._SWAP_PROGRAMS:
                    instruction["programId"] = "UnprovenProgram"
        events = classify.detect_events(tx, WALLET)
        self.assertEqual(buy_rows(events), {})
        self.assertEqual([(e["type"], e["side"]) for e in events],
                         [("TRANSFER", "transfer")])

    def test_cross_instruction_quote_use_does_not_erase_independent_buy(self):
        events = [
            hop("BoughtA", config.USDC, route=0, net=10),
            hop("BoughtB", "BoughtA", route=1, qty=2, net=2,
                quote_qty=9.999, quote_net=-9.999, step=2),
        ]
        buys = buy_rows(events)
        self.assertEqual(set(buys), {"BoughtA", "BoughtB"})
        self.assertEqual(buys["BoughtA"]["qty"], 10)

    def test_net_sell_of_tx_does_not_erase_buy_in_a_separate_instruction(self):
        events = [
            hop("BoughtA", config.USDC, route=0, qty=1, net=-1, route_net=1),
            hop("BoughtA", config.USDC, route=1, side="SELL", qty=2,
                net=-1, route_net=-2, quote_net=20, step=2),
        ]
        rows = feed._aggregate_watch_hops(events)
        self.assertEqual({(e["mint"], e["side"]) for e in rows},
                         {("BoughtA", "BUY"), ("BoughtA", "SELL")})
        self.assertEqual(next(e["qty"] for e in rows if e["side"] == "BUY"), 1)

    def test_partial_sell_preserves_buy_of_the_remaining_final_token(self):
        events = [
            hop("BoughtA", config.USDC, net=3.333333333, route_net=5),
            hop("BoughtA", config.USDC, side="SELL", qty=5,
                net=1.666666667, route_net=5, quote_net=-5, step=2),
        ]
        rows = feed._aggregate_watch_hops(events)
        self.assertEqual({e["side"] for e in rows}, {"BUY", "SELL"})
        self.assertAlmostEqual(
            next(e["qty"] for e in rows if e["side"] == "BUY"), 3.333333333
        )

    def test_partial_sell_to_unpurchased_asset_keeps_buy(self):
        events = [
            hop("BoughtA", config.USDC, net=4, route=0),
            hop("BoughtA", "UntrackedQuote", side="SELL", qty=1,
                net=-1, route=0, step=2),
        ]
        self.assertEqual(set(buy_rows(events)), {"BoughtA"})

    def test_sell_quote_side_creates_terminal_buy_without_crashing(self):
        events = [
            hop(
                "SoldToken",
                "FinalToken",
                side="SELL",
                qty=5,
                net=-5,
                quote_qty=3,
                quote_net=3,
                step=2,
            )
        ]

        buys = buy_rows(events)

        self.assertEqual(set(buys), {"FinalToken"})
        self.assertEqual(buys["FinalToken"]["qty"], 3)
        self.assertEqual(buys["FinalToken"]["qty_net"], 3)

    def test_fee_leg_does_not_turn_an_intermediate_into_a_final_buy(self):
        events = [
            hop("Bridge", config.USDC, net=0.001),
            hop("Bridge", config.USDC, side="SELL", qty=0.1,
                net=0.1, fee=True, step=2),
            hop("Final", "Bridge", qty=2, net=2, quote_qty=9.899, step=3),
        ]
        self.assertEqual(set(buy_rows(events)), {"Final"})

    def test_token_fee_does_not_remove_the_only_final_buy(self):
        events = [
            hop("Final", config.USDC, net=9.9),
            hop("Final", config.USDC, side="SELL", qty=0.1,
                net=0.1, fee=True, step=2),
        ]
        buys = buy_rows(events)
        self.assertEqual(set(buys), {"Final"})
        self.assertEqual(buys["Final"]["qty"], 9.9)

    def test_cyclic_route_retains_its_positive_final_token(self):
        events = [
            hop("Final", config.USDC, net=2, route_net=4),
            hop("Bridge", "Final", qty=2, net=0, quote_qty=6, step=2),
            hop("Final", "Bridge", qty=1, net=2, route_net=4,
                quote_qty=2, step=3),
        ]
        self.assertEqual(set(buy_rows(events)), {"Final"})

    def test_sell_against_unpriced_bridge_inherits_matching_usdc_value(self):
        ca_sell = hop(
            "CEMEy", "Bridge", side="SELL", qty=100, net=-100,
            quote_qty=43_314.366907, quote_net=0, step=1,
        )
        ca_sell["quote_usd"] = None
        bridge_sell = hop(
            "Bridge", config.USDC, side="SELL", qty=43_314.366907,
            net=-43_314.366907, quote_qty=177.369208,
            quote_net=177.369208, step=2,
        )

        classify._reprice_route_legs([ca_sell, bridge_sell], {config.USDC})

        self.assertAlmostEqual(ca_sell["quote_usd"], 177.369208)
        self.assertFalse(ca_sell["usd_pending"])

    def test_split_buy_with_any_unknown_leg_keeps_total_unknown(self):
        events = [
            hop("BoughtA", config.USDC, route=0, qty=1, net=1, quote_qty=5),
            hop("BoughtA", config.USDC, route=0, qty=1, net=1, quote_qty=7),
        ]
        events[1]["quote_usd"] = None
        rows = buy_rows(events)
        self.assertEqual(rows["BoughtA"]["quote_usd"], None)

        token, bridge = "PricedBase", "UnknownBridge"
        price_at = time.time()
        classify._info[token] = ("BASE", 2.0)
        classify._info_at[token] = price_at
        base = {
            "mint": token, "raw": 3_000_000, "dec": 6, "rs": "POOL",
            "encl": "ray", "frame": [0],
        }
        quote = {
            "mint": bridge, "raw": 5_000_000, "dec": 6, "rs": "WALLET",
            "encl": "ray", "frame": [0],
        }
        rank = {bridge: 0, token: 1}
        event, *_ = classify._swap_event({}, WALLET, "CacheFallback", price_at + 1, base, quote, "pool", rank)
        self.assertEqual(event["quote_usd"], 6.0)
        self.assertEqual(event["valuation_source"], "cache")
        self.assertEqual(event["price_at"], int(price_at * 1000))

        quote["mint"] = config.USDC
        quote["raw"] = 5_000_000
        route_rank = {config.USDC: 0, token: 1}
        event, *_ = classify._swap_event({}, WALLET, "RouteWins", 1_700_000_001, base, quote, "pool", route_rank)
        self.assertEqual(event["quote_usd"], 5.0)
        self.assertEqual(event["valuation_source"], "route")
 

    def test_native_curve_buy_uses_pool_payment_not_fee_rent_or_tip(self):
        tx = json.loads((FIXTURES / "3SrxvFVQ.json").read_text())
        wallet = "DADDY96nGXz3unXJhBzWRFgmB5kwGkEi6e7VEodneZoy"
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        self.assertEqual([(r["side"], r["mint"]) for r in rows], [
            ("BUY", "ByCUjGx4FkhK7ac8Vdqzb41yScUtvG78GBYSXKsMpump")
        ])
        self.assertAlmostEqual(rows[0]["qty"], 45_765_758.846726)
        self.assertEqual(rows[0]["quote_usd"], 1000.0)

    def test_native_sell_without_parsed_quote_is_swap_with_pending_usd(self):
        tx = json.loads((FIXTURES / "RZmXdw7j.json").read_text())
        wallet = "AYZryL5JYFhAJ7PtA9uvebDqcFrifcPTucvDyjbd7xzN"
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        trade = next(
            row
            for row in rows
            if row["mint"] == "7zV4gfwUj31GRAnHBmW1hNx5sfHRBMeA9yAgsxt3pump"
        )
        self.assertEqual(trade["side"], "SELL")
        self.assertAlmostEqual(trade["qty"], 21_539_085.549573)
        self.assertIsNone(trade["quote_usd"])
        self.assertTrue(trade["usd_pending"])
        body = emit.watch_trade_body({**trade, "provenance": "recovery"})
        self.assertIsNotNone(body)
        self.assertEqual(body["side"], "sell")
        self.assertAlmostEqual(body["tokenAmount"], trade["qty"])
        self.assertNotIn("amountUsd", body)

    def test_native_sell_does_not_infer_quote_from_unrelated_balance_changes(self):
        tx = json.loads((FIXTURES / "RZmXdw7j.json").read_text())
        wallet = "AYZryL5JYFhAJ7PtA9uvebDqcFrifcPTucvDyjbd7xzN"
        keys = [key["pubkey"] for key in tx["transaction"]["message"]["accountKeys"]]
        other = keys.index("5BqYhuD4q1YD3DMAYkc1FeTu9vqQVYYdfBAmkZjamyZg")
        tx["meta"]["postBalances"][other] -= 1_000_000_000
        tx["meta"]["postBalances"][keys.index(wallet)] += 1_000_000_000
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        trade = next(
            row
            for row in rows
            if row["mint"] == "7zV4gfwUj31GRAnHBmW1hNx5sfHRBMeA9yAgsxt3pump"
        )
        self.assertEqual(trade["side"], "SELL")
        self.assertIsNone(trade["quote_usd"])
        self.assertTrue(trade["usd_pending"])

    def test_transient_wrapped_sol_quote_is_owned_by_initialized_wallet(self):
        tx = json.loads((FIXTURES / "iJRzQ1pA.json").read_text())
        wallet = "4EsYuWFZAt1PfNJq8Jr7monip43gNqrQ7k2Kne1npqJx"
        mint = "ELqVDLQhvnc5GojT6ZKYvSehkpkkhV3GcmtSDGKNpump"
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        row = next(r for r in rows if r["mint"] == mint)
        self.assertEqual(row["side"], "SELL")
        self.assertAlmostEqual(row["quote_usd"], 299.4361367)
        self.assertEqual(classify._net_owner(tx, wallet).get(config.WSOL, 0), 0)

    def test_router_custody_sell_follows_exact_token_account_handoff(self):
        tx = json.loads((FIXTURES / "4b2kU29Q.json").read_text())
        wallet = "FfztZq1outrYfyYbKw5P4LGo4xUc4XYEdf7o91UdS7qu"
        mint = "GeK4M94zkqwEjp4Yv4MAVVBuRR3ubnM8TAivJXfbpump"
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        row = next(r for r in rows if r["mint"] == mint)
        self.assertEqual(row["side"], "SELL")
        self.assertAlmostEqual(row["qty"], 13_484_570.01443)
        self.assertAlmostEqual(row["quote_usd"], 971.142862)

    def test_custody_sell_does_not_join_different_escrow_accounts(self):
        tx = json.loads((FIXTURES / "4b2kU29Q.json").read_text())
        wallet = "FfztZq1outrYfyYbKw5P4LGo4xUc4XYEdf7o91UdS7qu"
        mint = "GeK4M94zkqwEjp4Yv4MAVVBuRR3ubnM8TAivJXfbpump"
        for group in tx["meta"]["innerInstructions"]:
            for instruction in group["instructions"]:
                info = (instruction.get("parsed") or {}).get("info", {})
                if info.get("source") == "8uHM4JWFSCENPPiK41gJBcw6m1pGDMSULbNckPqU46dJ":
                    info["source"] = "UnrelatedEscrowAccount"
        rows = feed._aggregate_watch_hops(classify.detect_events(tx, wallet))
        self.assertFalse(any(r["mint"] == mint for r in rows))

    def test_fee_leg_inherits_accepted_buy_value_and_unknown_stays_unknown(self):
        cand = {"mint": "Base", "raw": 2_000_000, "dec": 6, "program": "router"}
        buy = {
            "qty": 20, "quote_mint": config.USDC, "quote_sym": "USDC",
            "unit_price": 2, "quote_usd": 40, "quote_inferred": False,
            "symbol_pending": False, "valuation_source": "route",
            "price_at": 1_700_000_000_000,
        }
        fee = classify._fee_event({}, WALLET, "Fee", "now", cand, buy)
        self.assertEqual(fee["quote_usd"], 4)
        self.assertEqual(fee["valuation_source"], "route")
        self.assertEqual(fee["price_at"], buy["price_at"])
        buy["quote_usd"] = None
        fee = classify._fee_event({}, WALLET, "Fee", "now", cand, buy)
        self.assertIsNone(fee["quote_usd"])
        self.assertTrue(fee["usd_pending"])
        self.assertIsNone(fee["valuation_source"])

    def test_persisted_fee_blockers_replay_without_name_error(self):
        cases = [
            ("7WqAFkbu.json", "7yhcD8sXi3rbCacekTwPNpsF55K3nN6WBJxsZHqr26o3", True, None),
            (
                "4dCnqYh4.json",
                "Ev7kp4NfhVjvUqKMwhKCcvXRb2t828gDaSqWsD2gtPzT",
                False,
                4.100969355890142,
            ),
        ]
        for fixture, wallet, usd_pending, expected_usd in cases:
            with self.subTest(fixture=fixture):
                tx = json.loads((FIXTURES / fixture).read_text())
                events = classify.detect_events(tx, wallet)
                fee_legs = [event for event in events if event.get("fee_leg")]
                self.assertTrue(fee_legs)
                self.assertTrue(all(event["usd_pending"] is usd_pending for event in fee_legs))
                if usd_pending:
                    self.assertTrue(all(event["quote_usd"] is None for event in fee_legs))
                else:
                    self.assertTrue(
                        all(
                            abs(event["quote_usd"] - expected_usd) < 1e-9
                            for event in fee_legs
                        )
                    )


if __name__ == "__main__":
    unittest.main()
