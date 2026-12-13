"""The CPU temperature line reads the resident probe's file, nothing else.

CpuTempProbe (SYSTEM task, 5 s cycle) atomically writes latest.json; the
collector must gate on that file's own freshness and degrade to unavailable
-- never show a stale value as real, and never restart the probe task from
here.  The path constant is patched to a temp file in every test.
"""

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

import collectors.system as system

FRESH_STAMP = "%Y-%m-%d %H:%M:%S"


class CpuTempProbeTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, "latest.json")
        patcher = patch.object(system, "CPU_TEMP_PROBE_PATH", self.path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, doc):
        with open(self.path, "w", encoding="utf-8") as handle:
            json.dump(doc, handle)

    def stamp(self, seconds_ago):
        return (datetime.now() - timedelta(seconds=seconds_ago)).strftime(FRESH_STAMP)

    def test_a_fresh_reading_is_available(self):
        self.write({"t": self.stamp(3), "package_c": 58,
                    "core_max_c": 64, "core_avg_c": 50.9})
        got = system._cpu_temp()
        self.assertTrue(got["available"])
        self.assertEqual(got["package_c"], 58)
        self.assertEqual(got["core_max_c"], 64)
        self.assertLessEqual(got["age_s"], 10.0)

    def test_the_freshness_gate_is_ten_seconds(self):
        # Deterministic via the explicit now parameter: exactly 10 s is inside
        # the gate, 10.5 s is not.
        doc_t = datetime(2026, 12, 13, 12, 0, 0)
        self.write({"t": doc_t.strftime(FRESH_STAMP), "package_c": 60})
        self.assertTrue(system._cpu_temp(now=doc_t + timedelta(seconds=10))["available"])
        self.assertFalse(system._cpu_temp(now=doc_t + timedelta(seconds=10.5))["available"])

    def test_a_stale_reading_is_unavailable(self):
        self.write({"t": self.stamp(60), "package_c": 58, "core_max_c": 64})
        got = system._cpu_temp()
        self.assertFalse(got["available"])
        self.assertIn("未更新", got["reason"])

    def test_a_future_timestamp_is_gated_too(self):
        # A stamp ahead of the wall clock means a corrupt file, not a reading.
        self.write({"t": (datetime.now() + timedelta(seconds=120)).strftime(FRESH_STAMP),
                    "package_c": 58})
        self.assertFalse(system._cpu_temp()["available"])

    def test_a_missing_file_is_unavailable(self):
        got = system._cpu_temp()
        self.assertFalse(got["available"])
        self.assertEqual(got["reason"], "探头文件不可读")

    def test_a_corrupt_file_is_unavailable(self):
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        self.assertFalse(system._cpu_temp()["available"])
        self.write({"t": "昨天下午", "package_c": 58})
        got = system._cpu_temp()
        self.assertFalse(got["available"])
        self.assertIn("时间戳", got["reason"])

    def test_a_missing_package_field_is_unavailable(self):
        self.write({"t": self.stamp(1)})
        got = system._cpu_temp()
        self.assertFalse(got["available"])
        self.assertIn("package_c", got["reason"])

    def test_the_collector_carries_the_temperature_line(self):
        self.write({"t": self.stamp(2), "package_c": 71.5,
                    "core_max_c": 78, "core_avg_c": 66.0})
        payload = system.SystemCollector().collect()
        temp = payload["cpu"]["temperature"]
        self.assertTrue(temp["available"])
        self.assertEqual(temp["package_c"], 71.5)

    def test_the_collector_degrades_without_the_probe_file(self):
        payload = system.SystemCollector().collect()
        self.assertFalse(payload["cpu"]["temperature"]["available"])

    # -- v1.33: the power line reads cpu_package_w from the same frame ----

    def test_the_power_line_reads_the_probe(self):
        self.write({"t": self.stamp(2), "package_c": 58, "cpu_package_w": 64.5})
        got = system._cpu_power()
        self.assertTrue(got["available"])
        self.assertEqual(got["package_w"], 64.5)
        self.assertLessEqual(got["age_s"], 10.0)

    def test_the_power_gate_is_the_same_ten_seconds(self):
        doc_t = datetime(2026, 12, 13, 12, 0, 0)
        self.write({"t": doc_t.strftime(FRESH_STAMP), "package_c": 60,
                    "cpu_package_w": 70})
        self.assertTrue(system._cpu_power(
            now=doc_t + timedelta(seconds=10))["available"])
        self.assertFalse(system._cpu_power(
            now=doc_t + timedelta(seconds=10.5))["available"])

    def test_the_power_line_degrades_when_the_probe_is_stale(self):
        self.write({"t": self.stamp(60), "package_c": 58, "cpu_package_w": 64.5})
        got = system._cpu_power()
        self.assertFalse(got["available"])
        self.assertIn("未更新", got["reason"])

    def test_the_power_line_degrades_without_the_file(self):
        got = system._cpu_power()
        self.assertFalse(got["available"])
        self.assertEqual(got["reason"], "探头文件不可读")

    def test_a_fresh_frame_missing_the_power_field_still_reports_it(self):
        # Temperature and power gate on the same frame but degrade on their
        # own field: a frame without cpu_package_w must not fake a wattage.
        self.write({"t": self.stamp(2), "package_c": 58})
        self.assertFalse(system._cpu_power()["available"])
        self.assertIn("cpu_package_w", system._cpu_power()["reason"])
        self.assertTrue(system._cpu_temp()["available"])

    def test_a_non_numeric_power_field_is_unavailable(self):
        self.write({"t": self.stamp(2), "package_c": 58,
                    "cpu_package_w": "64.5W"})
        self.assertFalse(system._cpu_power()["available"])

    def test_the_collector_carries_the_power_line(self):
        self.write({"t": self.stamp(2), "package_c": 58, "cpu_package_w": 64.5})
        payload = system.SystemCollector().collect()
        power = payload["cpu"]["power"]
        self.assertTrue(power["available"])
        self.assertEqual(power["package_w"], 64.5)

    def test_the_collector_degrades_power_without_the_probe_file(self):
        payload = system.SystemCollector().collect()
        self.assertFalse(payload["cpu"]["power"]["available"])


if __name__ == "__main__":
    unittest.main()