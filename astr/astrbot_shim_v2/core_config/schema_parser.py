"""Read declarative plugin metadata without executing plugin code."""
import json
from dataclasses import dataclass
from pathlib import Path
from copy import deepcopy

import yaml
from astrbot.core.star.config import defaults, merge

TYPES = {'int': (int,), 'float': (float, int), 'bool': (bool,), 'string': (str,),
         'text': (str,), 'list': (list,), 'template_list': (list,), 'object': (dict,),
         'file': (str, list), 'dict': (dict,)}


def validate(schema, values, prefix=''):
    if not isinstance(values, dict):
        raise ValueError(f'{prefix} expected object')
    for key, field in schema.items():
        label = prefix + key
        if not isinstance(field, dict) or not isinstance(field.get('type'), str):
            raise ValueError(f'{label}: missing schema type')
        kind = field['type']
        if key not in values:
            if field.get('required'):
                raise ValueError(f'{label}: missing value')
            continue
        value = values[key]
        if kind in TYPES and type(value) not in TYPES[kind]:
            raise ValueError(f'{label}: expected {kind}')
        if kind == 'object':
            validate(field.get('items', {}), value, label + '.')
        if kind in ('int', 'float'):
            for limit, fails in [('min', float.__lt__), ('max', float.__gt__)]:
                if limit in field and fails(float(value), float(field[limit])):
                    raise ValueError(f'{label}: outside {limit} limit')
        options = field.get('options')
        if options and kind in ('string', 'int') and value not in options:
            raise ValueError(f'{label}: unsupported option')
    return values


def _localize(schema, translations):
    for key, field in schema.items():
        entry = translations.get(key, {})
        for name in ('description', 'hint', 'labels'):
            if name in entry:
                field[name] = entry[name]
        if isinstance(entry.get('options'), dict):
            field['option_labels'] = entry['options']
        if field['type'] == 'object':
            _localize(field.get('items', {}), entry.get('items', entry))


@dataclass
class PluginSchema:
    metadata: dict
    fields: dict
    i18n: dict

    def localized(self, locale):
        strings = self.i18n.get(locale, {})
        fields = deepcopy(self.fields)
        _localize(fields, strings.get('config', {}))
        return merge(self.metadata, strings.get('metadata', {})), fields

    def resolve(self, values):
        return validate(self.fields, merge(defaults(self.fields), values))


def parse_plugin(directory):
    root = Path(directory)
    meta = root / 'metadata.yaml'
    metadata = (yaml.safe_load(meta.read_text('utf-8-sig')) or {}) if meta.exists() else {}
    if not isinstance(metadata, dict):
        raise ValueError('metadata.yaml must be a mapping')
    metadata.setdefault('name', root.name)
    schema = root / '_conf_schema.json'
    fields = json.loads(schema.read_text('utf-8-sig')) if schema.exists() else {}
    if not isinstance(fields, dict):
        raise ValueError('Expected object schema')
    locales = {p.stem: json.loads(p.read_text('utf-8-sig'))
               for p in (root / '.astrbot-plugin/i18n').glob('*.json')}
    return PluginSchema(metadata, fields, locales)
