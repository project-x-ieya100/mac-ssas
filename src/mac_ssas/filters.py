from decimal import Decimal, InvalidOperation

OPERATORS = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "eq": "=", "ne": "<>"}
SPEC_VERSION = 2


def mdx_string(value):
    return '"' + value.replace('"', '""') + '"'


def member_expression(identifier):
    return f"StrToMember({mdx_string(identifier)}, CONSTRAINED)"


def level_for(field, requested=None):
    if requested is not None and not isinstance(requested, str):
        raise ValueError("Некорректный уровень иерархии.")
    level = requested or field["level"]
    allowed = {item["id"] for item in field.get("levels", [])} | {field["level"]}
    if level not in allowed:
        raise ValueError("Уровень иерархии изменился или недоступен.")
    return level


def prepare_spec(metadata, spec):
    fields = {field["id"]: field for field in metadata["fields"]}
    result = {"spec_version": SPEC_VERSION, "levels": {}, "filters": [], "valueFilters": [], "year": ""}
    used = set()
    for role in ("rows", "columns", "measures"):
        identifiers = spec.get(role, [])
        if not isinstance(identifiers, list):
            raise ValueError("Некорректный список полей.")
        result[role] = []
        for identifier in identifiers:
            if not isinstance(identifier, str) or identifier not in fields or identifier in used:
                raise ValueError("Неизвестное или повторяющееся поле.")
            if (fields[identifier]["kind"] == "measure") != (role == "measures"):
                raise ValueError("Меры добавляются в Значения, иерархии — в Строки или Столбцы.")
            used.add(identifier)
            result[role].append(identifier)
    if not any(result[role] for role in ("rows", "columns", "measures")):
        raise ValueError("Добавь поле в Строки или Столбцы либо меру в Значения.")
    levels = spec.get("levels", {})
    if not isinstance(levels, dict):
        raise ValueError("Некорректные уровни иерархий.")
    for identifier, level in levels.items():
        field = fields.get(identifier)
        if not field or field["kind"] != "hierarchy" or not isinstance(level, str):
            raise ValueError("Неизвестная иерархия.")
        result["levels"][identifier] = level_for(field, level)
    filters = spec.get("filters", [])
    if not isinstance(filters, list):
        raise ValueError("Некорректный список фильтров.")
    seen = set()
    for criterion in filters:
        if not isinstance(criterion, dict):
            raise ValueError("Некорректный фильтр.")
        identifier = criterion.get("field")
        field = fields.get(identifier) if isinstance(identifier, str) else None
        if not field or field["kind"] != "hierarchy" or identifier in seen:
            raise ValueError("Неизвестное или повторяющееся поле фильтра.")
        seen.add(identifier)
        level = level_for(field, criterion.get("level"))
        members = criterion.get("members", [])
        if not isinstance(members, list):
            raise ValueError("Некорректный список значений фильтра.")
        selected, member_ids = [], set()
        for member in members:
            if not isinstance(member, dict) or not isinstance(member.get("id"), str):
                raise ValueError("Некорректное значение фильтра.")
            unique = member["id"]
            if not unique.startswith(identifier + ".") or "\x00" in unique:
                raise ValueError("Значение не принадлежит выбранной иерархии.")
            if unique not in member_ids:
                member_ids.add(unique)
                selected.append({"id": unique, "caption": str(member.get("caption", unique))})
        result["filters"].append({"field": identifier, "level": level, "members": selected})
    legacy_year = spec.get("year", "")
    if legacy_year:
        year = next((item for item in metadata.get("years", []) if item["id"] == legacy_year), None)
        if not year:
            raise ValueError("Неизвестный год.")
        year_field = next((field for field in fields.values() if field["kind"] == "hierarchy"
                           and field.get("dimension") == "[Периоды]" and field["caption"] == "Год"), None)
        if year_field:
            if year_field["id"] not in seen:
                result["filters"].append({"field": year_field["id"], "level": year_field["level"], "members": [dict(year)]})
        else:
            result["year"] = legacy_year
    conditions = spec.get("valueFilters", [])
    if not isinstance(conditions, list):
        raise ValueError("Некорректные условия по значениям.")
    for condition in conditions:
        if not isinstance(condition, dict):
            raise ValueError("Некорректное условие по значению.")
        identifier, operator = condition.get("measure"), condition.get("operator")
        field = fields.get(identifier) if isinstance(identifier, str) else None
        if not field or field["kind"] != "measure" or not isinstance(operator, str) or operator not in OPERATORS:
            raise ValueError("Неизвестная мера или условие сравнения.")
        value = condition.get("value")
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            raise ValueError("Введи число для условия по значению.")
        try:
            number = Decimal(str(value))
        except InvalidOperation:
            raise ValueError("Введи число для условия по значению.") from None
        if not number.is_finite() or (number and abs(number.adjusted()) > 308):
            raise ValueError("Число в условии выходит за допустимый диапазон.")
        result["valueFilters"].append({"measure": identifier, "operator": operator, "value": format(number.normalize(), "f")})
    if result["valueFilters"] and not result["rows"]:
        raise ValueError("Для условий по значениям добавь поле в Строки: условие проверяется по итогам каждой строки.")
    return result


def filtered_cube(metadata, spec):
    cube = "[" + metadata["cube"].replace("]", "]]") + "]"
    sets = ["{" + ", ".join(member_expression(member["id"]) for member in criterion["members"]) + "}"
            for criterion in spec["filters"] if criterion["members"]]
    if spec.get("year"):
        sets.append("{" + member_expression(spec["year"]) + "}")
    for member_set in sets:
        cube = f"(SELECT {member_set} ON COLUMNS FROM {cube})"
    return cube


def filter_summary(metadata, spec):
    fields = {field["id"]: field for field in metadata["fields"]}
    descriptions = [f"{fields[item['field']]['caption']}: " + ", ".join(member["caption"] for member in item["members"])
                    for item in spec["filters"] if item["members"]]
    if spec.get("year"):
        year = next(item for item in metadata["years"] if item["id"] == spec["year"])
        descriptions.append("Год: " + year["caption"])
    descriptions.extend(f"{fields[item['measure']]['caption']} {OPERATORS[item['operator']]} {item['value']}"
                        for item in spec["valueFilters"])
    return "; ".join(descriptions) or "Все значения"


def resolve_filters(client, metadata, spec, cache):
    cube = "[" + metadata["cube"].replace("]", "]]") + "]"
    for criterion in spec["filters"]:
        field = criterion["field"]
        missing = [member["id"] for member in criterion["members"] if (field, member["id"]) not in cache]
        if missing:
            mdx = "SELECT {" + ", ".join(member_expression(identifier) for identifier in missing) + f"}} ON COLUMNS FROM {cube}"
            cellset = client.execute_mdx(mdx)
            returned = {member["unique"]: member for item in cellset["axes"].get("Axis0", []) for member in item}
            for identifier in missing:
                member = returned.get(identifier)
                if not member or (member.get("hierarchy") and member["hierarchy"] != field):
                    raise ValueError("Выбранное значение фильтра изменилось или недоступно. Выбери его заново.")
                cache[field, identifier] = member["caption"]
        for member in criterion["members"]:
            member["caption"] = cache[field, member["id"]]


def member_request(metadata, request):
    field = next((item for item in metadata["fields"] if item["id"] == request.get("field") and item["kind"] == "hierarchy"), None)
    if not field:
        raise ValueError("Неизвестная иерархия фильтра.")
    level = level_for(field, request.get("level"))
    query, offset, limit = request.get("search", ""), request.get("offset", 0), request.get("limit", 50)
    if not isinstance(query, str) or len(query) > 200 or type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 200:
        raise ValueError("Некорректные параметры поиска значений.")
    return field, level, query.strip(), offset, limit


def live_members(client, metadata, request, cache):
    field, level, query, offset, limit = member_request(metadata, request)
    member_set = f"{level}.Members"
    if query:
        caption = f"{field['id']}.CurrentMember.Properties(\"MEMBER_CAPTION\")"
        member_set = f"Filter({member_set}, InStr(UCase({caption}), UCase({mdx_string(query)})) > 0)"
    cube = "[" + metadata["cube"].replace("]", "]]") + "]"
    mdx = f"SELECT Subset({member_set}, {offset}, {limit + 1}) ON COLUMNS FROM {cube}"
    result = client.execute_mdx(mdx)
    members = [{"id": member["unique"], "caption": member["caption"]}
               for item in result["axes"].get("Axis0", []) for member in item]
    page = members[:limit]
    for member in page:
        cache[field["id"], member["id"]] = member["caption"]
    return {"field": field["id"], "level": level, "members": page, "has_more": len(members) > limit,
            "next_offset": offset + len(page), "search": query}
