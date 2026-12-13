import hashlib
import json
import runpy
import tempfile
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1]
catalog = runpy.run_path(str(SCRIPTS / "icloud-source-catalog.py"))["catalog"]


class SourceTableNames(unittest.TestCase):
    def test_retired_entities_and_their_relations_stay_out_of_the_catalog(self):
        active = ("EntTerminalElement", "PonDeviceKPI", "DeviceOnlineKPI")
        retired = ("TBL_TERMINAL_INFO", "PonDeviceOnlineKPI", "LinkOnlineKPI")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in (*active, *retired):
                (root / f"{name}.logical.yaml").write_text(json.dumps({
                    "name": name, "schema": {"fields": []},
                }))
            pairs = [(active[0], active[1])]
            for name in retired:
                pairs.extend([(name, active[0]), (active[0], name)])
            for source, target in pairs:
                name = f"{source}_{target}"
                (root / f"{name}.relation.yaml").write_text(json.dumps({
                    "name": name, "sourceEntityName": source, "targetEntityName": target,
                    "cardinality": "1-n",
                }))
            result = catalog(root)
        self.assertEqual({row["name"] for row in result["datasets"]}, set(active))
        self.assertEqual([(r["source"], r["target"]) for r in result["relations"]], [pairs[0]])

    def test_import_uses_entity_name_and_preserves_source_alias(self):
        legacy_aliases = (
            "EntCollaborationElement", "EntNetworkElement", "EntPonElement", "EnterpriseFrame",
            "EnterpriseNetworkLTP", "EnterpriseOpticalModule", "EnterpriseSlot",
        )
        cases = [(name, f"I_{name}") for name in legacy_aliases] + [
            ("EntPonElement", "EntPonElement"),
            ("EnterpriseSlot", "OtherSlot"),
            ("OtherResource", "I_OtherResource"),
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fixture = root / "sample.logical.yaml"
            for name, table in cases:
                with self.subTest(name=name, table=table):
                    source = {"name": name, "properties": {"dte.twin.tableName": table}, "schema": {"fields": []}}
                    raw = json.dumps(source).encode("utf-8")
                    fixture.write_bytes(raw)
                    entry, = catalog(root)["datasets"]
                    self.assertEqual(entry["table"], name)
                    self.assertEqual(entry["properties"]["dte.twin.tableName"], table)
                    self.assertEqual(entry["sha256"], hashlib.sha256(raw).hexdigest())

    def test_preserves_time_ui_value_format_and_drops_non_time_ui(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = {
                "name": "PhysicalServerView",
                "schema": {
                    "fields": [
                        {
                            "name": "serviceStartTime",
                            "type": {"name": "serviceStartTime", "type": "long"},
                            "columnType": "timestamp",
                            "properties": {
                                "dte.llmFriendly": "Y",
                                "ui": json.dumps({
                                    "displayPriority": "normal",
                                    "valueFormat": {"type": "time", "format": "YYYY-MM-DD HH:mm:ss"},
                                }),
                            },
                        },
                        {
                            "name": "name",
                            "type": {"name": "name", "type": "string"},
                            "columnType": "dimension",
                            "properties": {
                                "dte.llmFriendly": "Y",
                                "ui": json.dumps({"displayPriority": "high"}),
                            },
                        },
                    ]
                },
            }
            (root / "PhysicalServerView.logical.yaml").write_text(json.dumps(source))
            entry, = catalog(root)["datasets"]
            by_name = {f["name"]: f for f in entry["fields"]}
            self.assertEqual(
                by_name["serviceStartTime"]["properties"],
                {"ui.valueFormat": {"type": "time", "format": "YYYY-MM-DD HH:mm:ss"}},
            )
            self.assertEqual(by_name["name"]["properties"], {})


if __name__ == "__main__":
    unittest.main()
