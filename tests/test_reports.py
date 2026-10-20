import unittest
import xml.etree.ElementTree as ET

from mac_ssas.report import build_mdx, demo_metadata, demo_report, live_report
from mac_ssas.server import Service
from mac_ssas.xmla import XMLA, XMLAError, discover_xml, execute_xml, parse_cellset, parse_rows, shape_cellset


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.metadata = demo_metadata()
        self.spec = {"rows": ["[Периоды].[Месяц]"], "columns": [],
                     "measures": ["[Measures].[Показы]", "[Measures].[Клики]"],
                     "year": "[Периоды].[Год].&[2026]"}

    def test_xmla_namespaces_and_escaping(self):
        xml = discover_xml('session"', "MDSCHEMA_CUBES", "Cube & More", {"CUBE_NAME": "А & Б"})
        root = ET.fromstring(xml)
        self.assertEqual(root.find(f".//{{{XMLA}}}RequestType").text, "MDSCHEMA_CUBES")
        self.assertIn(b">MDSCHEMA_CUBES<", xml)
        self.assertEqual(root.find(f".//{{{XMLA}}}Catalog").text, "Cube & More")
        execute = ET.fromstring(execute_xml("test", "SELECT 1 < 2 & 3", "Demo"))
        self.assertEqual(execute.find(f".//{{{XMLA}}}Statement").text, "SELECT 1 < 2 & 3")

    def test_fault_is_an_error_not_empty_metadata(self):
        with self.assertRaises(XMLAError):
            parse_rows(b"<Envelope><Fault><faultstring>synthetic failure</faultstring></Fault></Envelope>")

    def test_demo_year_and_measure_values(self):
        result = demo_report(self.metadata, self.spec)
        self.assertEqual(result["matrix"]["rows"][0], ["Январь", 6000, 120])
        self.assertEqual(len(result["table"]["rows"]), 12)
        previous = {**self.spec, "year": "[Периоды].[Год].&[2025]"}
        self.assertEqual(demo_report(self.metadata, previous)["matrix"]["rows"][0][1], 3000)

    def test_axis_crossjoin_and_flat_table(self):
        spec = {**self.spec, "columns": ["[Агентства].[Агентство]"]}
        result = demo_report(self.metadata, spec)
        self.assertEqual(result["table"]["columns"], ["Месяц", "Агентство", "Показы", "Клики"])
        self.assertEqual(len(result["table"]["rows"]), 24)
        self.assertEqual(result["table"]["rows"][0], ["Январь", "Агентство A", 2000, 40])

    def test_no_rows_and_two_row_dimensions(self):
        scalar = demo_report(self.metadata, {**self.spec, "rows": []})
        self.assertEqual(scalar["table"]["rows"], [[468000, 9360]])
        two_rows = demo_report(self.metadata, {**self.spec, "rows": ["[Периоды].[Месяц]", "[Агентства].[Агентство]"]})
        self.assertEqual(len(two_rows["table"]["rows"]), 24)

    def test_reject_unlisted_identifiers(self):
        for spec in ({**self.spec, "year": "evil"}, {**self.spec, "rows": ["evil"]}, {**self.spec, "rows": [], "measures": []}):
            with self.assertRaises(ValueError):
                build_mdx(self.metadata, spec)

    def test_queries_do_not_cut_rows_or_columns_before_non_empty(self):
        spec = {**self.spec, "columns": ["[Агентства].[Агентство]"]}
        mdx = build_mdx(self.metadata, spec)
        self.assertNotIn("Head(", mdx)
        self.assertIn("NON EMPTY [Периоды].[Месяц].[Месяц].Members ON ROWS", mdx)
        self.assertIn("CrossJoin([Агентства].[Агентство].[Агентство].Members", mdx)
        self.assertIn("[Периоды].[Год].&[2026]", mdx)

    def test_report_keeps_rows_beyond_100_and_columns_beyond_20(self):
        from unittest.mock import Mock
        measures = [{"id": value, "caption": value} for value in self.spec["measures"]]
        columns = [[{"unique": f"agency-{c}", "caption": f"Agency {c}"},
                    {"unique": measure["id"], "caption": measure["caption"]}]
                   for c in range(25) for measure in measures]
        rows = [[{"unique": f"row-{r}", "caption": f"Row {r}"}] for r in range(250)]
        cells = {r * len(columns) + c: {"value": r * 1000 + c} for r in range(250) for c in range(len(columns))}
        client = Mock()
        client.execute_mdx.return_value = {"axes": {"Axis0": columns, "Axis1": rows}, "cells": cells}
        result = live_report(client, self.metadata, {**self.spec, "columns": ["[Агентства].[Агентство]"]})
        self.assertTrue(result["complete"])
        self.assertEqual(len(result["matrix"]["rows"]), 250)
        self.assertEqual(len(result["matrix"]["columns"]), 51)
        self.assertEqual(len(result["table"]["rows"]), 6250)
        self.assertEqual(result["matrix"]["rows"][-1][-1], 249049)
        self.assertNotIn("Head(", client.execute_mdx.call_args.args[0])
        self.assertEqual(result["limits"], {"preview_rows": 100})

    def test_http_demo_does_not_accept_credentials(self):
        with self.assertRaisesRegex(ValueError, "HTTPS"):
            Service(False).handle("/api/connect", {})

    def test_sparse_cells_follow_ordinal_not_xml_order(self):
        xml = b'''<root xmlns="urn:schemas-microsoft-com:xml-analysis:mddataset" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Axes>
        <Axis name="Axis0"><Tuples><Tuple><Member><UName>m1</UName><Caption>M1</Caption></Member></Tuple><Tuple><Member><UName>m2</UName><Caption>M2</Caption></Member></Tuple></Tuples></Axis>
        <Axis name="Axis1"><Tuples><Tuple><Member><UName>r1</UName><Caption>R1</Caption></Member></Tuple><Tuple><Member><UName>r2</UName><Caption>R2</Caption></Member></Tuple></Tuples></Axis>
        </Axes><CellData><Cell CellOrdinal="3"><Value xsi:type="xsd:double">1.2E3</Value></Cell><Cell CellOrdinal="0"><Value xsi:type="xsd:int">0</Value></Cell><Cell CellOrdinal="2"><Value xsi:nil="true"/></Cell></CellData></root>'''
        result = shape_cellset(parse_cellset(xml), ["Row"], [], [{"id": "m1", "caption": "M1"}, {"id": "m2", "caption": "M2"}])
        self.assertEqual(result["matrix"]["rows"], [["R1", 0, None], ["R2", None, 1200]])

    def test_manifest_is_well_formed(self):
        from pathlib import Path
        manifest = Path(__file__).resolve().parents[1] / "addin/manifest.xml"
        root = ET.parse(manifest).getroot()
        self.assertEqual(root.tag.rsplit("}", 1)[-1], "OfficeApp")
