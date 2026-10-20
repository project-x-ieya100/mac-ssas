import unittest
from unittest.mock import Mock

from mac_ssas.report import (demo_metadata, demo_report, demo_pivot_source,
                             build_mdx, live_pivot_source, pivot_filter_fields)
from mac_ssas.filters import prepare_spec
from mac_ssas.server import Service

MONTH = '[Периоды].[Месяц]'
YEAR = '[Периоды].[Год]'
AGENCY = '[Агентства].[Агентство]'
SHOWS = '[Measures].[Показы]'


class PivotFilterTests(unittest.TestCase):
    def setUp(self):
        self.metadata = demo_metadata()
        self.spec = {'rows': [MONTH], 'columns': [], 'measures': [SHOWS],
                     'filters': [{'field': YEAR, 'members': [{'id': YEAR + '.&[2026]', 'caption': '2026'}]},
                                 {'field': AGENCY, 'members': []}]}

    def test_all_filter_still_exports_its_field_and_native_role(self):
        source = demo_pivot_source(self.metadata, self.spec)
        self.assertEqual(source['pivot_version'], 1)
        self.assertTrue(source['complete'])
        self.assertEqual(source['table']['columns'], ['Месяц', 'Год', 'Агентство', 'Показы'])
        self.assertEqual(len(source['table']['rows']), 24)
        self.assertEqual(source['table']['rows'][0], ['Январь', '2026', 'Агентство A', 2000])
        self.assertEqual([f['role'] for f in source['pivot_fields']], ['rows', 'filters', 'filters', 'measures'])
        self.assertEqual(source['spec']['rows'], [MONTH])
        self.assertNotIn('matrix', source)
        regular = demo_report(self.metadata, self.spec)
        self.assertEqual(regular['table']['rows'][0], ['Январь', 6000])
        self.assertEqual(len(regular['table']['rows']), 12)

    def test_pivot_granularity_reaggregates_to_the_original_report(self):
        source = demo_pivot_source(self.metadata, self.spec)
        totals = {}
        for month, year, agency, value in source['table']['rows']:
            totals[month] = totals.get(month, 0) + value
        self.assertEqual([[month, total] for month, total in totals.items()], demo_report(self.metadata, self.spec)['table']['rows'])

    def test_measure_conditions_are_checked_before_expanding_filter_fields(self):
        spec = {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': 'gte', 'value': 66000}]}
        source = demo_pivot_source(self.metadata, spec)
        self.assertEqual(source['table']['rows'], [['Ноябрь', '2026', 'Агентство A', 22000],
                                                  ['Ноябрь', '2026', 'Агентство B', 44000],
                                                  ['Декабрь', '2026', 'Агентство A', 24000],
                                                  ['Декабрь', '2026', 'Агентство B', 48000]])
        self.assertIn('CrossJoin(CrossJoin(Filter(NonEmpty(', source['mdx'])
        self.assertNotIn('Filter(NonEmpty(CrossJoin(', source['mdx'])

    def test_field_already_on_visible_axis_is_not_moved_to_report_filters(self):
        spec = {**self.spec, 'columns': [AGENCY], 'filters': self.spec['filters'] + [{'field': MONTH, 'members': []}]}
        source = demo_pivot_source(self.metadata, spec)
        self.assertEqual(source['table']['columns'], ['Месяц', 'Год', 'Агентство', 'Показы'])
        self.assertEqual(source['pivot_fields'], [{'id': MONTH, 'role': 'rows'}, {'id': YEAR, 'role': 'filters'},
                                                {'id': AGENCY, 'role': 'columns'}, {'id': SHOWS, 'role': 'measures'}])
        self.assertEqual(len(source['table']['rows']), 24)

    def test_no_visible_rows_can_still_have_native_filters(self):
        source = demo_pivot_source(self.metadata, {**self.spec, 'rows': []})
        self.assertEqual(source['table']['columns'], ['Год', 'Агентство', 'Показы'])
        self.assertEqual(source['table']['rows'], [['2026', 'Агентство A', 156000], ['2026', 'Агентство B', 312000]])

    def test_selected_filter_restricts_the_loaded_slice_and_keeps_its_column(self):
        spec = {**self.spec, 'filters': [self.spec['filters'][0],
                {'field': AGENCY, 'members': [{'id': AGENCY + '.&[0]', 'caption': 'A'}]}]}
        source = demo_pivot_source(self.metadata, spec)
        self.assertEqual(len(source['table']['rows']), 12)
        self.assertEqual({r[2] for r in source['table']['rows']}, {'Агентство A'})
        self.assertIn('Агентство: Агентство A', source['filter_summary'])

    def test_live_service_code_field_is_exported_at_detail_grain(self):
        code = {'id': '[Услуги].[Код услуги]', 'caption': 'Код услуги', 'kind': 'hierarchy',
                'dimension': '[Услуги]', 'group': 'Услуги', 'level': '[Услуги].[Код услуги].[Код услуги]'}
        metadata = {**self.metadata, 'demo': False, 'fields': self.metadata['fields'] + [code]}
        spec = {'rows': [MONTH], 'columns': [], 'measures': [SHOWS], 'filters': [{'field': code['id'], 'members': []}]}
        client = Mock()
        client.execute_mdx.return_value = {'axes': {'Axis0': [[{'unique': SHOWS, 'caption': 'Показы'}]],
              'Axis1': [[{'unique': MONTH + '.&[0]', 'caption': 'Январь'}, {'unique': code['id'] + '.&[101]', 'caption': '101'}],
                        [{'unique': MONTH + '.&[0]', 'caption': 'Январь'}, {'unique': code['id'] + '.&[102-1]', 'caption': '102-1'}]]},
              'cells': {0: {'value': 20}, 1: {'value': 30}}}
        source = live_pivot_source(client, metadata, spec, {})
        self.assertEqual(source['table']['columns'], ['Месяц', 'Код услуги', 'Показы'])
        self.assertEqual(source['table']['rows'], [['Январь', '101', 20], ['Январь', '102-1', 30]])
        self.assertEqual(source['pivot_fields'][1], {'id': code['id'], 'role': 'filters'})
        self.assertIn('CrossJoin([Периоды].[Месяц].[Месяц].Members, [Услуги].[Код услуги].[Код услуги].Members)', source['mdx'])

    def test_pivot_endpoint_and_no_filter_layout(self):
        service = Service(False)
        source = service.handle('/api/pivot', self.spec)
        self.assertEqual(source['pivot_version'], 1)
        no_filters = {**self.spec, 'filters': []}
        source = demo_pivot_source(self.metadata, no_filters)
        self.assertEqual(source['table'], demo_report(self.metadata, no_filters)['table'])
        self.assertEqual([f['role'] for f in source['pivot_fields']], ['rows', 'measures'])


if __name__ == '__main__':
    unittest.main()
