import math
from decimal import Decimal, InvalidOperation
import xml.etree.ElementTree as ET

SOAP = "http://schemas.xmlsoap.org/soap/envelope/"
XMLA = "urn:schemas-microsoft-com:xml-analysis"
ENGINE = "http://schemas.microsoft.com/analysisservices/2003/engine/2"
XSI = "http://www.w3.org/2001/XMLSchema-instance"
ET.register_namespace("soap", SOAP)
ET.register_namespace("", XMLA)


class XMLAError(RuntimeError):
    pass


def envelope(session_id, command):
    root = ET.Element(f"{{{SOAP}}}Envelope")
    header = ET.SubElement(root, f"{{{SOAP}}}Header")
    ET.SubElement(header, f"{{{XMLA}}}Session", {
        f"{{{SOAP}}}mustUnderstand": "1", "SessionId": session_id,
    })
    ET.SubElement(header, f"{{{ENGINE}}}Version", {"Sequence": "100"})
    ET.SubElement(root, f"{{{SOAP}}}Body").append(command)
    return b"\xef\xbb\xbf" + ET.tostring(root, encoding="utf-8", xml_declaration=True)


def properties(command, catalog, **extra):
    props = ET.SubElement(ET.SubElement(command, "Properties"), "PropertyList")
    for name, value in {"Catalog": catalog, "LocaleIdentifier": "1033", **extra}.items():
        ET.SubElement(props, name).text = str(value)


def discover_xml(session_id, rowset, catalog, restrictions=None):
    if not rowset or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789" for ch in rowset):
        raise ValueError("Invalid Discover rowset")
    cmd = ET.Element(f"{{{XMLA}}}Discover")
    ET.SubElement(cmd, "RequestType").text = rowset
    items = ET.SubElement(ET.SubElement(cmd, "Restrictions"), "RestrictionList")
    for name, value in (restrictions or {}).items():
        ET.SubElement(items, name).text = str(value)
    properties(cmd, catalog)
    return envelope(session_id, cmd)


def execute_xml(session_id, mdx, catalog):
    cmd = ET.Element(f"{{{XMLA}}}Execute")
    ET.SubElement(ET.SubElement(cmd, "Command"), "Statement").text = mdx
    properties(cmd, catalog, Format="Multidimensional", AxisFormat="ClusterFormat")
    return envelope(session_id, cmd)


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def parse_root(data):
    root = ET.fromstring(data)
    for element in root.iter():
        if local_name(element.tag) in ("Fault", "Error"):
            description = element.attrib.get("Description") or " ".join(element.itertext()).strip()
            raise XMLAError(description or "SSAS returned an XMLA error")
    return root


def parse_rows(data):
    return [{local_name(child.tag): (child.text or "").strip() for child in row}
            for row in parse_root(data).iter() if local_name(row.tag) == "row"]


def value_of(element):
    if element is None or element.attrib.get(f"{{{XSI}}}nil") in ("true", "1"):
        return None
    text = element.text
    if text is None:
        return None
    kind = element.attrib.get(f"{{{XSI}}}type", "").split(":")[-1]
    if kind in ("int", "integer", "long", "short", "unsignedInt", "unsignedLong"):
        return int(text)
    if kind in ("double", "float", "decimal"):
        try:
            number = Decimal(text)
            if not number.is_finite():
                return text
            if number == number.to_integral_value():
                return int(number)
            converted = float(number)
            return converted if math.isfinite(converted) else text
        except InvalidOperation:
            return text
    if kind == "boolean":
        return text in ("true", "1")
    return text


def parse_cellset(data):
    root = parse_root(data)
    axes, cells = {}, {}
    for element in root.iter():
        name = local_name(element.tag)
        if name == "Axis":
            tuples = []
            for item in element.iter():
                if local_name(item.tag) == "Tuple":
                    members = []
                    for member in item:
                        if local_name(member.tag) == "Member":
                            values = {local_name(c.tag): c.text or "" for c in member}
                            members.append({"unique": values.get("UName", ""),
                                            "hierarchy": member.attrib.get("Hierarchy", ""),
                                            "caption": values.get("Caption", values.get("UName", ""))})
                    tuples.append(members)
            axes[element.attrib.get("name", "")] = tuples
        elif name == "Cell":
            children = {local_name(c.tag): c for c in element}
            cells[int(element.attrib["CellOrdinal"])] = {
                "value": value_of(children.get("Value")),
                "formatted": (children["FmtValue"].text or "") if "FmtValue" in children else "",
            }
    return {"axes": axes, "cells": cells}


def shape_cellset(cellset, row_labels, column_labels, measures):
    axis0 = cellset["axes"].get("Axis0", [[]])
    axis1 = cellset["axes"].get("Axis1", [[]])
    matrix_headers = row_labels + [" / ".join(m["caption"] for m in item) for item in axis0]
    matrix, flat = [], {}
    measure_names = [item["caption"] for item in measures]
    for row_index, members in enumerate(axis1):
        row_prefix = [m["caption"] for m in members]
        matrix_row = row_prefix.copy()
        for col_index, column in enumerate(axis0):
            cell = cellset["cells"].get(row_index * len(axis0) + col_index, {"value": None})
            value = cell["value"]
            matrix_row.append(value)
            dimensions, measure = column[:-1], column[-1] if column else None
            key = tuple(m["unique"] for m in members + dimensions)
            entry = flat.setdefault(key, row_prefix + [m["caption"] for m in dimensions]
                                    + [None] * len(measures))
            if measure:
                for idx, item in enumerate(measures):
                    if item["id"] == measure["unique"]:
                        entry[len(row_labels) + len(column_labels) + idx] = value
        matrix.append(matrix_row)
    return {"matrix": {"columns": matrix_headers, "rows": matrix},
            "table": {"columns": row_labels + column_labels + measure_names,
                      "rows": list(flat.values())}}


def shape_dimension_list(cellset, row_labels, column_labels):
    """Keep existing dimension tuples; omit internal measure cells entirely."""
    flat = {}
    axis0 = cellset['axes'].get('Axis0', [])
    axis1 = cellset['axes'].get('Axis1', [[]])
    for row_index, row in enumerate(axis1):
        for column_index, column in enumerate(axis0):
            value = cellset['cells'].get(row_index * len(axis0) + column_index, {}).get('value')
            if value is None:
                continue
            # The last member is the internal default/condition measure.
            dimensions = row + column[:-1]
            key = tuple(member['unique'] for member in dimensions)
            flat.setdefault(key, [member['caption'] for member in dimensions])
    table = {'columns': row_labels + column_labels, 'rows': list(flat.values())}
    return {'matrix': table, 'table': table}
