"""The card on a fixed port follows the engine, not the config file.

basalt and MegaCapybara have taken turns on 8085 four times in one week, and the
two share no telemetry route at all: a card left built for the engine that used
to live there polls a route that answers 404, reports a healthy server as
offline, and blanks the whole model section.  These tests pin the self-heal --
and, since v1.31, that the slow probe covers answering cards too (a healthy
gateway can be re-read when its upstream changes), while an answer naming the
card's own dialect still never rebuilds it.
"""

import copy
import http.client
import unittest
import urllib.error
from unittest.mock import patch

import monitor


def resident_config(kind):
    """A panel with the one card this is about, and nothing else polling."""
    config = copy.deepcopy(monitor.DEFAULT_CONFIG)
    for section in ("live", "stats", "gpu", "system"):
        config[section]["enabled"] = False
    config["endpoints"] = [
        {"id": "mc", "label": "Basalt", "kind": kind,
         "base_url": "http://127.0.0.1:59101", "api_key": "",
         "discover": False},
    ]
    return config


def not_found(url):
    """A route this engine does not have."""
    return urllib.error.HTTPError(url, 404, "Not Found",
                                http.client.HTTPMessage(), None)


class ResidentKindTests(unittest.TestCase):
    def setUp(self):
        # The swap says itself in run.log -- and a test suite has no business
        # writing the operator's log, so the lines are captured here instead
        # and asserted on.
        self.logged = []
        patcher = patch.object(monitor, "log", self.logged.append)
        patcher.start()
        self.addCleanup(patcher.stop)

    def hub(self, kind="megacapybara"):
        with patch.object(monitor, "hermes_config_candidates", return_value=[]):
            hub = monitor.Hub(resident_config(kind))
        self.addCleanup(hub._pool.shutdown)
        return hub

    def card(self, hub):
        return next(ep for ep in hub.endpoints if ep.id == "mc")

    def answers(self, hub, up):
        """Replace the polling so a cycle reports one verdict, no network."""
        for endpoint in hub.endpoints:
            endpoint.poll = (lambda endpoint=endpoint, up=up: dict(
                id=endpoint.id, label=endpoint.label,
                base_url=endpoint.base_url, up=up, models=[]))

    def fails(self, hub):
        """One cycle reporting the card down: the heal only starts from a failure
        it actually saw, so a card has to be allowed to fail once first."""
        self.answers(hub, up=False)
        hub.sample()

    # --- the swap itself ---------------------------------------------------

    def test_a_card_on_the_wrong_engine_is_rebuilt_for_the_one_answering(self):
        hub = self.hub("megacapybara")
        self.fails(hub)
        before = self.card(hub)
        # The fails() cycle now spends the probe interval itself (v1.31 probes
        # every resident card), so the heal sample needs the interval opened.
        with patch.object(monitor, "RESIDENT_PROBE_SECONDS", 0.0), \
                patch.object(monitor, "resident_kind_at", return_value="basalt"):
            hub.sample()
        after = self.card(hub)
        self.assertIsNot(after, before)
        self.assertIsInstance(after, monitor.BasaltEndpoint)
        self.assertEqual(after.kind, "basalt")
        # The swap changes the dialect, nothing else about the card: the id is
        # the ledger key and the address is what Hermes is deduped against.
        self.assertEqual(after.id, "mc")
        self.assertEqual(after.label, "Basalt")
        self.assertEqual(after.base_url, "http://127.0.0.1:59101")
        # And it says what it did, in the one place the operator reads.
        self.assertEqual([line for line in self.logged if "re-read" in line], [
            "mc: the engine on http://127.0.0.1:59101 is basalt, not "
            "megacapybara -- card re-read as kind=basalt (config.json still "
            "says megacapybara)"])

    def test_a_strata_typed_card_follows_back_to_basalt(self):
        """The 2026-11-18 incident: config pinned the gateway card to strata
        overnight, basalt reclaimed 8085 with the morning switch, and the
        refresh loop skipped the card for being outside RESIDENT_KINDS --
        raising every cycle with no heal. A strata-typed card now fails,
        gets named, and is rebuilt for the dialect actually answering."""
        hub = self.hub("strata")
        self.assertIsInstance(self.card(hub), monitor.StrataEndpoint)
        self.fails(hub)
        before = self.card(hub)
        with patch.object(monitor, "RESIDENT_PROBE_SECONDS", 0.0), \
                patch.object(monitor, "resident_kind_at", return_value="basalt"):
            hub.sample()
        after = self.card(hub)
        self.assertIsNot(after, before)
        self.assertIsInstance(after, monitor.BasaltEndpoint)
        self.assertEqual(after.id, "mc")

    def test_the_new_card_is_polled_in_the_same_cycle_that_builds_it(self):
        """A card built after the refresh must not wait a cycle to be asked."""
        hub = self.hub("megacapybara")
        self.fails(hub)
        polled = []
        real_build = monitor.build_endpoint

        def build(spec):
            card = real_build(spec)
            card.poll = lambda: (polled.append(card.kind) or dict(
                id=card.id, base_url=card.base_url, up=True, models=[]))
            return card

        with patch.object(monitor, "RESIDENT_PROBE_SECONDS", 0.0), \
                patch.object(monitor, "resident_kind_at", return_value="basalt"), \
                patch.object(monitor, "build_endpoint", build):
            hub.sample()
        self.assertEqual(polled, ["basalt"])

    def test_an_answering_card_is_asked_but_an_own_dialect_answer_leaves_it_alone(self):
        """v1.31 contract: the slow probe covers answering cards too -- a
        healthy gateway can be re-read when its upstream changes -- but an
        answer naming the card's own dialect never rebuilds it."""
        hub = self.hub("basalt")
        self.answers(hub, up=True)
        before = self.card(hub)
        asked = []
        with patch.object(monitor, "RESIDENT_PROBE_SECONDS", 0.0), \
                patch.object(monitor, "resident_kind_at",
                              side_effect=lambda ep: asked.append(ep.kind) or "basalt"):
            for _ in range(3):
                hub.sample()
        self.assertTrue(asked)
        self.assertIs(self.card(hub), before)
        self.assertEqual([line for line in self.logged if "re-read" in line], [])

    def test_an_engine_that_names_itself_neither_way_leaves_the_card_alone(self):
        """Nothing recognised means nothing changed -- an offline card stays offline.

        Guessing a dialect would book one engine's tokens under another's name.
        """
        hub = self.hub("basalt")
        self.fails(hub)
        before = self.card(hub)
        with patch.object(monitor, "resident_kind_at", return_value=None):
            hub.sample()
        self.assertIs(self.card(hub), before)

    def test_the_engine_already_assumed_does_not_rebuild_the_card(self):
        hub = self.hub("basalt")
        self.fails(hub)
        before = self.card(hub)
        with patch.object(monitor, "resident_kind_at", return_value="basalt"):
            hub.sample()
        self.assertIs(self.card(hub), before)
        self.assertEqual([line for line in self.logged if "re-read" in line], [])

    def test_the_question_is_asked_once_per_interval_whatever_the_state(self):
        """v1.31: the interval bounds the probe for every resident card --
        answering or down alike -- so the address is asked at most once per
        RESIDENT_PROBE_SECONDS."""
        hub = self.hub("basalt")
        asked = []
        with patch.object(monitor, "RESIDENT_PROBE_SECONDS", 3600.0), \
                patch.object(monitor, "resident_kind_at",
                              side_effect=lambda ep: asked.append(1) or None):
            hub.sample()
            for _ in range(5):
                hub.sample()
            self.assertEqual(len(asked), 1)
            hub._resident["mc"]["checked"] = 0.0
            hub.sample()
        self.assertEqual(len(asked), 2)

    # --- naming the engine from its own documents --------------------------

    def kind_for(self, answers):
        """What ``resident_kind_at`` makes of a server answering ``answers``."""
        def get_json(url, api_key, timeout=None):
            for path, value in answers.items():
                if url.endswith(path):
                    if isinstance(value, Exception):
                        raise value
                    return value
            raise not_found(url)

        card = monitor.build_endpoint({"id": "probe", "kind": "basalt",
                                       "base_url": "http://127.0.0.1:59101"})
        with patch.object(monitor, "_get_json", get_json):
            return monitor.resident_kind_at(card)

    def test_basalt_is_named_by_its_health_banner(self):
        self.assertEqual(self.kind_for({
            "/health": {"status": "ok", "service": "basalt", "loaded": True},
            "/stats": not_found("http://x/stats"),
        }), "basalt")

    def test_megacapybara_is_named_by_its_statistics_document(self):
        self.assertEqual(self.kind_for({
            "/health": not_found("http://x/health"),
            "/stats": {"decode_tps": 244.7, "prefill_tps": 536.0,
                       "max_concurrency": 4, "tokens_generated": 904500},
        }), "megacapybara")

    def test_llama_cpp_answering_health_is_not_mistaken_for_basalt(self):
        """llama.cpp answers /health too -- only basalt signs it."""
        self.assertIsNone(self.kind_for({
            "/health": {"status": "ok"},
        }))

    def test_an_unrelated_document_on_stats_is_not_megacapybara(self):
        """One shared key would be a coincidence, so the vocabulary decides."""
        self.assertIsNone(self.kind_for({
            "/stats": {"decode_tps": 12.0, "uptime_s": 4000},
        }))

    def test_a_closed_port_names_nothing(self):
        self.assertIsNone(self.kind_for({}))

    # --- naming the engine through the house gateway ------------------------

    def test_a_gateway_fronting_basalt_names_basalt(self):
        """8085's /health answers about the gateway itself: no ``service``
        banner, but the engine it proxies by name."""
        self.assertEqual(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "basalt27",
                        "upstream": "http://127.0.0.1:8190",
                        "realModel": "Qwen3.8-27B"},
        }), "basalt")

    def test_a_gateway_fronting_megacapybara_names_megacapybara(self):
        self.assertEqual(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "mc",
                        "upstream": "http://127.0.0.1:8186",
                        "realModel": "qwen3.8-flash-next"},
        }), "megacapybara")

    def test_a_gateway_fronting_strata_names_strata(self):
        """The gateway's word on strata is believed since 2026-11-18: the
        refresh loop owns all three resident dialects now, so a strata-typed
        card can be read in AND back out -- the overnight rotation
        basalt->strata->basalt is what demanded it."""
        self.assertEqual(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "strata",
                        "upstream": "http://127.0.0.1:8187"},
        }), "strata")

    def test_a_strata_serve_names_itself_on_health(self):
        """Direct (no gateway): the serve signs /health with service=strata."""
        self.assertEqual(self.kind_for({
            "/health": {"status": "ok", "service": "strata",
                        "model": "Qwen3.8-Flash-Next"},
        }), "strata")

    def test_a_gateway_fronting_llama_names_llama(self):
        """v1.31 made llama.cpp a resident dialect: the gateway's word on it
        is believed like the others' -- a llama card under the gateway can be
        read in AND back out."""
        self.assertEqual(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "llama",
                        "upstream": "http://127.0.0.1:8188"},
        }), "llama")

    def test_a_gateway_fronting_an_unowned_dialect_names_nothing(self):
        """An engine outside the resident set is not named -- mislabelling
        stays the worse failure."""
        self.assertIsNone(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "vllm",
                        "upstream": "http://127.0.0.1:8189"},
        }))

    def test_maya_is_named_by_the_gateway_and_by_its_own_health(self):
        """v1.31 added Maya (Inkling 2 Mini) as a resident dialect: the
        gateway names it, and the direct endpoint signs its own health."""
        self.assertEqual(self.kind_for({
            "/health": {"ok": True, "gateway": "local-gateway 1.0.0",
                        "engine": "maya",
                        "upstream": "http://127.0.0.1:8191"},
        }), "maya")
        self.assertEqual(self.kind_for({
            "/health": {"status": "ok", "engine": "ik2"},
        }), "maya")
        self.assertEqual(self.kind_for({
            "/health": {"status": "ok", "model": "inkling-2-mini"},
        }), "maya")

    def test_a_bare_engine_field_without_the_gateway_banner_names_nothing(self):
        """One field alone is not the gateway's signature."""
        self.assertIsNone(self.kind_for({
            "/health": {"ok": True, "engine": "basalt"},
        }))


if __name__ == "__main__":
    unittest.main()
