import unittest
from unittest.mock import Mock

from mac_ssas.filters import prepare_spec, live_members, resolve_filters, member_expression
from mac_ssas.report import build_mdx, demo_metadata, demo_report, demo_members, live_metadata
from mac_ssas.server import Service

YEAR = '[Периоды].[Год]'
MONTH = '[Периоды].[Месяц]'
AGENCY = '[Агентства].[Агентство]'
SHOWS = '[Measures].[Показы]'
CLICKS = '[Measures].[Клики]'


class FilterTests(unittest.TestCase):
    def setUp(self):
        self.metadata = demo_metadata()
        self.spec = {'rows': [MONTH], 'columns': [], 'measures': [SHOWS, CLICKS], 'year': YEAR + '.&[2026]'}

    def criterion(self, field, *keys):
        return {'field': field, 'members': [{'id': field + f'.&[{key}]', 'caption': 'untrusted caption'} for key in keys]}

    def test_legacy_year_migrates_and_explicit_year_filter_wins(self):
        spec = prepare_spec(self.metadata, self.spec)
        self.assertEqual(spec['year'], '')
        self.assertEqual(spec['filters'][0]['members'][0]['caption'], '2026')
        explicit = {**self.spec, 'filters': [self.criterion(YEAR, 2025)]}
        self.assertEqual(demo_report(self.metadata, explicit)['matrix']['rows'][0], ['Январь', 3000, 60])
        self.assertEqual(prepare_spec(self.metadata, spec), spec)

    def test_multiselect_or_and_intersection_across_fields(self):
        spec = {**self.spec, 'filters': [self.criterion(MONTH, 0, 1), self.criterion(AGENCY, 0)]}
        result = demo_report(self.metadata, spec)
        self.assertEqual(result['matrix']['rows'], [['Январь', 2000, 40], ['Февраль', 4000, 80]])
        self.assertIn('Месяц: Январь, Февраль', result['filter_summary'])
        self.assertNotIn('untrusted', result['filter_summary'])
        self.assertEqual(result['mdx'].count('(SELECT '), 3)

    def test_filter_does_not_remove_visible_axis_and_all_has_no_subselect(self):
        filtered = demo_report(self.metadata, {**self.spec, 'filters': [self.criterion(MONTH, 2)]})
        self.assertEqual(filtered['spec']['rows'], [MONTH])
        self.assertEqual(filtered['matrix']['rows'], [['Март', 18000, 360]])
        all_members = build_mdx(self.metadata, {**self.spec, 'filters': [self.criterion(MONTH)]})
        self.assertEqual(all_members.count('(SELECT '), 1)

    def test_same_dimension_multiple_axes_and_more_than_three_measures(self):
        measures = [f['id'] for f in self.metadata['fields'] if f['kind'] == 'measure']
        spec = {**self.spec, 'rows': [YEAR, MONTH, AGENCY], 'measures': measures}
        result = demo_report(self.metadata, spec)
        self.assertEqual(len(result['matrix']['rows']), 24)
        self.assertEqual(result['matrix']['rows'][0], ['2026', 'Январь', 'Агентство A', 2000, 40, 20, 1000])
        self.assertIn('CrossJoin(CrossJoin(', result['mdx'])
        two_columns = {**self.spec, 'columns': [YEAR, AGENCY]}
        self.assertEqual(len(demo_report(self.metadata, two_columns)['table']['rows']), 24)

    def test_numeric_filter_uses_totals_in_slice_and_can_use_unshown_measure(self):
        spec = {**self.spec, 'columns': [AGENCY], 'measures': [CLICKS],
                'valueFilters': [{'measure': SHOWS, 'operator': 'gte', 'value': '66000'}]}
        result = demo_report(self.metadata, spec)
        self.assertEqual([row[0] for row in result['matrix']['rows']], ['Ноябрь', 'Декабрь'])
        self.assertEqual(result['matrix']['rows'][0], ['Ноябрь', 440, 880])
        self.assertIn('NOT IsEmpty([Measures].[Показы]) AND [Measures].[Показы] >= 66000', result['mdx'])
        sliced = {**spec, 'filters': [self.criterion(AGENCY, 0)]}
        self.assertEqual(demo_report(self.metadata, sliced)['matrix']['rows'], [])

    def test_multiple_numeric_conditions_and_comparison_boundaries(self):
        spec = {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': 'gte', 'value': 12000},
                                            {'measure': SHOWS, 'operator': 'lt', 'value': 18000}]}
        self.assertEqual(demo_report(self.metadata, spec)['matrix']['rows'], [['Февраль', 12000, 240]])
        for op, count in [('gt', 11), ('gte', 12), ('lt', 0), ('lte', 1), ('eq', 1), ('ne', 11)]:
            filtered = {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': op, 'value': '6000'}]}
            self.assertEqual(len(demo_report(self.metadata, filtered)['matrix']['rows']), count)

    def test_invalid_numbers_operators_and_levels_are_rejected(self):
        for value in ('NaN', 'Infinity', '1e999', '1) OR 1=1', '', True, {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                prepare_spec(self.metadata, {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': 'gt', 'value': value}]})
        for operator in ('OR', [], None):
            with self.assertRaises(ValueError):
                prepare_spec(self.metadata, {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': operator, 'value': 1}]})
        for level in ('evil', [], 123):
            with self.assertRaises(ValueError):
                prepare_spec(self.metadata, {**self.spec, 'filters': [{'field': MONTH, 'level': level}]})
        with self.assertRaisesRegex(ValueError, 'Строки'):
            prepare_spec(self.metadata, {**self.spec, 'rows': [], 'valueFilters': [{'measure': SHOWS, 'operator': 'gt', 'value': 0}]})

    def test_unknown_members_and_cross_hierarchy_members_rejected(self):
        with self.assertRaises(ValueError):
            demo_report(self.metadata, {**self.spec, 'filters': [self.criterion(MONTH, 999)]})
        with self.assertRaises(ValueError):
            prepare_spec(self.metadata, {**self.spec, 'filters': [{'field': MONTH, 'members': [{'id': AGENCY + '.&[0]'}]}]})

    def test_member_identifiers_are_constrained_and_string_escaped(self):
        identifier = MONTH + '.&[a"b]; SELECT evil'
        self.assertEqual(member_expression(identifier), 'StrToMember("[Периоды].[Месяц].&[a""b]; SELECT evil", CONSTRAINED)')
        client = Mock()
        client.execute_mdx.return_value = {'axes': {'Axis0': []}}
        spec = prepare_spec(self.metadata, {**self.spec, 'filters': [{'field': MONTH, 'members': [{'id': identifier}]}]})
        with self.assertRaises(ValueError):
            resolve_filters(client, self.metadata, spec, {})
        self.assertIn(member_expression(identifier), client.execute_mdx.call_args.args[0])

    def test_server_resolves_saved_filter_caption_and_reuses_per_connection_cache(self):
        client = Mock()
        identifier = MONTH + '.&[0]'
        client.execute_mdx.return_value = {'axes': {'Axis0': [[{'unique': identifier, 'caption': 'Январь', 'hierarchy': MONTH}]]}}
        spec = prepare_spec(self.metadata, {'rows': [], 'columns': [], 'measures': [SHOWS], 'filters': [self.criterion(MONTH, 0)]})
        cache = {}
        resolve_filters(client, self.metadata, spec, cache)
        resolve_filters(client, self.metadata, spec, cache)
        self.assertEqual(client.execute_mdx.call_count, 1)
        self.assertEqual(spec['filters'][0]['members'][0]['caption'], 'Январь')
        client.execute_mdx.return_value['axes']['Axis0'][0][0]['hierarchy'] = AGENCY
        with self.assertRaises(ValueError):
            resolve_filters(client, self.metadata, spec, {})

    def test_member_search_pages_after_filtering_not_before(self):
        result = demo_members(self.metadata, {'field': MONTH, 'search': 'Я', 'limit': 2})
        self.assertEqual([m['caption'] for m in result['members']], ['Январь', 'Сентябрь'])
        self.assertTrue(result['has_more'])
        next_page = demo_members(self.metadata, {'field': MONTH, 'search': 'я', 'offset': result['next_offset'], 'limit': 2})
        self.assertEqual([m['caption'] for m in next_page['members']], ['Октябрь', 'Ноябрь'])
        self.assertFalse(next_page['has_more'])
        client = Mock()
        client.execute_mdx.return_value = {'axes': {'Axis0': [[{'unique': MONTH + f'.&[{i}]', 'caption': str(i)}] for i in range(3)]}}
        cache = {}
        page = live_members(client, self.metadata, {'field': MONTH, 'search': 'a"b', 'offset': 10, 'limit': 2}, cache)
        mdx = client.execute_mdx.call_args.args[0]
        self.assertIn('Subset(Filter(', mdx)
        self.assertIn('UCase("a""b")', mdx)
        self.assertIn(', 10, 3)', mdx)
        self.assertEqual(len(page['members']), 2)
        self.assertTrue(page['has_more'])
        self.assertEqual(len(cache), 2)

    def test_member_endpoint_validation_and_demo_cache_reset(self):
        service = Service(False)
        result = service.handle('/api/members', {'field': MONTH})
        self.assertEqual(len(result['members']), 12)
        for request in ({'field': SHOWS}, {'field': MONTH, 'limit': 201}, {'field': MONTH, 'offset': -1},
                        {'field': MONTH, 'search': 'x' * 201}, {'field': MONTH, 'level': []}):
            with self.assertRaises(ValueError):
                service.handle('/api/members', request)
        service.member_cache[MONTH, 'old'] = 'old'
        service.handle('/api/demo', {})
        self.assertEqual(service.member_cache, {})

    def test_discovered_hierarchy_preserves_all_non_all_levels(self):
        client = Mock(catalog='Test', cube='Test')
        client.discover.side_effect = [[{'MEASURE_UNIQUE_NAME': SHOWS, 'MEASURE_NAME': 'Показы'}],
          [{'HIERARCHY_UNIQUE_NAME': '[Dates].[Calendar]', 'DIMENSION_UNIQUE_NAME': '[Dates]', 'HIERARCHY_CAPTION': 'Календарь'}],
          [{'HIERARCHY_UNIQUE_NAME': '[Dates].[Calendar]', 'LEVEL_UNIQUE_NAME': '[Dates].[Calendar].[All]', 'LEVEL_TYPE': '1', 'LEVEL_NUMBER': '0'},
           {'HIERARCHY_UNIQUE_NAME': '[Dates].[Calendar]', 'LEVEL_UNIQUE_NAME': '[Dates].[Calendar].[Year]', 'LEVEL_TYPE': '4', 'LEVEL_NUMBER': '1', 'LEVEL_CAPTION': 'Год'},
           {'HIERARCHY_UNIQUE_NAME': '[Dates].[Calendar]', 'LEVEL_UNIQUE_NAME': '[Dates].[Calendar].[Month]', 'LEVEL_TYPE': '4', 'LEVEL_NUMBER': '2', 'LEVEL_CAPTION': 'Месяц'}]]
        metadata = live_metadata(client)
        field = metadata['fields'][1]
        self.assertEqual([l['caption'] for l in field['levels']], ['Год', 'Месяц'])
        mdx = build_mdx(metadata, {'rows': [field['id']], 'measures': [SHOWS], 'levels': {field['id']: field['levels'][0]['id']}})
        self.assertIn('[Dates].[Calendar].[Year].Members ON ROWS', mdx)
        self.assertEqual(metadata['spec_version'], 2)


if __name__ == '__main__':
    unittest.main()
