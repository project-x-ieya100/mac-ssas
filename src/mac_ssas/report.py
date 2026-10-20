from itertools import product
from decimal import Decimal

from .xmla import shape_cellset, shape_dimension_list
from .filters import (OPERATORS, SPEC_VERSION, prepare_spec, level_for, filtered_cube,
                      filter_summary, resolve_filters, member_request)

PREVIEW_ROWS = 100


def selections(metadata, spec):
    normalized = prepare_spec(metadata, spec)
    fields = {field['id']: field for field in metadata['fields']}
    roles = [[{**fields[identifier], 'level': level_for(fields[identifier], normalized['levels'].get(identifier))}
              if role != 'measures' else fields[identifier] for identifier in normalized[role]]
             for role in ('rows', 'columns', 'measures')]
    year_field = next((f for f in metadata['fields'] if f.get('dimension') == '[Периоды]' and f['caption'] == 'Год'), None)
    year = next((m for f in normalized['filters'] if year_field and f['field'] == year_field['id']
                 and len(f['members']) == 1 for m in f['members']), None)
    if not year:
        year = next((m for m in metadata.get('years', []) if m['id'] == normalized['year']), None)
    return *roles, year


def crossjoin(parts):
    result = parts[0]
    for part in parts[1:]:
        result = f'CrossJoin({result}, {part})'
    return result


def build_mdx(metadata, spec, details=()):
    spec = prepare_spec(metadata, spec)
    rows, columns, measures, _ = selections(metadata, spec)
    # SSAS still evaluates existence in the cube's default measure context,
    # as an OLAP query without a user-selected measure would. Its values are
    # never exported in dimension-list mode. Conditions may use other measures.
    measure_ids = [m['id'] for m in measures] or list(dict.fromkeys(
        ['[Measures].DefaultMember'] + [item['measure'] for item in spec['valueFilters']]))
    measure_set = '{' + ', '.join(measure_ids) + '}'
    column_set = crossjoin([f"{c['level']}.Members" for c in columns] + [measure_set])
    mdx = f'SELECT NON EMPTY {column_set} ON COLUMNS'
    row_set = None
    if rows:
        row_set = crossjoin([f"{r['level']}.Members" for r in rows])
        if spec['valueFilters']:
            conditions = [f"(NOT IsEmpty({item['measure']}) AND {item['measure']} {OPERATORS[item['operator']]} {item['value']})"
                          for item in spec['valueFilters']]
            row_set = f'Filter(NonEmpty({row_set}, {column_set}), ' + ' AND '.join(conditions) + ')'
    if details:
        # Evaluate value conditions at the original row grain, then expand those
        # surviving rows by the native PivotTable filter fields.
        parts = ([row_set] if row_set else []) + [f"{level_for(field, field.get('selected_level'))}.Members" for field in details]
        row_set = crossjoin(parts)
    if row_set:
        mdx += f',\nNON EMPTY {row_set} ON ROWS'
    return mdx + '\nFROM ' + filtered_cube(metadata, spec)


def live_metadata(client):
    restriction = {'CATALOG_NAME': client.catalog, 'CUBE_NAME': client.cube}
    measures = client.discover('MDSCHEMA_MEASURES', **restriction)
    hierarchies = client.discover('MDSCHEMA_HIERARCHIES', **restriction)
    levels = client.discover('MDSCHEMA_LEVELS', **restriction)
    fields = [{'id': m['MEASURE_UNIQUE_NAME'], 'caption': m.get('MEASURE_CAPTION') or m['MEASURE_NAME'],
               'kind': 'measure', 'group': 'Показатели'}
              for m in measures if m.get('MEASURE_UNIQUE_NAME')]
    year_hierarchy = None
    for hierarchy in hierarchies:
        identifier = hierarchy.get('HIERARCHY_UNIQUE_NAME')
        dimension = hierarchy.get('DIMENSION_UNIQUE_NAME', '')
        if not identifier or dimension == '[Measures]':
            continue
        candidates = sorted([l for l in levels if l.get('HIERARCHY_UNIQUE_NAME') == identifier
                             and l.get('LEVEL_UNIQUE_NAME') and l.get('LEVEL_TYPE') != '1'],
                            key=lambda l: int(l.get('LEVEL_NUMBER') or 0))
        if not candidates:
            continue
        caption = hierarchy.get('HIERARCHY_CAPTION') or hierarchy.get('HIERARCHY_NAME') or identifier
        fields.append({'id': identifier, 'caption': caption, 'kind': 'hierarchy', 'dimension': dimension,
                       'level': candidates[-1]['LEVEL_UNIQUE_NAME'], 'group': dimension.strip('[]'),
                       'levels': [{'id': l['LEVEL_UNIQUE_NAME'], 'caption': l.get('LEVEL_CAPTION') or l.get('LEVEL_NAME') or l['LEVEL_UNIQUE_NAME'],
                                   'number': int(l.get('LEVEL_NUMBER') or 0)} for l in candidates]})
        if dimension == '[Периоды]' and caption == 'Год':
            year_hierarchy = identifier
    metadata = {'cube': client.cube, 'catalog': client.catalog, 'fields': fields, 'years': [],
                'demo': False, 'spec_version': SPEC_VERSION, 'dimension_lists': True}
    if year_hierarchy:
        cube = '[' + client.cube.replace(']', ']]') + ']'
        result = client.execute_mdx(f'SELECT {year_hierarchy}.Members ON COLUMNS FROM {cube}')
        metadata['years'] = [{'id': m['unique'], 'caption': m['caption']}
            for item in result['axes'].get('Axis0', []) for m in item if m['caption'].isdigit()]
    return metadata


def result_envelope(metadata, spec, data, mdx):
    _, _, _, year = selections(metadata, spec)
    return {**data, 'mdx': mdx, 'cube': metadata['cube'], 'demo': metadata['demo'],
            'complete': True, 'spec_version': SPEC_VERSION, 'limits': {'preview_rows': PREVIEW_ROWS},
            'dimensions_only': not bool(spec['measures']),
            'filters': {'year': year['caption'] if year else 'Все'},
            'filter_summary': filter_summary(metadata, spec), 'spec': spec}


def live_report(client, metadata, spec, cache=None):
    spec = prepare_spec(metadata, spec)
    resolve_filters(client, metadata, spec, cache if cache is not None else {
        (f['id'], y['id']): y['caption'] for f in metadata['fields']
        if f.get('dimension') == '[Периоды]' and f['caption'] == 'Год' for y in metadata.get('years', [])})
    rows, columns, measures, _ = selections(metadata, spec)
    mdx = build_mdx(metadata, spec)
    cellset = client.execute_mdx(mdx)
    labels = ([r['caption'] for r in rows], [c['caption'] for c in columns])
    data = shape_cellset(cellset, *labels, measures) if measures else shape_dimension_list(cellset, *labels)
    return result_envelope(metadata, spec, data, mdx)


def pivot_filter_fields(metadata, spec):
    fields = {field['id']: field for field in metadata['fields']}
    visible = set(spec['rows'] + spec['columns'])
    return [{**fields[item['field']], 'selected_level': item['level']}
            for item in spec['filters'] if item['field'] not in visible]


def pivot_envelope(metadata, result, details):
    spec = result['spec']
    fields = ([{'id': identifier, 'role': 'rows'} for identifier in spec['rows']]
              + [{'id': field['id'], 'role': 'filters'} for field in details]
              + [{'id': identifier, 'role': 'columns'} for identifier in spec['columns']]
              + [{'id': identifier, 'role': 'measures'} for identifier in spec['measures']])
    return {key: value for key, value in result.items() if key != 'matrix'} | {
        'pivot_version': 1, 'pivot_fields': fields}


def live_pivot_source(client, metadata, spec, cache):
    spec = prepare_spec(metadata, spec)
    resolve_filters(client, metadata, spec, cache)
    rows, columns, measures, _ = selections(metadata, spec)
    details = pivot_filter_fields(metadata, spec)
    mdx = build_mdx(metadata, spec, details)
    cellset = client.execute_mdx(mdx)
    labels = ([field['caption'] for field in rows + details], [field['caption'] for field in columns])
    data = shape_cellset(cellset, *labels, measures) if measures else shape_dimension_list(cellset, *labels)
    return pivot_envelope(metadata, result_envelope(metadata, spec, data, mdx), details)


def demo_pivot_source(metadata, spec):
    spec = prepare_spec(metadata, spec)
    details = pivot_filter_fields(metadata, spec)
    return pivot_envelope(metadata, demo_report(metadata, spec, details), details)


MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
DEMO_DIMENSIONS = {
    '[Периоды].[Год]': ('Год', 'Периоды', ['2025', '2026']),
    '[Периоды].[Месяц]': ('Месяц', 'Периоды', MONTHS),
    '[Агентства].[Агентство]': ('Агентство', 'Агентства', ['Агентство A', 'Агентство B']),
    '[Кампании].[Кампания]': ('Кампания', 'Кампании', ['Кампания 1', 'Кампания 2']),
}


def demo_metadata():
    fields = [{'id': f'[Measures].[{caption}]', 'caption': caption, 'kind': 'measure', 'group': 'Показатели'}
              for caption in ('Показы', 'Клики', 'Сумма до НДС', 'Показы в хостинге')]
    for identifier, (caption, group, _) in DEMO_DIMENSIONS.items():
        level = f'{identifier}.[{caption}]'
        fields.append({'id': identifier, 'caption': caption, 'kind': 'hierarchy', 'dimension': f'[{group}]',
                       'level': level, 'group': group, 'levels': [{'id': level, 'caption': caption, 'number': 1}]})
    return {'cube': 'Демонстрационный куб', 'catalog': 'Demo', 'demo': True, 'spec_version': SPEC_VERSION,
            'dimension_lists': True, 'fields': fields,
            'years': [{'id': f'[Периоды].[Год].&[{year}]', 'caption': str(year)} for year in (2025, 2026)]}


def demo_member_list(identifier):
    _, _, captions = DEMO_DIMENSIONS[identifier]
    return [{'id': f"{identifier}.&[{caption if identifier == '[Периоды].[Год]' else i}]", 'caption': caption}
            for i, caption in enumerate(captions)]


def demo_members(metadata, request):
    field, level, query, offset, limit = member_request(metadata, request)
    members = [m for m in demo_member_list(field['id']) if query.casefold() in m['caption'].casefold()]
    page = members[offset:offset + limit]
    return {'field': field['id'], 'level': level, 'members': page, 'has_more': offset + len(page) < len(members),
            'next_offset': offset + len(page), 'search': query}


def demo_report(metadata, spec, details=()):
    spec = prepare_spec(metadata, spec)
    fields = {f['id']: f for f in metadata['fields']}
    selected = {}
    for criterion in spec['filters']:
        known = {m['id']: m for m in demo_member_list(criterion['field'])}
        if any(m['id'] not in known for m in criterion['members']):
            raise ValueError('Значение фильтра недоступно.')
        criterion['members'] = [known[m['id']] for m in criterion['members']]
        if criterion['members']:
            selected[criterion['field']] = {m['id'] for m in criterion['members']}
    facts = []
    for year, month, agency, campaign in product(range(2), range(12), range(2), range(2)):
        indices = (year, month, agency, campaign)
        members = {identifier: demo_member_list(identifier)[i] for identifier, i in zip(DEMO_DIMENSIONS, indices)}
        if any(members[identifier]['id'] not in values for identifier, values in selected.items()):
            continue
        shows = (month + 1) * (agency + 1) * (year + 1) * 500
        facts.append((members, {'[Measures].[Показы]': shows, '[Measures].[Клики]': shows / 50,
                                '[Measures].[Сумма до НДС]': shows / 100, '[Measures].[Показы в хостинге]': shows / 2}))
    grouped, row_totals, row_members, col_members = {}, {}, {}, {}
    source_rows = spec['rows'] + [field['id'] for field in details]
    for members, values in facts:
        row = tuple(members[i]['id'] for i in source_rows)
        base_row = row[:len(spec['rows'])]
        col = tuple(members[i]['id'] for i in spec['columns'])
        row_members[row] = [members[i] for i in source_rows]
        col_members[col] = [members[i] for i in spec['columns']]
        aggregate = grouped.setdefault((row, col), {i: 0 for i in values})
        totals = row_totals.setdefault(base_row, {i: 0 for i in values})
        for identifier, value in values.items():
            aggregate[identifier] += value
            totals[identifier] += value
    compare = {'gt': lambda a, b: a > b, 'gte': lambda a, b: a >= b, 'lt': lambda a, b: a < b,
               'lte': lambda a, b: a <= b, 'eq': lambda a, b: a == b, 'ne': lambda a, b: a != b}
    row_keys = [key for key in row_members if all(compare[c['operator']](Decimal(str(row_totals[key[:len(spec['rows'])]][c['measure']])), Decimal(c['value']))
                                                for c in spec['valueFilters'])]
    col_keys = [key for key in col_members if any((row, key) in grouped for row in row_keys)]
    if not spec['measures']:
        table = {'columns': [fields[i]['caption'] for i in source_rows + spec['columns']],
                 'rows': [[m['caption'] for m in row_members[row] + col_members[col]]
                          for row in row_keys for col in col_keys if (row, col) in grouped]}
        return result_envelope(metadata, spec, {'matrix': table, 'table': table}, build_mdx(metadata, spec, details))
    axis0 = [[{'unique': m['id'], 'caption': m['caption']} for m in col_members[key]]
             + [{'unique': identifier, 'caption': fields[identifier]['caption']}]
             for key in col_keys for identifier in spec['measures']]
    axis1 = [[{'unique': m['id'], 'caption': m['caption']} for m in row_members[key]] for key in row_keys]
    cells = {ri * len(axis0) + ci * len(spec['measures']) + mi: {'value': grouped.get((row, col), {}).get(measure)}
             for ri, row in enumerate(row_keys) for ci, col in enumerate(col_keys) for mi, measure in enumerate(spec['measures'])}
    data = shape_cellset({'axes': {'Axis0': axis0, 'Axis1': axis1}, 'cells': cells},
                         [fields[i]['caption'] for i in source_rows], [fields[i]['caption'] for i in spec['columns']],
                         [fields[i] for i in spec['measures']])
    return result_envelope(metadata, spec, data, build_mdx(metadata, spec, details))
