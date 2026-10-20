import unittest
from unittest.mock import Mock

from mac_ssas.filters import prepare_spec
from mac_ssas.report import (build_mdx, demo_metadata, demo_report, demo_pivot_source,
                             live_report, live_pivot_source)
from mac_ssas.xmla import shape_dimension_list
from mac_ssas.server import Service

MONTH = '[Периоды].[Месяц]'
YEAR = '[Периоды].[Год]'
AGENCY = '[Агентства].[Агентство]'
SHOWS = '[Measures].[Показы]'


class DimensionListTests(unittest.TestCase):
    def setUp(self):
        self.metadata = demo_metadata()
        self.spec = {'rows': [MONTH], 'columns': [], 'measures': [], 'year': YEAR + '.&[2026]'}

    def test_rows_without_values_return_only_member_names(self):
        report = demo_report(self.metadata, self.spec)
        self.assertEqual(report['matrix']['columns'], ['Месяц'])
        self.assertEqual(len(report['matrix']['rows']), 12)
        self.assertEqual(report['matrix']['rows'][0], ['Январь'])
        self.assertEqual(report['table'], report['matrix'])
        self.assertEqual(report['spec']['measures'], [])
        self.assertTrue(report['dimensions_only'])
        self.assertIn('{[Measures].DefaultMember}', report['mdx'])
        self.assertNotIn('{}', report['mdx'])

    def test_columns_only_return_a_list_and_keep_the_pivot_column_role(self):
        spec = {**self.spec, 'rows': [], 'columns': [MONTH]}
        report = demo_report(self.metadata, spec)
        self.assertEqual(report['table']['columns'], ['Месяц'])
        self.assertEqual(len(report['table']['rows']), 12)
        source = demo_pivot_source(self.metadata, spec)
        self.assertEqual(source['pivot_fields'], [{'id': YEAR, 'role': 'filters'}, {'id': MONTH, 'role': 'columns'}])
        self.assertEqual(source['table']['rows'][0], ['2026', 'Январь'])

    def test_multiple_fields_and_member_filters_without_any_measure(self):
        spec = {**self.spec, 'rows': [MONTH, AGENCY], 'filters': [
            {'field': AGENCY, 'members': [{'id': AGENCY + '.&[0]', 'caption': 'A'}]}]}
        report = demo_report(self.metadata, spec)
        self.assertEqual(report['table']['columns'], ['Месяц', 'Агентство'])
        self.assertEqual(len(report['table']['rows']), 12)
        self.assertEqual(report['table']['rows'][0], ['Январь', 'Агентство A'])

    def test_value_conditions_may_use_a_measure_that_is_not_displayed(self):
        spec = {**self.spec, 'valueFilters': [{'measure': SHOWS, 'operator': 'gte', 'value': 66000}]}
        report = demo_report(self.metadata, spec)
        self.assertEqual(report['table']['rows'], [['Ноябрь'], ['Декабрь']])
        self.assertIn('{[Measures].DefaultMember, [Measures].[Показы]}', report['mdx'])
        self.assertEqual(report['spec']['measures'], [])

    def test_empty_layout_is_rejected_but_rows_do_not_require_values(self):
        prepare_spec(self.metadata, self.spec)
        with self.assertRaisesRegex(ValueError, 'Добавь поле'):
            prepare_spec(self.metadata, {**self.spec, 'rows': []})
        with self.assertRaisesRegex(ValueError, 'Строки'):
            prepare_spec(self.metadata, {**self.spec, 'rows': [], 'columns': [MONTH],
                         'valueFilters': [{'measure': SHOWS, 'operator': 'gt', 'value': 0}]})

    def test_shape_keeps_zero_and_deduplicates_support_measures_but_excludes_empty_pairs(self):
        cells = {'axes': {'Axis0': [[{'unique': 'A', 'caption': 'A'}, {'unique': 'm1', 'caption': 'Hidden 1'}],
                                    [{'unique': 'A', 'caption': 'A'}, {'unique': 'm2', 'caption': 'Hidden 2'}],
                                    [{'unique': 'B', 'caption': 'B'}, {'unique': 'm1', 'caption': 'Hidden 1'}]],
                           'Axis1': [[{'unique': 'row1', 'caption': 'Row 1'}], [{'unique': 'row2', 'caption': 'Row 2'}]]},
                 'cells': {0: {'value': 0}, 1: {'value': 7}, 2: {'value': None}, 5: {'value': 42}}}
        result = shape_dimension_list(cells, ['Строка'], ['Столбец'])
        self.assertEqual(result['table'], {'columns': ['Строка', 'Столбец'], 'rows': [['Row 1', 'A'], ['Row 2', 'B']]})
        self.assertNotIn('Hidden', str(result))

    def test_columns_without_axis1_and_empty_response_have_no_artificial_rows(self):
        data = {'axes': {'Axis0': [[{'unique': 'a', 'caption': 'A'}, {'unique': 'm', 'caption': 'Hidden'}]]},
                'cells': {0: {'value': 0}}}
        self.assertEqual(shape_dimension_list(data, [], ['Поле'])['table']['rows'], [['A']])
        self.assertEqual(shape_dimension_list({'axes': {'Axis0': []}, 'cells': {}}, ['Поле'], [])['table']['rows'], [])

    def test_live_report_and_pivot_source_do_not_export_probe_values(self):
        spec = {**self.spec, 'year': '', 'filters': [{'field': AGENCY, 'members': []}]}
        client = Mock()
        default = {'unique': SHOWS, 'caption': 'Показы'}
        month = {'unique': MONTH + '.&[0]', 'caption': 'Январь'}
        client.execute_mdx.return_value = {'axes': {'Axis0': [[default]], 'Axis1': [[month]]}, 'cells': {0: {'value': 6000}}}
        report = live_report(client, self.metadata, spec, {})
        self.assertEqual(report['table'], {'columns': ['Месяц'], 'rows': [['Январь']]})
        client.execute_mdx.return_value['axes']['Axis1'][0].append({'unique': AGENCY + '.&[0]', 'caption': 'Агентство A'})
        source = live_pivot_source(client, self.metadata, spec, {})
        self.assertEqual(source['table'], {'columns': ['Месяц', 'Агентство'], 'rows': [['Январь', 'Агентство A']]})
        self.assertEqual(source['pivot_fields'], [{'id': MONTH, 'role': 'rows'}, {'id': AGENCY, 'role': 'filters'}])
        self.assertTrue(source['dimensions_only'])

    def test_dimension_only_pivot_has_filters_without_data_hierarchies(self):
        source = demo_pivot_source(self.metadata, {**self.spec, 'filters': [{'field': AGENCY, 'members': []}]})
        self.assertEqual(source['table']['columns'], ['Месяц', 'Агентство', 'Год'])
        self.assertEqual(len(source['table']['rows']), 24)
        self.assertEqual([field['role'] for field in source['pivot_fields']], ['rows', 'filters', 'filters'])
        self.assertFalse(any(isinstance(value, (int, float)) for row in source['table']['rows'] for value in row))

    def test_api_support_marker_and_normal_measure_mode(self):
        service = Service(False)
        self.assertTrue(service.metadata['dimension_lists'])
        self.assertTrue(service.handle('/api/query', self.spec)['dimensions_only'])
        self.assertTrue(service.handle('/api/pivot', self.spec)['dimensions_only'])
        measured = demo_report(self.metadata, {**self.spec, 'measures': [SHOWS]})
        self.assertFalse(measured['dimensions_only'])
        self.assertEqual(measured['table']['rows'][0], ['Январь', 6000])


if __name__ == '__main__':
    unittest.main()
